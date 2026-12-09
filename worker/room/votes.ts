/**
 * Variant voting (plan A3.3, Wave 2 item 8). Votes are NOT in the Y.Doc: a client sends a vote
 * frame, the room records `(variant_id, voter_key)` in SQLite under the identity on the socket,
 * and broadcasts tallies. So view-role guests can vote, and no client can write, forge or erase
 * a vote by editing the document.
 *
 * This file holds the pure rules (who is who, who may toggle, the rate limit, what an adopt looks
 * like) and the SQLite store. Everything is synchronous, so a caller can read, decide and write
 * without another event interleaving. Nothing here schedules work: voting never wakes the room.
 *
 * ── Identity and what it does and does not protect ────────────────────────────────────────────
 * A signed-in socket votes as `u:<Supabase id>`; that id came from a JWT the Worker verified.
 * An anonymous socket votes as `a:<id it declared>`. The prefixes are added here, by the server,
 * so the two spaces are disjoint: an anonymous client that declares a signed-in user's UUID gets
 * `a:<uuid>`, which is a different voter from `u:<uuid>`. It can neither vote as that user nor
 * withdraw that user's vote.
 *
 * RESIDUAL RISK (stated plainly, because it cannot be engineered away without accounts):
 *  - Anonymous ballot stuffing. Anyone who can open the room can reconnect under fresh declared
 *    ids and vote once per id. The friction below (a per-socket token bucket, one vote per
 *    variant per voter key, a cap on distinct anonymous voters per room, and the existing
 *    per-IP limits on tickets and WebSocket upgrades) makes it slow and bounded, not impossible.
 *    A determined participant can still add up to MAX_ANONYMOUS_VOTERS votes to an option.
 *  - Anonymous votes are not private to their caster. Declared ids are visible to everyone in
 *    the room (presence carries them), so one anonymous participant can connect under another's
 *    id and flip that person's vote. Only signed-in votes are immune.
 *  - Filling the anonymous cap denies further anonymous voters until votes are cleared.
 * A tally is therefore a show of hands among people who were given the link, not an election.
 * The people who may toggle voting can always "Clear votes".
 */
import * as Y from 'yjs';
import { getRoomRoots, readMainWaypoints } from '../../shared/roomDoc';
import { MAIN_VARIANT_ID } from '../../shared/roomId';
import type { VotesMessage } from '../../shared/protocol';
import type { RouteVariant } from '../../src/types/route';
import type { SocketFacts } from './accessPolicy';
import type { RoomPersistence, RoomStorageLike } from './persistence';

export const META_VOTING_ENABLED = 'voting_enabled';
/** Verified id of whoever last turned voting on; lets them turn it off again in an unowned room. */
export const META_VOTING_ENABLED_BY = 'voting_enabled_by';

export interface VoteLimits {
  /** Vote frames a socket may send in a burst. */
  burst: number;
  /** One more frame is allowed every this many milliseconds (2 s → 30 a minute sustained). */
  refillMs: number;
  /** Distinct anonymous voter keys that may hold votes in one room at a time. */
  maxAnonymousVoters: number;
  /** Votes one voter key may hold at a time (one per variant; bounds rows per voter). */
  maxVotesPerVoter: number;
}

export const VOTE_LIMITS: VoteLimits = {
  burst: 12,
  refillMs: 2000,
  maxAnonymousVoters: 200,
  maxVotesPerVoter: 64,
};

// ---------------------------------------------------------------------------------------------
// Identity

/** The key a socket's votes are stored under. Verified and anonymous keys can never collide. */
export function voterKeyOf(facts: Pick<SocketFacts, 'userId' | 'verified'>): string {
  return `${facts.verified ? 'u' : 'a'}:${facts.userId}`;
}

export function isAnonymousVoterKey(voterKey: string): boolean {
  return voterKey.startsWith('a:');
}

// ---------------------------------------------------------------------------------------------
// Rate limit: a token bucket kept on the socket attachment, so it survives hibernation and
// needs no timer and no IP address (nothing derived from an IP is ever stored for voting).

export interface VoteBucket {
  tokens: number;
  /** When `tokens` was last brought up to date, epoch milliseconds. */
  at: number;
}

export function takeVoteToken(
  bucket: VoteBucket | undefined,
  now: number,
  limits: Pick<VoteLimits, 'burst' | 'refillMs'> = VOTE_LIMITS
): { allowed: boolean; bucket: VoteBucket } {
  const valid =
    bucket !== undefined &&
    Number.isFinite(bucket.tokens) &&
    Number.isFinite(bucket.at) &&
    bucket.tokens >= 0 &&
    bucket.tokens <= limits.burst;
  const previous: VoteBucket = valid ? bucket : { tokens: limits.burst, at: now };
  // A clock that went backwards refills nothing.
  const elapsed = Math.max(0, now - previous.at);
  const tokens = Math.min(limits.burst, previous.tokens + elapsed / limits.refillMs);
  if (tokens < 1) return { allowed: false, bucket: { tokens, at: now } };
  return { allowed: true, bucket: { tokens: tokens - 1, at: now } };
}

// ---------------------------------------------------------------------------------------------
// Who may turn voting on or off, or clear the votes

export type VotingAction = 'enable' | 'disable' | 'clear';

export function isVotingAction(value: unknown): value is VotingAction {
  return value === 'enable' || value === 'disable' || value === 'clear';
}

/** The caller of the voting endpoint. Every field was established by the Worker or the room. */
export interface VotingCaller {
  /** Verified Supabase user id. */
  userId: string;
  isPro: boolean;
  /** A socket opened with this verified identity is connected to the room right now. */
  inRoom: boolean;
}

export interface VotingRoomState {
  ownerUserId: string | null;
  /** Who last turned voting on (a verified id), or null. */
  enabledBy: string | null;
}

export type VotingDenial = 'not_owner' | 'pro_required' | 'not_in_room';

export type VotingDecision = { ok: true } | { ok: false; status: 402 | 403; code: VotingDenial };

/**
 * Who may do what ("Pro organizer toggles Voting Mode"):
 *  - Owned room: only the owner, connected or not. Turning voting ON needs Pro. Turning it OFF
 *    and clearing the votes never do, so a lapsed owner can always wind a vote down (the same
 *    asymmetry as lock / unlock).
 *  - Unowned room: any signed-in user who is in the room (has a verified socket open) and is Pro.
 *    Whoever turned voting on may still turn it off or clear it after their Pro lapses; other
 *    non-Pro users may not, or any free account could cancel the organizer's vote.
 * Casting a vote is never gated: it is free for everyone in the room, viewers included.
 */
export function decideVotingAction(
  state: VotingRoomState,
  caller: VotingCaller,
  action: VotingAction
): VotingDecision {
  if (state.ownerUserId !== null) {
    if (state.ownerUserId !== caller.userId) return { ok: false, status: 403, code: 'not_owner' };
    if (action === 'enable' && !caller.isPro) return { ok: false, status: 402, code: 'pro_required' };
    return { ok: true };
  }
  if (!caller.inRoom) return { ok: false, status: 403, code: 'not_in_room' };
  if (caller.isPro) return { ok: true };
  if (action !== 'enable' && state.enabledBy !== null && state.enabledBy === caller.userId) return { ok: true };
  return { ok: false, status: 402, code: 'pro_required' };
}

// ---------------------------------------------------------------------------------------------
// Observing the document: deleted variants and adoption

export interface VariantRemovals {
  /** Variant ids deleted by this transaction. */
  removed: string[];
  /** One of them was adopted as Main: Main's content was replaced by that variant's route. */
  adopted: boolean;
}

function sameRoute(variant: unknown, main: { lng: number; lat: number }[]): boolean {
  const waypoints = (variant as Partial<RouteVariant> | undefined)?.waypoints;
  if (!Array.isArray(waypoints) || waypoints.length !== main.length) return false;
  return waypoints.every((wp, i) => wp?.lng === main[i]?.lng && wp?.lat === main[i]?.lat);
}

/**
 * Reads what a change to the `variants` map means for votes. An adopt is recognised from the
 * document itself, never from a client's say-so: in ONE transaction a variant is deleted, Main's
 * waypoint order changes, and Main's route afterwards equals the deleted variant's route. A
 * plain delete, or a delete merged together with unrelated Main edits, is not an adopt.
 *
 * (An editor can produce that signature by hand. That only lets someone who may already replace
 * Main, and adopt for real, reset Main's tally; viewers cannot write the document at all.)
 */
export function variantRemovalsOf(event: Y.YMapEvent<RouteVariant>, doc: Y.Doc): VariantRemovals {
  const roots = getRoomRoots(doc);
  const removed: string[] = [];
  let adopted = false;
  let main: { lng: number; lat: number }[] | null = null;
  const orderChanged = [...event.transaction.changed.keys()].some((type) => (type as unknown) === roots.waypointOrder);
  for (const [variantId, change] of event.changes.keys) {
    if (change.action !== 'delete') continue;
    removed.push(variantId);
    if (adopted || !orderChanged) continue;
    main ??= readMainWaypoints(roots);
    adopted = sameRoute(change.oldValue, main);
  }
  return { removed, adopted };
}

/** Calls `onRemoved` whenever a transaction deletes at least one variant. */
export function observeVariantRemovals(doc: Y.Doc, onRemoved: (removals: VariantRemovals) => void): void {
  getRoomRoots(doc).variants.observe((event) => {
    const removals = variantRemovalsOf(event, doc);
    if (removals.removed.length > 0) onRemoved(removals);
  });
}

/** Vote rows to discard for a removal. Adopting replaces Main's content, so Main starts again from zero. */
export function variantIdsToDrop(removals: VariantRemovals): string[] {
  return removals.adopted ? [...removals.removed, MAIN_VARIANT_ID] : removals.removed;
}

export function isVotableVariant(doc: Y.Doc, variantId: string): boolean {
  return variantId === MAIN_VARIANT_ID || getRoomRoots(doc).variants.has(variantId);
}

// ---------------------------------------------------------------------------------------------
// Store

export type CastResult = 'added' | 'removed' | 'unchanged' | 'anonymous-voter-cap' | 'voter-vote-cap';

export interface VoteSnapshot {
  tallies: Record<string, number>;
  /** Variant ids each voter key has voted for. */
  byVoter: Map<string, string[]>;
}

const EMPTY_VOTES: VotesMessage = { enabled: false, tallies: {}, mine: [] };

/** The frame content for one socket. `snapshot` is null while voting is off (nothing is shown). */
export function votesMessageFor(snapshot: VoteSnapshot | null, voterKey: string): VotesMessage {
  if (!snapshot) return EMPTY_VOTES;
  return { enabled: true, tallies: snapshot.tallies, mine: snapshot.byVoter.get(voterKey) ?? [] };
}

/**
 * Voting state in the room's SQLite: the setting in `room_meta`, the votes in `votes`. Nothing
 * is cached in memory, so hibernation and restarts lose nothing.
 */
export class VoteStore {
  private readonly storage: RoomStorageLike;
  private readonly meta: RoomPersistence;
  private readonly limits: VoteLimits;
  private tableReady = false;

  constructor(storage: RoomStorageLike, meta: RoomPersistence, limits: Partial<VoteLimits> = {}) {
    this.storage = storage;
    this.meta = meta;
    this.limits = { ...VOTE_LIMITS, ...limits };
  }

  private get sql() {
    if (!this.tableReady) {
      this.storage.sql.exec(
        'CREATE TABLE IF NOT EXISTS votes (variant_id TEXT NOT NULL, voter_key TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (variant_id, voter_key))'
      );
      this.tableReady = true;
    }
    return this.storage.sql;
  }

  isEnabled(): boolean {
    return this.meta.getMeta(META_VOTING_ENABLED) === '1';
  }

  enabledBy(): string | null {
    return this.meta.getMeta(META_VOTING_ENABLED_BY) || null;
  }

  /** Turns voting on or off. Turning it off keeps every vote. Returns whether the setting changed. */
  setEnabled(enabled: boolean, byUserId: string): boolean {
    const changed = this.isEnabled() !== enabled;
    this.storage.transactionSync(() => {
      this.meta.setMeta(META_VOTING_ENABLED, enabled ? '1' : '0');
      if (enabled) this.meta.setMeta(META_VOTING_ENABLED_BY, byUserId);
    });
    return changed;
  }

  /**
   * Records or withdraws one vote. Idempotent: voting twice for the same variant is one vote,
   * and withdrawing a vote that is not there changes nothing. The caller has already checked
   * that voting is on, that the variant exists and that the socket is within its rate limit.
   */
  cast(voterKey: string, variantId: string, on: boolean, now: number = Date.now()): CastResult {
    const sql = this.sql;
    return this.storage.transactionSync(() => {
      const mine = sql.exec('SELECT variant_id FROM votes WHERE voter_key = ?', voterKey).toArray();
      const has = mine.some((row) => row.variant_id === variantId);
      if (!on) {
        if (!has) return 'unchanged';
        sql.exec('DELETE FROM votes WHERE variant_id = ? AND voter_key = ?', variantId, voterKey);
        return 'removed';
      }
      if (has) return 'unchanged';
      if (mine.length >= this.limits.maxVotesPerVoter) return 'voter-vote-cap';
      if (mine.length === 0 && isAnonymousVoterKey(voterKey)) {
        const row = sql
          .exec("SELECT COUNT(DISTINCT voter_key) AS n FROM votes WHERE substr(voter_key, 1, 2) = 'a:'")
          .toArray()[0];
        if (Number(row?.n ?? 0) >= this.limits.maxAnonymousVoters) return 'anonymous-voter-cap';
      }
      sql.exec('INSERT INTO votes (variant_id, voter_key, created_at) VALUES (?, ?, ?)', variantId, voterKey, now);
      return 'added';
    });
  }

  /** Deletes every vote in the room. Returns how many there were. */
  clear(): number {
    const sql = this.sql;
    return this.storage.transactionSync(() => {
      const count = Number(sql.exec('SELECT COUNT(*) AS n FROM votes').toArray()[0]?.n ?? 0);
      if (count > 0) sql.exec('DELETE FROM votes');
      return count;
    });
  }

  /** Discards the votes of variants that are gone (or of Main after an adopt). Returns rows deleted. */
  dropVariants(variantIds: string[]): number {
    if (variantIds.length === 0) return 0;
    const sql = this.sql;
    return this.storage.transactionSync(() => {
      let dropped = 0;
      for (const variantId of variantIds) {
        dropped += Number(sql.exec('SELECT COUNT(*) AS n FROM votes WHERE variant_id = ?', variantId).toArray()[0]?.n ?? 0);
        sql.exec('DELETE FROM votes WHERE variant_id = ?', variantId);
      }
      return dropped;
    });
  }

  /**
   * Current tallies and each voter's votes. Votes for variants `isLive` no longer knows are
   * pruned here (lazily): the room also drops them the moment it sees a variant deleted, and
   * this catches anything that slipped past, such as a delete that arrived in an import.
   */
  snapshot(isLive: (variantId: string) => boolean): VoteSnapshot {
    const sql = this.sql;
    const rows = sql.exec('SELECT variant_id, voter_key FROM votes ORDER BY variant_id ASC, created_at ASC').toArray();
    const counts = new Map<string, number>();
    const byVoter = new Map<string, string[]>();
    const stale = new Set<string>();
    for (const row of rows) {
      const variantId = String(row.variant_id);
      if (stale.has(variantId)) continue;
      if (!counts.has(variantId) && !isLive(variantId)) {
        stale.add(variantId);
        continue;
      }
      counts.set(variantId, (counts.get(variantId) ?? 0) + 1);
      const voterKey = String(row.voter_key);
      const list = byVoter.get(voterKey);
      if (list) list.push(variantId);
      else byVoter.set(voterKey, [variantId]);
    }
    if (stale.size > 0) this.dropVariants([...stale]);
    return { tallies: Object.fromEntries(counts), byVoter };
  }
}
