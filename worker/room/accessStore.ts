/**
 * Durable storage for a room's ownership and lock state. Everything lives in SQLite
 * (`room_meta` plus `used_tickets`), never only in memory, so it survives hibernation and
 * restarts. All methods are synchronous: callers hash secrets first, then read, decide and
 * write without an `await` in between, so no other event can interleave.
 */
import {
  decideOwnerAction,
  OPEN_ROOM,
  type OwnerAction,
  type OwnerDenial,
  type RoomAccessState,
} from './accessPolicy';
import type { RoomPersistence, RoomStorageLike } from './persistence';

export const META_OWNER = 'owner_user_id';
export const META_LOCKED = 'locked';
export const META_CREATOR_HASH = 'creator_secret_hash';
export const META_EDIT_TOKEN_HASH = 'edit_token_hash';
export const META_EDIT_TOKEN_GEN = 'edit_token_gen';
/** JSON array of verified user ids that have edited the room on this server (capped). */
export const META_VERIFIED_EDITORS = 'verified_editors';
/** Set once a second person has been counted (worker/visits). */
export const META_SECOND_PERSON = 'second_person_counted';
const MAX_VERIFIED_EDITORS = 20;

const HEX_SHA256 = /^[0-9a-f]{64}$/;

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time comparison of two SHA-256 hex digests (false unless both are well formed). */
export function digestsEqual(a: string | null, b: string | null): boolean {
  if (a === null || b === null || !HEX_SHA256.test(a) || !HEX_SHA256.test(b)) return false;
  let diff = 0;
  for (let i = 0; i < 64; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export class RoomAccessStore {
  private readonly storage: RoomStorageLike;
  private readonly meta: RoomPersistence;
  private ticketTableReady = false;

  constructor(storage: RoomStorageLike, meta: RoomPersistence) {
    this.storage = storage;
    this.meta = meta;
  }

  read(): RoomAccessState {
    const gen = Number(this.meta.getMeta(META_EDIT_TOKEN_GEN) ?? '0');
    const hash = (key: string) => {
      const value = this.meta.getMeta(key);
      return value && HEX_SHA256.test(value) ? value : null;
    };
    return {
      ...OPEN_ROOM,
      ownerUserId: this.meta.getMeta(META_OWNER) || null,
      locked: this.meta.getMeta(META_LOCKED) === '1',
      creatorSecretHash: hash(META_CREATOR_HASH),
      editTokenHash: hash(META_EDIT_TOKEN_HASH),
      editTokenGen: Number.isSafeInteger(gen) && gen >= 0 ? gen : 0,
    };
  }

  /** Records the creator secret of a brand-new room. Never overwrites an existing digest. */
  recordCreatorSecret(hash: string): boolean {
    if (!HEX_SHA256.test(hash) || this.meta.getMeta(META_CREATOR_HASH)) return false;
    this.meta.setMeta(META_CREATOR_HASH, hash);
    return true;
  }

  /** True the first time only. */
  claimSecondPerson(): boolean {
    if (this.meta.getMeta(META_SECOND_PERSON)) return false;
    this.meta.setMeta(META_SECOND_PERSON, '1');
    return true;
  }

  /** Verified (signed-in) user ids that have edited this room, oldest first. */
  verifiedEditors(): string[] {
    try {
      const parsed: unknown = JSON.parse(this.meta.getMeta(META_VERIFIED_EDITORS) ?? '[]');
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  }

  /**
   * Remembers that a verified user edited the room. Returns false when already known. Past the
   * cap the list stops growing; it only has to tell "one editor" from "several".
   */
  recordVerifiedEditor(userId: string): boolean {
    const editors = this.verifiedEditors();
    if (editors.includes(userId) || editors.length >= MAX_VERIFIED_EDITORS) return false;
    this.meta.setMeta(META_VERIFIED_EDITORS, JSON.stringify([...editors, userId]));
    return true;
  }

  /** Writes the changed fields atomically. The creator digest is deliberately not writable here. */
  update(patch: Partial<Omit<RoomAccessState, 'creatorSecretHash'>>): void {
    this.storage.transactionSync(() => {
      if (patch.ownerUserId !== undefined) this.meta.setMeta(META_OWNER, patch.ownerUserId ?? '');
      if (patch.locked !== undefined) this.meta.setMeta(META_LOCKED, patch.locked ? '1' : '0');
      if (patch.editTokenHash !== undefined) this.meta.setMeta(META_EDIT_TOKEN_HASH, patch.editTokenHash ?? '');
      if (patch.editTokenGen !== undefined) this.meta.setMeta(META_EDIT_TOKEN_GEN, String(patch.editTokenGen));
    });
  }

  /**
   * Marks a ticket id as spent. Returns false when it was already used (a replay). Rows are
   * dropped once their ticket has expired, so the table holds at most a minute of connects.
   */
  consumeTicket(ticketId: string, expiresAt: number, now: number = Date.now()): boolean {
    const { sql } = this.storage;
    if (!this.ticketTableReady) {
      sql.exec('CREATE TABLE IF NOT EXISTS used_tickets (ticket_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)');
      this.ticketTableReady = true;
    }
    return this.storage.transactionSync(() => {
      sql.exec('DELETE FROM used_tickets WHERE expires_at <= ?', now);
      const seen = sql.exec('SELECT 1 AS hit FROM used_tickets WHERE ticket_id = ?', ticketId).toArray();
      if (seen.length > 0) return false;
      sql.exec('INSERT INTO used_tickets (ticket_id, expires_at) VALUES (?, ?)', ticketId, expiresAt);
      return true;
    });
  }
}

function isSoleEditor(editors: string[], userId: string): boolean {
  return editors.length > 0 && editors.every((id) => id === userId);
}

export type OwnerActionResult =
  | { ok: true; state: RoomAccessState; claimed: boolean }
  | { ok: false; status: 402 | 403; code: OwnerDenial };

/**
 * Runs one owner action against the stored state: read, decide, write, with no await, so two
 * racing callers cannot both claim. `creatorSecretHash` is the digest of what the caller
 * presented; `newTokenHash` is the digest of a freshly minted invite (used by `invite` only).
 */
export function applyOwnerAction(
  store: RoomAccessStore,
  caller: { userId: string; isPro: boolean; creatorSecretHash: string | null },
  action: OwnerAction,
  newTokenHash: string | null
): OwnerActionResult {
  const state = store.read();
  const decision = decideOwnerAction(
    state,
    {
      userId: caller.userId,
      isPro: caller.isPro,
      creatorSecretMatches: digestsEqual(state.creatorSecretHash, caller.creatorSecretHash),
      soleVerifiedEditor: isSoleEditor(store.verifiedEditors(), caller.userId),
    },
    action
  );
  if (!decision.ok) return decision;

  const patch: Partial<Omit<RoomAccessState, 'creatorSecretHash'>> = {};
  if (decision.claims) patch.ownerUserId = caller.userId;
  switch (action) {
    case 'claim':
      break;
    case 'lock':
      patch.locked = true;
      break;
    case 'unlock':
      patch.locked = false;
      break;
    case 'invite':
      if (!newTokenHash) throw new Error('invite needs a minted token');
      // Rotation: grants made with an earlier generation stop counting.
      patch.editTokenHash = newTokenHash;
      patch.editTokenGen = state.editTokenGen + 1;
      break;
    case 'release':
      // Back to an open room. The generation still advances so sockets that joined with the old
      // invite cannot regain edit when a later owner's first invite reuses the number.
      patch.ownerUserId = null;
      patch.locked = false;
      patch.editTokenHash = null;
      patch.editTokenGen = state.editTokenGen + 1;
      break;
  }
  store.update(patch);
  return { ok: true, state: store.read(), claimed: decision.claims };
}
