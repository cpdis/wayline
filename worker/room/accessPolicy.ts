/**
 * Room ownership and lock rules (plan A0 D2, A3.6, A3.8), as pure functions so the whole
 * decision table is unit-tested without a Durable Object. Both the Worker (when it issues a
 * ticket) and the room (on connect and whenever the lock changes) call `decideSocketRole`.
 */
import type { RoomRole } from '../../shared/protocol';

/** What the room stores in `room_meta`. Secrets are held only as SHA-256 hex digests. */
export interface RoomAccessState {
  ownerUserId: string | null;
  locked: boolean;
  /** Digest of the creator secret recorded when the room was created; null for migrated rooms. */
  creatorSecretHash: string | null;
  editTokenHash: string | null;
  /** Bumped on every rotation, so a socket's grant can be re-checked without the token itself. */
  editTokenGen: number;
}

export const OPEN_ROOM: RoomAccessState = {
  ownerUserId: null,
  locked: false,
  creatorSecretHash: null,
  editTokenHash: null,
  editTokenGen: 0,
};

/** The part of the state a role decision needs; safe to pass around (no digests). */
export interface RoomLockState {
  ownerUserId: string | null;
  locked: boolean;
  hasEditToken: boolean;
  editTokenGen: number;
}

export function lockStateOf(state: RoomAccessState): RoomLockState {
  return {
    ownerUserId: state.ownerUserId,
    locked: state.locked,
    hasEditToken: state.editTokenHash !== null,
    editTokenGen: state.editTokenGen,
  };
}

/** What is known about one connection. Stored on the socket attachment; survives hibernation. */
export interface SocketFacts {
  userId: string;
  /** True only when `userId` is a Supabase id the Worker verified from a JWT. */
  verified: boolean;
  /** The edit-token generation this connection proved knowledge of, or null. */
  tokenGen: number | null;
  /** The user chose a read-only session (`?mode=view`). */
  viewOnly: boolean;
}

export interface SocketGrant {
  role: RoomRole;
  isOwner: boolean;
}

export function isRoomOwner(state: Pick<RoomLockState, 'ownerUserId'>, facts: Pick<SocketFacts, 'userId' | 'verified'>): boolean {
  // An anonymous socket may declare any id, including the owner's: only verified ids count.
  return facts.verified && state.ownerUserId !== null && facts.userId === state.ownerUserId;
}

/** Locked: owner → edit, current edit token → edit, everyone else → view. Unlocked: edit. */
export function decideSocketRole(state: RoomLockState, facts: SocketFacts): SocketGrant {
  const isOwner = isRoomOwner(state, facts);
  if (facts.viewOnly) return { role: 'view', isOwner };
  if (!state.locked || isOwner) return { role: 'edit', isOwner };
  const holdsCurrentToken =
    state.hasEditToken && facts.tokenGen !== null && facts.tokenGen === state.editTokenGen;
  return { role: holdsCurrentToken ? 'edit' : 'view', isOwner };
}

export type OwnerAction = 'claim' | 'lock' | 'unlock' | 'invite' | 'release';

export function isOwnerAction(value: unknown): value is OwnerAction {
  return value === 'claim' || value === 'lock' || value === 'unlock' || value === 'invite' || value === 'release';
}

/** The caller of an owner endpoint. Every field was established by the Worker, never the client. */
export interface OwnerCaller {
  /** Verified Supabase user id. */
  userId: string;
  isPro: boolean;
  /** The creator secret the caller presented matches the room's recorded digest. */
  creatorSecretMatches: boolean;
  /**
   * The caller has edited this room from a verified (signed-in) connection and no other
   * signed-in user has. Only consulted for rooms without a creator secret.
   */
  soleVerifiedEditor?: boolean;
}

export type OwnerDenial =
  | 'not_owner'
  | 'pro_required'
  | 'creator_secret_required'
  | 'lock_to_claim'
  | 'not_sole_editor';

export type OwnerDecision =
  | { ok: true; /** The caller becomes the owner as part of this action. */ claims: boolean }
  | { ok: false; status: 402 | 403; code: OwnerDenial };

/**
 * Who may do what:
 *  - Owned room: only the owner acts. Unlock and release never need Pro (a lapsed owner can
 *    always open the room again); lock and invite do.
 *  - Unowned room with a creator secret: a Pro user presenting that secret claims it (directly,
 *    or implicitly by locking).
 *  - Unowned room without a creator secret (every migrated room): a Pro user may claim it by
 *    locking only when they are the one signed-in person who has edited it on this server. Anyone
 *    with the link can open such a room, so "first to lock" alone would let a stranger take a
 *    route someone else built and demote its author to view-only.
 */
export function decideOwnerAction(
  state: RoomAccessState,
  caller: OwnerCaller,
  action: OwnerAction
): OwnerDecision {
  if (state.ownerUserId !== null) {
    if (state.ownerUserId !== caller.userId) return { ok: false, status: 403, code: 'not_owner' };
    if ((action === 'lock' || action === 'invite') && !caller.isPro) {
      return { ok: false, status: 402, code: 'pro_required' };
    }
    return { ok: true, claims: false };
  }

  if (action !== 'claim' && action !== 'lock') return { ok: false, status: 403, code: 'not_owner' };
  if (!caller.isPro) return { ok: false, status: 402, code: 'pro_required' };
  if (state.creatorSecretHash !== null) {
    return caller.creatorSecretMatches
      ? { ok: true, claims: true }
      : { ok: false, status: 403, code: 'creator_secret_required' };
  }
  if (action !== 'lock') return { ok: false, status: 403, code: 'lock_to_claim' };
  return caller.soleVerifiedEditor === true
    ? { ok: true, claims: true }
    : { ok: false, status: 403, code: 'not_sole_editor' };
}

/** The caller-specific view of a room's access state returned by the HTTP endpoints. */
export interface RoomAccessView {
  locked: boolean;
  hasOwner: boolean;
  isOwner: boolean;
  /** An edit-invite token exists (owner only; false for everyone else). */
  hasInvite: boolean;
  /** Current invite generation (owner only; null for everyone else). */
  inviteGen: number | null;
}

export function accessViewFor(state: RoomLockState, isOwner: boolean): RoomAccessView {
  return {
    locked: state.locked,
    hasOwner: state.ownerUserId !== null,
    isOwner,
    hasInvite: isOwner && state.hasEditToken,
    inviteGen: isOwner && state.hasEditToken ? state.editTokenGen : null,
  };
}
