import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { getRoomRoots, seedRoomDefaults } from '../../shared/roomDoc';
import { MAIN_VARIANT_ID } from '../../shared/roomId';
import type { RouteVariant, Waypoint } from '../../src/types/route';
import { PersistedRoomDoc, RoomPersistence } from './persistence';
import { MemoryRoomStorage } from './testStorage';
import {
  decideVotingAction,
  isVotableVariant,
  observeVariantRemovals,
  takeVoteToken,
  variantRemovalsOf,
  variantIdsToDrop,
  VOTE_LIMITS,
  VoteStore,
  voterKeyOf,
  votesMessageFor,
  type VoteBucket,
  type VoteLimits,
  type VotingAction,
} from './votes';

const ALICE = '3f0c9a52-7d1e-4b7a-9d55-0c1f6f1f2a10';
const BOB = '9b2d6c1e-0a4f-4e0b-8a3c-5d7e9f1a2b3c';
const everything = () => true;

function newStore(limits: Partial<VoteLimits> = {}) {
  const storage = new MemoryRoomStorage();
  const meta = new RoomPersistence(storage);
  return { storage, meta, store: new VoteStore(storage, meta, limits) };
}

describe('voterKeyOf', () => {
  it('keeps verified and anonymous identities disjoint, even for the same id string', () => {
    const verified = voterKeyOf({ userId: ALICE, verified: true });
    const spoof = voterKeyOf({ userId: ALICE, verified: false });
    expect(verified).toBe(`u:${ALICE}`);
    expect(spoof).toBe(`a:${ALICE}`);
    expect(spoof).not.toBe(verified);
  });

  it('no declared id can produce a verified key', () => {
    // Declared ids match /^[a-zA-Z0-9_-]{4,64}$/ and always get the `a:` prefix from the server.
    for (const declared of ['u_abcd', 'usr_1234', `u-${ALICE}`, ALICE]) {
      expect(voterKeyOf({ userId: declared, verified: false }).startsWith('a:')).toBe(true);
    }
  });
});

describe('VoteStore — casting', () => {
  it('one vote per variant per voter: voting twice is idempotent', () => {
    const { store, storage } = newStore();
    expect(store.cast('a:usr_1', 'main', true)).toBe('added');
    expect(store.cast('a:usr_1', 'main', true)).toBe('unchanged');
    expect(store.cast('a:usr_1', 'main', true)).toBe('unchanged');
    expect(storage.count('votes')).toBe(1);
    expect(store.snapshot(everything).tallies).toEqual({ main: 1 });
  });

  it('toggles: a vote can be withdrawn and cast again; withdrawing nothing changes nothing', () => {
    const { store } = newStore();
    expect(store.cast('a:usr_1', 'var_a', false)).toBe('unchanged');
    expect(store.cast('a:usr_1', 'var_a', true)).toBe('added');
    expect(store.cast('a:usr_1', 'var_a', false)).toBe('removed');
    expect(store.cast('a:usr_1', 'var_a', false)).toBe('unchanged');
    expect(store.snapshot(everything).tallies).toEqual({});
    expect(store.cast('a:usr_1', 'var_a', true)).toBe('added');
    expect(store.snapshot(everything).tallies).toEqual({ var_a: 1 });
  });

  it('a voter may back several options; tallies count voters per variant', () => {
    const { store } = newStore();
    store.cast('a:usr_1', 'main', true);
    store.cast('a:usr_1', 'var_a', true);
    store.cast('a:usr_2', 'var_a', true);
    store.cast(`u:${ALICE}`, 'var_a', true);
    const snap = store.snapshot(everything);
    expect(snap.tallies).toEqual({ main: 1, var_a: 3 });
    expect(snap.byVoter.get('a:usr_1')).toEqual(['main', 'var_a']);
    expect(snap.byVoter.get(`u:${ALICE}`)).toEqual(['var_a']);
    expect(snap.byVoter.get('a:nobody')).toBeUndefined();
  });

  it('an anonymous socket declaring a signed-in user\'s id cannot vote as them or remove their vote', () => {
    const { store } = newStore();
    const alice = voterKeyOf({ userId: ALICE, verified: true });
    const spoof = voterKeyOf({ userId: ALICE, verified: false });
    store.cast(alice, 'var_a', true);

    // Withdrawing "her" vote under the spoofed identity touches nothing.
    expect(store.cast(spoof, 'var_a', false)).toBe('unchanged');
    expect(store.snapshot(everything).byVoter.get(alice)).toEqual(['var_a']);

    // Voting under the spoofed identity is a separate (anonymous) vote, not hers.
    expect(store.cast(spoof, 'main', true)).toBe('added');
    const snap = store.snapshot(everything);
    expect(snap.byVoter.get(alice)).toEqual(['var_a']);
    expect(snap.byVoter.get(spoof)).toEqual(['main']);
    expect(snap.tallies).toEqual({ main: 1, var_a: 1 });

    // And the real user withdrawing her vote leaves the spoof's alone.
    expect(store.cast(alice, 'var_a', false)).toBe('removed');
    expect(store.snapshot(everything).tallies).toEqual({ main: 1 });
  });

  it('caps distinct anonymous voters per room; signed-in voters and existing voters are unaffected', () => {
    const { store } = newStore({ maxAnonymousVoters: 3 });
    for (const id of ['usr_1', 'usr_2', 'usr_3']) expect(store.cast(`a:${id}`, 'main', true)).toBe('added');
    expect(store.cast('a:usr_4', 'main', true)).toBe('anonymous-voter-cap');
    expect(store.cast('a:usr_4', 'var_a', true)).toBe('anonymous-voter-cap');
    // Someone already counted can still vote for another option, and change their mind.
    expect(store.cast('a:usr_1', 'var_a', true)).toBe('added');
    expect(store.cast('a:usr_1', 'var_a', false)).toBe('removed');
    // Verified voters are never counted against the anonymous cap.
    expect(store.cast(`u:${ALICE}`, 'main', true)).toBe('added');
    expect(store.cast(`u:${BOB}`, 'main', true)).toBe('added');
    expect(store.snapshot(everything).tallies).toEqual({ main: 5 });
    // A seat frees up when an anonymous voter withdraws their last vote.
    expect(store.cast('a:usr_2', 'main', false)).toBe('removed');
    expect(store.cast('a:usr_4', 'main', true)).toBe('added');
  });

  it('a "_" in an id is not a wildcard when anonymous voters are counted', () => {
    const { store } = newStore({ maxAnonymousVoters: 1 });
    // `u:a_x` must not be mistaken for an anonymous key by a LIKE-style match on "a:".
    store.cast('u:a:x', 'main', true);
    expect(store.cast('a:usr_1', 'main', true)).toBe('added');
    expect(store.cast('a:usr_2', 'main', true)).toBe('anonymous-voter-cap');
  });

  it('caps the votes one voter can hold', () => {
    const { store } = newStore({ maxVotesPerVoter: 2 });
    expect(store.cast('a:usr_1', 'var_a', true)).toBe('added');
    expect(store.cast('a:usr_1', 'var_b', true)).toBe('added');
    expect(store.cast('a:usr_1', 'var_c', true)).toBe('voter-vote-cap');
    expect(store.cast('a:usr_1', 'var_a', true)).toBe('unchanged');
    expect(store.cast('a:usr_1', 'var_a', false)).toBe('removed');
    expect(store.cast('a:usr_1', 'var_c', true)).toBe('added');
  });

  it('a failed write leaves no partial vote', () => {
    const { store, storage } = newStore();
    storage.failNextTransaction = true;
    expect(() => store.cast('a:usr_1', 'main', true)).toThrow();
    expect(store.snapshot(everything).tallies).toEqual({});
  });
});

describe('VoteStore — voting mode, clearing and pruning', () => {
  it('is off by default; turning it off keeps the votes', () => {
    const { store } = newStore();
    expect(store.isEnabled()).toBe(false);
    expect(store.enabledBy()).toBeNull();
    expect(store.setEnabled(true, ALICE)).toBe(true);
    expect(store.setEnabled(true, ALICE)).toBe(false);
    store.cast('a:usr_1', 'main', true);
    expect(store.setEnabled(false, BOB)).toBe(true);
    expect(store.isEnabled()).toBe(false);
    // Whoever turned it off is not recorded as the enabler.
    expect(store.enabledBy()).toBe(ALICE);
    expect(store.snapshot(everything).tallies).toEqual({ main: 1 });
    store.setEnabled(true, BOB);
    expect(store.enabledBy()).toBe(BOB);
    expect(store.snapshot(everything).tallies).toEqual({ main: 1 });
  });

  it('survives a restart: a new store over the same storage sees the setting and every vote', () => {
    const { store, storage, meta } = newStore();
    store.setEnabled(true, ALICE);
    store.cast(`u:${ALICE}`, 'var_a', true);
    store.cast('a:usr_1', 'var_a', true);
    const reopened = new VoteStore(storage, new RoomPersistence(storage));
    expect(reopened.isEnabled()).toBe(true);
    expect(reopened.enabledBy()).toBe(ALICE);
    expect(reopened.snapshot(everything).tallies).toEqual({ var_a: 2 });
    expect(meta.getMeta('voting_enabled')).toBe('1');
  });

  it('clear deletes every vote and reports how many', () => {
    const { store, storage } = newStore();
    store.setEnabled(true, ALICE);
    store.cast('a:usr_1', 'main', true);
    store.cast('a:usr_2', 'var_a', true);
    expect(store.clear()).toBe(2);
    expect(store.clear()).toBe(0);
    expect(storage.count('votes')).toBe(0);
    expect(store.isEnabled()).toBe(true);
  });

  it('dropVariants discards only the named variants\' votes', () => {
    const { store } = newStore();
    store.cast('a:usr_1', 'main', true);
    store.cast('a:usr_1', 'var_a', true);
    store.cast('a:usr_2', 'var_a', true);
    store.cast('a:usr_2', 'var_b', true);
    expect(store.dropVariants(['var_a', 'var_gone'])).toBe(2);
    expect(store.dropVariants([])).toBe(0);
    expect(store.snapshot(everything).tallies).toEqual({ main: 1, var_b: 1 });
  });

  it('snapshot prunes votes for variants that no longer exist, lazily and for good', () => {
    const { store, storage } = newStore();
    store.cast('a:usr_1', 'main', true);
    store.cast('a:usr_1', 'var_gone', true);
    store.cast('a:usr_2', 'var_gone', true);
    store.cast('a:usr_2', 'var_kept', true);
    const live = new Set(['main', 'var_kept']);
    const snap = store.snapshot((id) => live.has(id));
    expect(snap.tallies).toEqual({ main: 1, var_kept: 1 });
    expect(snap.byVoter.get('a:usr_1')).toEqual(['main']);
    expect(snap.byVoter.get('a:usr_2')).toEqual(['var_kept']);
    expect(storage.count('votes')).toBe(2);
    // The variant id coming back (an undo) does not resurrect the pruned votes.
    expect(store.snapshot(everything).tallies).toEqual({ main: 1, var_kept: 1 });
  });

  it('votesMessageFor: off shows nothing; on gives tallies plus the receiver\'s own votes', () => {
    const { store } = newStore();
    store.cast('a:usr_1', 'main', true);
    store.cast('a:usr_2', 'main', true);
    const snap = store.snapshot(everything);
    expect(votesMessageFor(null, 'a:usr_1')).toEqual({ enabled: false, tallies: {}, mine: [] });
    expect(votesMessageFor(snap, 'a:usr_1')).toEqual({ enabled: true, tallies: { main: 2 }, mine: ['main'] });
    expect(votesMessageFor(snap, 'a:usr_9')).toEqual({ enabled: true, tallies: { main: 2 }, mine: [] });
  });
});

describe('takeVoteToken', () => {
  const limits = { burst: 3, refillMs: 1000 };

  it('allows a burst, then refuses until a token has refilled', () => {
    let bucket: VoteBucket | undefined;
    const results: boolean[] = [];
    for (let i = 0; i < 5; i++) {
      const taken = takeVoteToken(bucket, 10_000, limits);
      bucket = taken.bucket;
      results.push(taken.allowed);
    }
    expect(results).toEqual([true, true, true, false, false]);
    expect(takeVoteToken(bucket, 10_999, limits).allowed).toBe(false);
    const later = takeVoteToken(bucket, 11_000, limits);
    expect(later.allowed).toBe(true);
    expect(takeVoteToken(later.bucket, 11_001, limits).allowed).toBe(false);
  });

  it('never banks more than the burst, however long the socket was idle', () => {
    let bucket = takeVoteToken(undefined, 0, limits).bucket;
    let allowed = 0;
    for (let i = 0; i < 10; i++) {
      const taken = takeVoteToken(bucket, 3_600_000, limits);
      bucket = taken.bucket;
      if (taken.allowed) allowed += 1;
    }
    expect(allowed).toBe(3);
  });

  it('a clock going backwards refills nothing, and a corrupt bucket starts over', () => {
    const drained: VoteBucket = { tokens: 0, at: 50_000 };
    expect(takeVoteToken(drained, 10_000, limits).allowed).toBe(false);
    for (const corrupt of [{ tokens: NaN, at: 0 }, { tokens: 99, at: 0 }, { tokens: -1, at: 0 }, { tokens: 1, at: Infinity }]) {
      const taken = takeVoteToken(corrupt, 10_000, limits);
      expect(taken.allowed).toBe(true);
      expect(taken.bucket.tokens).toBe(2);
    }
  });

  it('survives a JSON round trip (the socket attachment) unchanged', () => {
    const first = takeVoteToken(undefined, 1_000, VOTE_LIMITS).bucket;
    expect(takeVoteToken(JSON.parse(JSON.stringify(first)) as VoteBucket, 1_500, VOTE_LIMITS)).toEqual(
      takeVoteToken(first, 1_500, VOTE_LIMITS)
    );
  });

  it('the production limits allow a burst of 12 and 30 a minute sustained', () => {
    let bucket: VoteBucket | undefined;
    let allowed = 0;
    for (let ms = 0; ms < 60_000; ms += 100) {
      const taken = takeVoteToken(bucket, ms);
      bucket = taken.bucket;
      if (taken.allowed) allowed += 1;
    }
    expect(allowed).toBe(12 + 29);
  });
});

describe('decideVotingAction — who may toggle voting or clear the votes', () => {
  type Row = [
    label: string,
    room: { owner: string | null; enabledBy?: string | null },
    caller: { id: string; pro: boolean; inRoom: boolean },
    expected: Record<VotingAction, 'ok' | 'not_owner' | 'pro_required' | 'not_in_room'>,
  ];
  const rows: Row[] = [
    // Owned rooms: the owner alone, connected or not; only enabling needs Pro.
    ['owned · Pro owner', { owner: ALICE }, { id: ALICE, pro: true, inRoom: true }, { enable: 'ok', disable: 'ok', clear: 'ok' }],
    ['owned · Pro owner, not connected', { owner: ALICE }, { id: ALICE, pro: true, inRoom: false }, { enable: 'ok', disable: 'ok', clear: 'ok' }],
    ['owned · lapsed owner', { owner: ALICE }, { id: ALICE, pro: false, inRoom: true }, { enable: 'pro_required', disable: 'ok', clear: 'ok' }],
    ['owned · other Pro user in the room', { owner: ALICE }, { id: BOB, pro: true, inRoom: true }, { enable: 'not_owner', disable: 'not_owner', clear: 'not_owner' }],
    ['owned · other Pro user who turned voting on before the room was claimed', { owner: ALICE, enabledBy: BOB }, { id: BOB, pro: true, inRoom: true }, { enable: 'not_owner', disable: 'not_owner', clear: 'not_owner' }],
    ['owned · other free user', { owner: ALICE }, { id: BOB, pro: false, inRoom: true }, { enable: 'not_owner', disable: 'not_owner', clear: 'not_owner' }],
    // Unowned rooms: any signed-in Pro user who is in the room.
    ['unowned · Pro user in the room', { owner: null }, { id: BOB, pro: true, inRoom: true }, { enable: 'ok', disable: 'ok', clear: 'ok' }],
    ['unowned · Pro user not in the room', { owner: null }, { id: BOB, pro: true, inRoom: false }, { enable: 'not_in_room', disable: 'not_in_room', clear: 'not_in_room' }],
    ['unowned · free user in the room', { owner: null }, { id: BOB, pro: false, inRoom: true }, { enable: 'pro_required', disable: 'pro_required', clear: 'pro_required' }],
    ['unowned · free user, voting enabled by someone else', { owner: null, enabledBy: ALICE }, { id: BOB, pro: false, inRoom: true }, { enable: 'pro_required', disable: 'pro_required', clear: 'pro_required' }],
    ['unowned · lapsed user who turned voting on', { owner: null, enabledBy: BOB }, { id: BOB, pro: false, inRoom: true }, { enable: 'pro_required', disable: 'ok', clear: 'ok' }],
    ['unowned · lapsed enabler, not in the room', { owner: null, enabledBy: BOB }, { id: BOB, pro: false, inRoom: false }, { enable: 'not_in_room', disable: 'not_in_room', clear: 'not_in_room' }],
    ['unowned · another Pro user may turn off what someone else turned on', { owner: null, enabledBy: ALICE }, { id: BOB, pro: true, inRoom: true }, { enable: 'ok', disable: 'ok', clear: 'ok' }],
  ];

  it.each(rows)('%s', (_label, room, caller, expected) => {
    for (const action of ['enable', 'disable', 'clear'] as const) {
      const decision = decideVotingAction(
        { ownerUserId: room.owner, enabledBy: room.enabledBy ?? null },
        { userId: caller.id, isPro: caller.pro, inRoom: caller.inRoom },
        action
      );
      expect(decision.ok ? 'ok' : decision.code, action).toBe(expected[action]);
      if (!decision.ok) expect(decision.status, action).toBe(decision.code === 'pro_required' ? 402 : 403);
    }
  });
});

describe('document changes: deleted variants and adoption (raw Yjs; the real client actions are covered in src/sync/cloudflare/voteDocChanges.test.ts)', () => {
  const wp = (id: string, lng: number, lat: number): Waypoint => ({ id, lng, lat, modeFromPrev: 'trail' });
  const variant = (id: string, waypoints: Waypoint[]): RouteVariant => ({
    id,
    name: id,
    color: '#2563EB',
    authorId: 'usr_1',
    authorName: 'Zoë',
    createdAt: 1,
    waypoints,
  });

  function setMain(doc: Y.Doc, waypoints: Waypoint[]) {
    const { waypointOrder, waypointsById } = getRoomRoots(doc);
    for (const id of waypointOrder.toArray()) waypointsById.delete(id);
    waypointOrder.delete(0, waypointOrder.length);
    for (const w of waypoints) waypointsById.set(w.id, w);
    if (waypoints.length > 0) waypointOrder.push(waypoints.map((w) => w.id));
  }

  /** The same writes the client's adoptVariantAsMain makes, in one transaction. */
  function adopt(doc: Y.Doc, id: string) {
    doc.transact(() => {
      const { variants } = getRoomRoots(doc);
      const target = variants.get(id)!;
      setMain(doc, target.waypoints.map((w, i) => wp(`new_${id}_${i}`, w.lng, w.lat)));
      variants.delete(id);
    });
  }

  function setup() {
    const storage = new MemoryRoomStorage();
    const persisted = new PersistedRoomDoc(new RoomPersistence(storage));
    const { doc } = persisted;
    seedRoomDefaults(doc, 'seed');
    const store = new VoteStore(storage, persisted.persistence);
    const seen: ReturnType<typeof variantRemovalsOf>[] = [];
    observeVariantRemovals(doc, (removals) => {
      seen.push(removals);
      store.dropVariants(variantIdsToDrop(removals));
    });
    doc.transact(() => {
      setMain(doc, [wp('m1', 115.8, -31.9), wp('m2', 115.9, -31.95)]);
      getRoomRoots(doc).variants.set('var_a', variant('var_a', [wp('a1', 1, 1), wp('a2', 2, 2)]));
      getRoomRoots(doc).variants.set('var_b', variant('var_b', [wp('b1', 5, 5), wp('b2', 6, 6)]));
    });
    const live = (id: string) => isVotableVariant(doc, id);
    return { storage, doc, store, seen, live, tallies: () => store.snapshot(live).tallies };
  }

  it('only Main and existing variants are votable', () => {
    const { doc } = setup();
    expect(isVotableVariant(doc, MAIN_VARIANT_ID)).toBe(true);
    expect(isVotableVariant(doc, 'var_a')).toBe(true);
    expect(isVotableVariant(doc, 'var_nope')).toBe(false);
    expect(isVotableVariant(doc, '')).toBe(false);
  });

  it('a plain delete discards that variant\'s votes and leaves the rest', () => {
    const { doc, store, seen, tallies, storage } = setup();
    store.cast('a:usr_1', MAIN_VARIANT_ID, true);
    store.cast('a:usr_1', 'var_a', true);
    store.cast('a:usr_2', 'var_b', true);
    getRoomRoots(doc).variants.delete('var_a');
    expect(seen).toEqual([{ removed: ['var_a'], adopted: false }]);
    expect(tallies()).toEqual({ main: 1, var_b: 1 });
    expect(storage.count('votes')).toBe(2);
  });

  it('adopt discards the adopted variant\'s votes AND resets Main\'s tally', () => {
    const { doc, store, seen, tallies, storage } = setup();
    store.cast('a:usr_1', MAIN_VARIANT_ID, true);
    store.cast('a:usr_2', MAIN_VARIANT_ID, true);
    store.cast('a:usr_1', 'var_a', true);
    store.cast(`u:${ALICE}`, 'var_a', true);
    store.cast('a:usr_2', 'var_b', true);
    expect(tallies()).toEqual({ main: 2, var_a: 2, var_b: 1 });

    adopt(doc, 'var_a');
    expect(seen).toEqual([{ removed: ['var_a'], adopted: true }]);
    // Main now holds different content, so it starts again from zero; var_b keeps its vote.
    expect(tallies()).toEqual({ var_b: 1 });
    expect(storage.count('votes')).toBe(1);
  });

  it('a delete in the same transaction as an unrelated Main edit is not an adopt', () => {
    const { doc, store, seen, tallies } = setup();
    store.cast('a:usr_1', MAIN_VARIANT_ID, true);
    store.cast('a:usr_1', 'var_a', true);
    doc.transact(() => {
      getRoomRoots(doc).variants.delete('var_a');
      setMain(doc, [wp('x1', 9, 9), wp('x2', 8, 8), wp('x3', 7, 7)]);
    });
    expect(seen).toEqual([{ removed: ['var_a'], adopted: false }]);
    expect(tallies()).toEqual({ main: 1 });
  });

  it('replacing or re-adding a variant is not a removal', () => {
    const { doc, seen } = setup();
    const { variants } = getRoomRoots(doc);
    variants.set('var_a', variant('var_a', [wp('a9', 9, 9)]));
    doc.transact(() => {
      const kept = variants.get('var_b')!;
      variants.delete('var_b');
      variants.set('var_b', kept);
    });
    expect(seen).toEqual([]);
  });

  it('arrives the same way through a remote update, as it does in the room', () => {
    const { doc, store, seen, tallies } = setup();
    store.cast('a:usr_1', MAIN_VARIANT_ID, true);
    store.cast('a:usr_1', 'var_b', true);
    const client = new Y.Doc();
    Y.applyUpdate(client, Y.encodeStateAsUpdate(doc));
    const before = Y.encodeStateVector(client);
    adopt(client, 'var_b');
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(client, before), 'client');
    expect(seen).toEqual([{ removed: ['var_b'], adopted: true }]);
    expect(tallies()).toEqual({});
  });
});
