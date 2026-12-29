import { describe, expect, it } from 'vitest';
import { decideSocketRole, lockStateOf, OPEN_ROOM, type SocketFacts } from './accessPolicy';
import { applyOwnerAction, digestsEqual, RoomAccessStore, sha256Hex } from './accessStore';
import { RoomPersistence } from './persistence';
import { MemoryRoomStorage } from './testStorage';
import { randomToken } from './ticket';

const OWNER = '3f0c9a52-7d1e-4b7a-9d55-0c1f6f1f2a10';
const OTHER = '9b2d6c1e-0a4f-4e0b-8a3c-5d7e9f1a2b3c';

/** By default OWNER has already edited the room while signed in, so OWNER may claim it. */
function open(storage = new MemoryRoomStorage(), editors: string[] = [OWNER]) {
  const store = new RoomAccessStore(storage, new RoomPersistence(storage));
  for (const id of editors) store.recordVerifiedEditor(id);
  return { storage, store };
}
const pro = (userId: string, creatorSecretHash: string | null = null) => ({ userId, isPro: true, creatorSecretHash });
const free = (userId: string, creatorSecretHash: string | null = null) => ({ userId, isPro: false, creatorSecretHash });
const anon = (extra: Partial<SocketFacts> = {}): SocketFacts => ({ userId: 'usr_anon01', verified: false, tokenGen: null, viewOnly: false, ...extra });

describe('digests', () => {
  it('sha256Hex matches a known vector', async () => {
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
  it('digestsEqual is exact and never matches missing or malformed digests', async () => {
    const a = await sha256Hex('one');
    expect(digestsEqual(a, await sha256Hex('one'))).toBe(true);
    expect(digestsEqual(a, await sha256Hex('two'))).toBe(false);
    expect(digestsEqual(null, null)).toBe(false);
    expect(digestsEqual(a, null)).toBe(false);
    expect(digestsEqual('', '')).toBe(false);
    expect(digestsEqual(a.slice(0, 63), a.slice(0, 63))).toBe(false);
  });
});

describe('RoomAccessStore', () => {
  it('claims the second person once, across restarts', () => {
    const storage = new MemoryRoomStorage();
    expect(open(storage).store.claimSecondPerson()).toBe(true);
    expect(open(storage).store.claimSecondPerson()).toBe(false);
  });

  it('a room nobody touched is open', () => {
    expect(open().store.read()).toEqual(OPEN_ROOM);
  });

  it('stores only digests, and state survives a fresh instance over the same storage (restart)', async () => {
    const { storage, store } = open();
    const creatorSecret = randomToken();
    const token = randomToken();
    store.recordCreatorSecret(await sha256Hex(creatorSecret));
    const creator = pro(OWNER, await sha256Hex(creatorSecret));
    expect(applyOwnerAction(store, creator, 'lock', null)).toMatchObject({ ok: true, claimed: true });
    expect(applyOwnerAction(store, creator, 'invite', await sha256Hex(token))).toMatchObject({ ok: true });

    const reopened = new RoomAccessStore(storage, new RoomPersistence(storage)).read();
    expect(reopened).toEqual({
      ownerUserId: OWNER,
      locked: true,
      creatorSecretHash: await sha256Hex(creatorSecret),
      editTokenHash: await sha256Hex(token),
      editTokenGen: 1,
    });
    const everything = JSON.stringify(storage.db.prepare('SELECT * FROM room_meta').all());
    expect(everything).not.toContain(token);
    expect(everything).not.toContain(creatorSecret);
  });

  it('the creator secret is recorded once and never replaced', async () => {
    const { store } = open();
    const first = await sha256Hex('first');
    expect(store.recordCreatorSecret(first)).toBe(true);
    expect(store.recordCreatorSecret(await sha256Hex('second'))).toBe(false);
    expect(store.recordCreatorSecret('not-a-digest')).toBe(false);
    expect(store.read().creatorSecretHash).toBe(first);
  });

  it('a failed write leaves the previous state intact', async () => {
    const { storage, store } = open();
    applyOwnerAction(store, pro(OWNER), 'lock', null);
    storage.failNextTransaction = true;
    expect(() => applyOwnerAction(store, pro(OWNER), 'release', null)).toThrow();
    expect(store.read()).toMatchObject({ ownerUserId: OWNER, locked: true });
  });
});

describe('claim rules, end to end on the store', () => {
  it('room with a creator secret: only the Pro creator can claim; then only the owner acts', async () => {
    const { store } = open();
    const secret = randomToken();
    store.recordCreatorSecret(await sha256Hex(secret));
    const right = await sha256Hex(secret);
    const wrong = await sha256Hex(randomToken());

    expect(applyOwnerAction(store, pro(OTHER, wrong), 'claim', null)).toMatchObject({ ok: false, code: 'creator_secret_required' });
    expect(applyOwnerAction(store, pro(OTHER), 'lock', null)).toMatchObject({ ok: false, code: 'creator_secret_required' });
    expect(applyOwnerAction(store, free(OWNER, right), 'claim', null)).toMatchObject({ ok: false, status: 402, code: 'pro_required' });
    expect(store.read().ownerUserId).toBe(null);

    expect(applyOwnerAction(store, pro(OWNER, right), 'claim', null)).toMatchObject({ ok: true, claimed: true });
    expect(store.read()).toMatchObject({ ownerUserId: OWNER, locked: false });

    // A second Pro user, even one who somehow has the creator secret, is refused everything.
    for (const action of ['claim', 'lock', 'unlock', 'invite', 'release'] as const) {
      expect(applyOwnerAction(store, pro(OTHER, right), action, 'f'.repeat(64))).toMatchObject({ ok: false, status: 403, code: 'not_owner' });
    }
    expect(store.read()).toMatchObject({ ownerUserId: OWNER, locked: false, editTokenHash: null });
  });

  it('migrated room edited by two signed-in people: neither can claim it', () => {
    const { store } = open(undefined, []);
    store.recordVerifiedEditor(OWNER);
    store.recordVerifiedEditor(OTHER);
    expect(store.recordVerifiedEditor(OWNER)).toBe(false);
    expect(store.verifiedEditors()).toEqual([OWNER, OTHER]);
    expect(applyOwnerAction(store, pro(OWNER), 'lock', null)).toMatchObject({ ok: false, code: 'not_sole_editor' });
    expect(applyOwnerAction(store, pro(OTHER), 'lock', null)).toMatchObject({ ok: false, code: 'not_sole_editor' });
  });

  it('migrated room (no creator secret): only the sole signed-in editor can claim it by locking', () => {
    const { store } = open(undefined, []);
    expect(applyOwnerAction(store, free(OTHER), 'lock', null)).toMatchObject({ ok: false, status: 402 });
    expect(applyOwnerAction(store, pro(OWNER), 'claim', null)).toMatchObject({ ok: false, code: 'lock_to_claim' });
    // Nobody has edited it here yet: a stranger with the link cannot take it.
    expect(applyOwnerAction(store, pro(OWNER), 'lock', null)).toMatchObject({ ok: false, code: 'not_sole_editor' });
    store.recordVerifiedEditor(OWNER);
    expect(applyOwnerAction(store, pro(OTHER), 'lock', null)).toMatchObject({ ok: false, code: 'not_sole_editor' });
    expect(applyOwnerAction(store, pro(OWNER), 'lock', null)).toMatchObject({ ok: true, claimed: true });
    expect(applyOwnerAction(store, pro(OTHER), 'lock', null)).toMatchObject({ ok: false, code: 'not_owner' });
    expect(applyOwnerAction(store, pro(OTHER), 'unlock', null)).toMatchObject({ ok: false, code: 'not_owner' });
    expect(store.read()).toMatchObject({ ownerUserId: OWNER, locked: true });
  });

  it('a lapsed owner keeps the room as it is, can unlock, but cannot lock again or mint invites', async () => {
    const { store } = open();
    applyOwnerAction(store, pro(OWNER), 'lock', null);
    applyOwnerAction(store, pro(OWNER), 'invite', await sha256Hex('t1'));
    const before = store.read();

    expect(applyOwnerAction(store, free(OWNER), 'invite', await sha256Hex('t2'))).toMatchObject({ ok: false, status: 402 });
    expect(applyOwnerAction(store, free(OWNER), 'lock', null)).toMatchObject({ ok: false, status: 402 });
    expect(store.read()).toEqual(before);

    expect(applyOwnerAction(store, free(OWNER), 'unlock', null)).toMatchObject({ ok: true });
    expect(store.read()).toMatchObject({ ownerUserId: OWNER, locked: false, editTokenGen: 1 });
    expect(applyOwnerAction(store, free(OWNER), 'lock', null)).toMatchObject({ ok: false, status: 402 });
    expect(store.read().locked).toBe(false);
  });

  it('release returns the room to open and lets the creator claim again', async () => {
    const { store } = open();
    const creator = await sha256Hex('creator-secret');
    store.recordCreatorSecret(creator);
    applyOwnerAction(store, pro(OWNER, creator), 'lock', null);
    applyOwnerAction(store, pro(OWNER, creator), 'invite', await sha256Hex('t1'));
    expect(applyOwnerAction(store, pro(OWNER), 'release', null)).toMatchObject({ ok: true });
    expect(store.read()).toMatchObject({ ownerUserId: null, locked: false, editTokenHash: null, editTokenGen: 2 });
    expect(applyOwnerAction(store, pro(OTHER), 'lock', null)).toMatchObject({ ok: false, code: 'creator_secret_required' });
    expect(applyOwnerAction(store, pro(OTHER, creator), 'lock', null)).toMatchObject({ ok: true, claimed: true });
    expect(store.read().ownerUserId).toBe(OTHER);
  });
});

describe('edit-token rotation', () => {
  it('each invite replaces the previous one and bumps the generation', async () => {
    const { store } = open();
    applyOwnerAction(store, pro(OWNER), 'lock', null);
    const t1 = randomToken();
    const t2 = randomToken();
    applyOwnerAction(store, pro(OWNER), 'invite', await sha256Hex(t1));
    const first = store.read();
    expect(first.editTokenGen).toBe(1);
    expect(digestsEqual(first.editTokenHash, await sha256Hex(t1))).toBe(true);

    applyOwnerAction(store, pro(OWNER), 'invite', await sha256Hex(t2));
    const second = store.read();
    expect(second.editTokenGen).toBe(2);
    expect(digestsEqual(second.editTokenHash, await sha256Hex(t1))).toBe(false);
    expect(digestsEqual(second.editTokenHash, await sha256Hex(t2))).toBe(true);
  });

  it('a socket that joined with the old token is downgraded; the new token and the owner still edit', async () => {
    const { store } = open();
    applyOwnerAction(store, pro(OWNER), 'lock', null);
    applyOwnerAction(store, pro(OWNER), 'invite', await sha256Hex('t1'));
    const oldHolder = anon({ tokenGen: store.read().editTokenGen });
    expect(decideSocketRole(lockStateOf(store.read()), oldHolder).role).toBe('edit');

    applyOwnerAction(store, pro(OWNER), 'invite', await sha256Hex('t2'));
    const state = lockStateOf(store.read());
    expect(decideSocketRole(state, oldHolder).role).toBe('view');
    expect(decideSocketRole(state, anon({ tokenGen: state.editTokenGen })).role).toBe('edit');
    expect(decideSocketRole(state, { userId: OWNER, verified: true, tokenGen: null, viewOnly: false }).role).toBe('edit');
  });

  it('an invite from a previous ownership never works again, even when generations would collide', async () => {
    const { store } = open();
    const creator = await sha256Hex('creator-secret');
    store.recordCreatorSecret(creator);
    applyOwnerAction(store, pro(OWNER, creator), 'lock', null);
    applyOwnerAction(store, pro(OWNER), 'invite', await sha256Hex('t1'));
    const oldHolder = anon({ tokenGen: 1 });
    applyOwnerAction(store, pro(OWNER), 'release', null);
    expect(applyOwnerAction(store, pro(OTHER, creator), 'lock', null)).toMatchObject({ ok: true, claimed: true });
    expect(decideSocketRole(lockStateOf(store.read()), oldHolder).role).toBe('view');
    applyOwnerAction(store, pro(OTHER), 'invite', await sha256Hex('t2'));
    expect(store.read().editTokenGen).toBe(3);
    expect(decideSocketRole(lockStateOf(store.read()), oldHolder).role).toBe('view');
  });

  it('invite without a minted token is a programming error, not a silent no-op', () => {
    const { store } = open();
    applyOwnerAction(store, pro(OWNER), 'lock', null);
    expect(() => applyOwnerAction(store, pro(OWNER), 'invite', null)).toThrow();
  });
});

describe('single-use tickets', () => {
  const NOW = 1_800_000_000_000;
  it('a ticket id can be spent once', () => {
    const { store } = open();
    expect(store.consumeTicket('ticket-a-0123456789', NOW + 60_000, NOW)).toBe(true);
    expect(store.consumeTicket('ticket-a-0123456789', NOW + 60_000, NOW + 1)).toBe(false);
    expect(store.consumeTicket('ticket-b-0123456789', NOW + 60_000, NOW + 1)).toBe(true);
  });

  it('replay protection survives a restart', () => {
    const { storage, store } = open();
    store.consumeTicket('ticket-a-0123456789', NOW + 60_000, NOW);
    const again = new RoomAccessStore(storage, new RoomPersistence(storage));
    expect(again.consumeTicket('ticket-a-0123456789', NOW + 60_000, NOW + 5)).toBe(false);
  });

  it('spent ids are forgotten once their ticket has expired (the Worker rejects those anyway)', () => {
    const { storage, store } = open();
    for (let i = 0; i < 50; i++) store.consumeTicket(`ticket-${i}-0123456789`, NOW + 60_000, NOW);
    expect(storage.count('used_tickets')).toBe(50);
    store.consumeTicket('ticket-late-0123456789', NOW + 120_000, NOW + 60_000);
    expect(storage.count('used_tickets')).toBe(1);
  });
});
