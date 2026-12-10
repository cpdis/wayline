import { describe, expect, it } from 'vitest';
import {
  accessViewFor,
  decideOwnerAction,
  decideSocketRole,
  OPEN_ROOM,
  type OwnerAction,
  type OwnerCaller,
  type RoomAccessState,
  type RoomLockState,
  type SocketFacts,
} from './accessPolicy';

const OWNER = '3f0c9a52-7d1e-4b7a-9d55-0c1f6f1f2a10';
const OTHER = '9b2d6c1e-0a4f-4e0b-8a3c-5d7e9f1a2b3c';

const lock = (extra: Partial<RoomLockState> = {}): RoomLockState => ({
  ownerUserId: OWNER,
  locked: true,
  hasEditToken: true,
  editTokenGen: 3,
  ...extra,
});
const facts = (extra: Partial<SocketFacts> = {}): SocketFacts => ({
  userId: 'usr_anon01',
  verified: false,
  tokenGen: null,
  viewOnly: false,
  ...extra,
});

describe('decideSocketRole', () => {
  // [description, state, facts, role, isOwner]
  const table: [string, RoomLockState, SocketFacts, 'edit' | 'view', boolean][] = [
    ['unlocked, unowned: anonymous edits', lock({ locked: false, ownerUserId: null, hasEditToken: false, editTokenGen: 0 }), facts(), 'edit', false],
    ['unlocked, owned: anonymous edits', lock({ locked: false }), facts(), 'edit', false],
    ['unlocked, owned: signed-in stranger edits', lock({ locked: false }), facts({ userId: OTHER, verified: true }), 'edit', false],
    ['unlocked, owned: owner edits and is flagged', lock({ locked: false }), facts({ userId: OWNER, verified: true }), 'edit', true],
    ['locked: anonymous is view', lock(), facts(), 'view', false],
    ['locked: signed-in stranger (Pro or not) is view', lock(), facts({ userId: OTHER, verified: true }), 'view', false],
    ['locked: owner edits', lock(), facts({ userId: OWNER, verified: true }), 'edit', true],
    ['locked: an UNVERIFIED socket declaring the owner id is view', lock(), facts({ userId: OWNER, verified: false }), 'view', false],
    ['locked: current edit token edits', lock(), facts({ tokenGen: 3 }), 'edit', false],
    ['locked: signed-in stranger with the current token edits', lock(), facts({ userId: OTHER, verified: true, tokenGen: 3 }), 'edit', false],
    ['locked: a rotated-away token is view', lock(), facts({ tokenGen: 2 }), 'view', false],
    ['locked: a future generation is view', lock(), facts({ tokenGen: 4 }), 'view', false],
    ['locked, invite cleared: an old generation matching the counter is view', lock({ hasEditToken: false }), facts({ tokenGen: 3 }), 'view', false],
    ['locked with no invite ever: generation 0 does not match "no token"', lock({ hasEditToken: false, editTokenGen: 0 }), facts({ tokenGen: 0 }), 'view', false],
    ['view by choice: owner stays view (and is still the owner)', lock(), facts({ userId: OWNER, verified: true, viewOnly: true }), 'view', true],
    ['view by choice: token holder stays view', lock(), facts({ tokenGen: 3, viewOnly: true }), 'view', false],
    ['view by choice in an unlocked room is view', lock({ locked: false }), facts({ viewOnly: true }), 'view', false],
  ];
  it.each(table)('%s', (_name, state, who, role, isOwner) => {
    expect(decideSocketRole(state, who)).toEqual({ role, isOwner });
  });
});

describe('decideOwnerAction', () => {
  const state = (extra: Partial<RoomAccessState> = {}): RoomAccessState => ({ ...OPEN_ROOM, ...extra });
  const caller = (extra: Partial<OwnerCaller> = {}): OwnerCaller => ({
    userId: OWNER,
    isPro: true,
    creatorSecretMatches: false,
    ...extra,
  });
  const ALL: OwnerAction[] = ['claim', 'lock', 'unlock', 'invite', 'release'];
  const HASH = 'a'.repeat(64);

  describe('room created with a creator secret, not yet owned', () => {
    const room = state({ creatorSecretHash: HASH });
    it('the creator, signed in with Pro, claims it directly or by locking', () => {
      const creator = caller({ creatorSecretMatches: true });
      expect(decideOwnerAction(room, creator, 'claim')).toEqual({ ok: true, claims: true });
      expect(decideOwnerAction(room, creator, 'lock')).toEqual({ ok: true, claims: true });
    });
    it('a free creator cannot claim or lock', () => {
      const creator = caller({ creatorSecretMatches: true, isPro: false });
      expect(decideOwnerAction(room, creator, 'claim')).toEqual({ ok: false, status: 402, code: 'pro_required' });
      expect(decideOwnerAction(room, creator, 'lock')).toEqual({ ok: false, status: 402, code: 'pro_required' });
    });
    it('a Pro user without the creator secret cannot take the room', () => {
      for (const action of ['claim', 'lock'] as const) {
        expect(decideOwnerAction(room, caller(), action)).toEqual({ ok: false, status: 403, code: 'creator_secret_required' });
      }
    });
    it('nobody can unlock, invite or release an unowned room', () => {
      for (const action of ['unlock', 'invite', 'release'] as const) {
        expect(decideOwnerAction(room, caller({ creatorSecretMatches: true }), action)).toEqual({ ok: false, status: 403, code: 'not_owner' });
      }
    });
  });

  describe('room with no creator secret (migrated), not yet owned', () => {
    const room = state();
    it('the sole signed-in editor may claim it by locking', () => {
      expect(decideOwnerAction(room, caller({ soleVerifiedEditor: true }), 'lock')).toEqual({ ok: true, claims: true });
    });
    it('a Pro user who is not the sole signed-in editor cannot claim it', () => {
      expect(decideOwnerAction(room, caller(), 'lock')).toEqual({ ok: false, status: 403, code: 'not_sole_editor' });
      expect(decideOwnerAction(room, caller({ soleVerifiedEditor: false }), 'lock')).toEqual({
        ok: false,
        status: 403,
        code: 'not_sole_editor',
      });
    });
    it('claiming without locking is refused', () => {
      expect(decideOwnerAction(room, caller(), 'claim')).toEqual({ ok: false, status: 403, code: 'lock_to_claim' });
    });
    it('a free user cannot lock (so cannot claim)', () => {
      expect(decideOwnerAction(room, caller({ isPro: false }), 'lock')).toEqual({ ok: false, status: 402, code: 'pro_required' });
      expect(decideOwnerAction(room, caller({ isPro: false }), 'claim')).toEqual({ ok: false, status: 402, code: 'pro_required' });
    });
  });

  describe('owned room', () => {
    const room = state({ ownerUserId: OWNER, creatorSecretHash: HASH, locked: true });
    it('the Pro owner may do everything, without claiming again', () => {
      for (const action of ALL) {
        expect(decideOwnerAction(room, caller(), action)).toEqual({ ok: true, claims: false });
      }
    });
    it('nobody else may do anything: not a Pro user, not even one holding the creator secret', () => {
      for (const action of ALL) {
        for (const stranger of [
          caller({ userId: OTHER }),
          caller({ userId: OTHER, isPro: false }),
          caller({ userId: OTHER, creatorSecretMatches: true }),
        ]) {
          expect(decideOwnerAction(room, stranger, action)).toEqual({ ok: false, status: 403, code: 'not_owner' });
        }
      }
    });
    it('a lapsed owner can still unlock and release, but not lock or mint invites', () => {
      const lapsed = caller({ isPro: false });
      expect(decideOwnerAction(room, lapsed, 'unlock')).toEqual({ ok: true, claims: false });
      expect(decideOwnerAction(room, lapsed, 'release')).toEqual({ ok: true, claims: false });
      expect(decideOwnerAction(room, lapsed, 'claim')).toEqual({ ok: true, claims: false });
      expect(decideOwnerAction(room, lapsed, 'lock')).toEqual({ ok: false, status: 402, code: 'pro_required' });
      expect(decideOwnerAction(room, lapsed, 'invite')).toEqual({ ok: false, status: 402, code: 'pro_required' });
    });
  });
});

describe('accessViewFor', () => {
  it('shows invite details to the owner only', () => {
    expect(accessViewFor(lock(), true)).toEqual({ locked: true, hasOwner: true, isOwner: true, hasInvite: true, inviteGen: 3 });
    expect(accessViewFor(lock(), false)).toEqual({ locked: true, hasOwner: true, isOwner: false, hasInvite: false, inviteGen: null });
    expect(accessViewFor(lock({ hasEditToken: false }), true)).toMatchObject({ hasInvite: false, inviteGen: null });
  });
});
