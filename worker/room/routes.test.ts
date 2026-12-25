import { describe, expect, it } from 'vitest';
import type { Env } from '../env';
import { resolveRoomAccess, type RoomEnv } from './access';
import { isOwnerAction, lockStateOf } from './accessPolicy';
import { applyOwnerAction, digestsEqual, RoomAccessStore, sha256Hex } from './accessStore';
import type { RoomIdentity } from './identity';
import { handleRoomRequest } from './router';
import { RoomPersistence } from './persistence';
import type { RoomAccessProbe, RoomOwnerOutcome, RoomVotingOutcome, TicketResponse } from './routes';
import { MemoryRoomStorage } from './testStorage';
import { randomToken, verifyTicket } from './ticket';
import { decideVotingAction, isVotingAction, VoteStore } from './votes';

const SECRET = 'routes-test-secret';
const ROOM = 'room-abcd';
const OWNER = '3f0c9a52-7d1e-4b7a-9d55-0c1f6f1f2a10';
const OTHER = '9b2d6c1e-0a4f-4e0b-8a3c-5d7e9f1a2b3c';

/**
 * Stands in for the Durable Object: the same store and rules, minus sockets. It records every
 * request so tests can assert exactly what the Worker told the room.
 */
class FakeRoom {
  readonly storage = new MemoryRoomStorage();
  readonly store = new RoomAccessStore(this.storage, new RoomPersistence(this.storage));
  readonly votes = new VoteStore(this.storage, new RoomPersistence(this.storage));
  readonly calls: { path: string; body: Record<string, unknown>; headers: Headers }[] = [];
  initialized = true;
  /** Verified user ids with a socket open (what the real room reads off its sockets). */
  readonly present = new Set<string>();

  constructor() {
    // OWNER has already edited this (creator-secret-less) room while signed in, so may claim it.
    this.store.recordVerifiedEditor(OWNER);
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const body = (await request.json()) as Record<string, unknown>;
    this.calls.push({ path, body, headers: request.headers });
    if (path === '/access') {
      const state = this.store.read();
      const tokenHash = typeof body.editToken === 'string' ? await sha256Hex(body.editToken) : null;
      const probe: RoomAccessProbe = {
        initialized: this.initialized,
        state: lockStateOf(state),
        tokenGen: digestsEqual(state.editTokenHash, tokenHash) ? state.editTokenGen : null,
      };
      return Response.json(probe);
    }
    if (path === '/owner' && isOwnerAction(body.action)) {
      const token = body.action === 'invite' ? randomToken() : null;
      const result = applyOwnerAction(
        this.store,
        {
          userId: String(body.userId),
          isPro: body.isPro === true,
          creatorSecretHash: typeof body.creatorSecret === 'string' ? await sha256Hex(body.creatorSecret) : null,
        },
        body.action,
        token ? await sha256Hex(token) : null
      );
      if (!result.ok) return Response.json({ error: result.code, code: result.code }, { status: result.status });
      const outcome: RoomOwnerOutcome = { state: lockStateOf(result.state), claimed: result.claimed, token };
      return Response.json(outcome);
    }
    if (path === '/voting' && isVotingAction(body.action)) {
      if (!this.initialized) return Response.json({ error: 'nope', code: 'room_not_found' }, { status: 404 });
      const userId = String(body.userId);
      const decision = decideVotingAction(
        { ownerUserId: this.store.read().ownerUserId, enabledBy: this.votes.enabledBy() },
        { userId, isPro: body.isPro === true, inRoom: this.present.has(userId) },
        body.action
      );
      if (!decision.ok) return Response.json({ error: decision.code, code: decision.code }, { status: decision.status });
      let cleared = 0;
      if (body.action === 'clear') cleared = this.votes.clear();
      else this.votes.setEnabled(body.action === 'enable', userId);
      const outcome: RoomVotingOutcome = { enabled: this.votes.isEnabled(), cleared };
      return Response.json(outcome);
    }
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
}

/** Fake identity: `Authorization: Bearer <name>` resolves through this table, like a JWT would. */
const USERS: Record<string, { userId: string; pro: boolean }> = {
  'owner-pro': { userId: OWNER, pro: true },
  'owner-free': { userId: OWNER, pro: false },
  'other-pro': { userId: OTHER, pro: true },
  'other-free': { userId: OTHER, pro: false },
};
const identity: RoomIdentity = {
  getUser: async (request) => {
    const name = (request.headers.get('authorization') ?? '').replace(/^Bearer /, '');
    const user = USERS[name];
    return user ? { userId: user.userId } : null;
  },
  isPro: async (userId) => {
    throw new Error(`isPro must be stubbed per call (${userId})`);
  },
};
function identityAs(name?: string): RoomIdentity {
  return { ...identity, isPro: async () => (name ? (USERS[name]?.pro ?? false) : false) };
}

let ipCounter = 0;
function harness(envExtra: Partial<RoomEnv> = { ROOM_TICKET_SECRET: SECRET }) {
  const room = new FakeRoom();
  const env = {
    ...envExtra,
    ROUTE_ROOMS: { idFromName: (name: string) => name, get: () => room },
  } as unknown as Env;
  const ip = `10.0.0.${++ipCounter}`;
  const call = async (
    method: string,
    path: string,
    opts: { as?: string; body?: unknown; origin?: string | null; rawBody?: string } = {}
  ) => {
    const headers: Record<string, string> = { 'x-forwarded-for': ip };
    if (opts.origin !== null) headers.origin = opts.origin ?? 'https://wayline.run';
    if (opts.as) headers.authorization = `Bearer ${opts.as}`;
    const hasBody = opts.body !== undefined || opts.rawBody !== undefined;
    if (hasBody) headers['content-type'] = 'application/json';
    const res = await handleRoomRequest(
      new Request(`https://wayline.run/api/rooms/${ROOM}/${path}`, {
        method,
        headers,
        body: hasBody ? (opts.rawBody ?? JSON.stringify(opts.body)) : undefined,
      }),
      env,
      {} as ExecutionContext,
      identityAs(opts.as)
    );
    return { status: res.status, headers: res.headers, body: (await res.json()) as Record<string, unknown> };
  };
  const ticket = async (opts: { as?: string; body?: Record<string, unknown> } = {}) => {
    const res = await call('POST', 'ticket', { as: opts.as, body: opts.body ?? { uid: 'usr_anon01' } });
    return res.body as unknown as TicketResponse;
  };
  return { room, env: env as RoomEnv, call, ticket };
}

async function claimsOf(ticket: string | null) {
  const result = await verifyTicket(ticket ?? '', SECRET, ROOM);
  if (!result.ok) throw new Error(result.reason);
  return result.claims;
}

describe('POST /api/rooms/:id/ticket', () => {
  it('unlocked room: an anonymous caller gets an edit ticket with no sign-in and no extra input', async () => {
    const { ticket } = harness();
    const res = await ticket();
    expect(res).toMatchObject({ role: 'edit', isOwner: false, locked: false, hasOwner: false, signedIn: false, userId: 'usr_anon01', expiresInMs: 60_000 });
    expect(await claimsOf(res.ticket)).toMatchObject({ roomId: ROOM, userId: 'usr_anon01', verified: false, role: 'edit', isOwner: false, tokenGen: null, viewOnly: false });
  });

  it('an anonymous caller without a usable uid gets a random one', async () => {
    const { ticket } = harness();
    expect((await ticket({ body: {} })).userId).toMatch(/^anon_[0-9a-f]{12}$/);
    expect((await ticket({ body: { uid: '<script>' } })).userId).toMatch(/^anon_[0-9a-f]{12}$/);
  });

  it('a signed-in caller gets their verified id, whatever uid the body claims', async () => {
    const { ticket } = harness();
    const res = await ticket({ as: 'other-free', body: { uid: OWNER } });
    expect(res).toMatchObject({ userId: OTHER, signedIn: true });
    expect(await claimsOf(res.ticket)).toMatchObject({ userId: OTHER, verified: true });
  });

  it('an anonymous caller declaring the owner id is neither verified nor the owner', async () => {
    const { room, ticket } = harness();
    applyOwnerAction(room.store, { userId: OWNER, isPro: true, creatorSecretHash: null }, 'lock', null);
    const res = await ticket({ body: { uid: OWNER } });
    expect(res).toMatchObject({ role: 'view', isOwner: false, locked: true, userId: OWNER, signedIn: false });
    expect(await claimsOf(res.ticket)).toMatchObject({ verified: false, isOwner: false, role: 'view' });
  });

  it('an invalid bearer token is simply anonymous', async () => {
    const { ticket } = harness();
    expect(await ticket({ as: 'forged-jwt' })).toMatchObject({ signedIn: false, userId: 'usr_anon01' });
  });

  it('locked room: owner edits, strangers (Pro or free, signed in or not) view', async () => {
    const { room, ticket } = harness();
    applyOwnerAction(room.store, { userId: OWNER, isPro: true, creatorSecretHash: null }, 'lock', null);
    expect(await ticket({ as: 'owner-pro' })).toMatchObject({ role: 'edit', isOwner: true, locked: true });
    expect(await ticket({ as: 'owner-free' })).toMatchObject({ role: 'edit', isOwner: true });
    expect(await ticket({ as: 'other-pro' })).toMatchObject({ role: 'view', isOwner: false });
    expect(await ticket({ as: 'other-free' })).toMatchObject({ role: 'view', isOwner: false });
    expect(await ticket()).toMatchObject({ role: 'view', isOwner: false, hasInvite: false, inviteGen: null });
  });

  it('locked room: the current edit token grants edit; a wrong or rotated one is rejected and reported', async () => {
    const h = harness();
    await h.call('POST', 'lock', { as: 'owner-pro' });
    const first = await h.call('POST', 'invite', { as: 'owner-pro' });
    const token1 = String(first.body.editToken);
    expect(first.body.inviteUrl).toBe(`https://wayline.run/r/${ROOM}#edit=${token1}`);
    expect(token1).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const holder = await h.ticket({ body: { uid: 'usr_anon01', editToken: token1 } });
    expect(holder).toMatchObject({ role: 'edit', isOwner: false, editTokenRejected: false });
    expect(await claimsOf(holder.ticket)).toMatchObject({ tokenGen: 1, role: 'edit' });

    expect(await h.ticket({ body: { uid: 'usr_anon01', editToken: randomToken() } })).toMatchObject({ role: 'view', editTokenRejected: true });

    const second = await h.call('POST', 'invite', { as: 'owner-pro' });
    expect(second.body.editToken).not.toBe(token1);
    expect(await h.ticket({ body: { uid: 'usr_anon01', editToken: token1 } })).toMatchObject({ role: 'view', editTokenRejected: true });
    const renewed = await h.ticket({ body: { uid: 'usr_anon01', editToken: String(second.body.editToken) } });
    expect(await claimsOf(renewed.ticket)).toMatchObject({ tokenGen: 2, role: 'edit' });
  });

  it('mode=view yields a view ticket even for an editor', async () => {
    const { ticket } = harness();
    const res = await ticket({ body: { uid: 'usr_anon01', mode: 'view' } });
    expect(res.role).toBe('view');
    expect(await claimsOf(res.ticket)).toMatchObject({ viewOnly: true, role: 'view' });
  });

  it('a creator secret is bound into the ticket only while the room does not exist', async () => {
    const h = harness();
    const creatorSecret = randomToken();
    h.room.initialized = false;
    const fresh = await h.ticket({ body: { uid: 'usr_anon01', creatorSecret } });
    expect(fresh.roomIsNew).toBe(true);
    expect((await claimsOf(fresh.ticket)).creatorHash).toBe(await sha256Hex(creatorSecret));
    expect(fresh.ticket).not.toContain(creatorSecret);

    h.room.initialized = true;
    const later = await h.ticket({ body: { uid: 'usr_anon01', creatorSecret } });
    expect(later.roomIsNew).toBe(false);
    expect((await claimsOf(later.ticket)).creatorHash).toBe(null);
  });

  it('the issued ticket is accepted on the upgrade for this room and no other', async () => {
    const h = harness();
    const { ticket } = await h.ticket({ as: 'owner-pro' });
    const upgrade = (roomId: string) =>
      resolveRoomAccess(new Request(`https://wayline.run/api/rooms/${roomId}/ws?ticket=${ticket}`), h.env, roomId);
    expect(await upgrade(ROOM)).toMatchObject({ ok: true, access: { userId: OWNER, verified: true } });
    expect(await upgrade('room-other')).toMatchObject({ ok: false, code: 'ticket_wrong_room' });
  });

  it('tells the room nothing but the edit token to check; never headers, identity or the creator secret', async () => {
    const h = harness();
    const creatorSecret = randomToken();
    await h.ticket({ as: 'owner-pro', body: { uid: 'usr_anon01', editToken: randomToken(), creatorSecret } });
    const sent = h.room.calls[0]!;
    expect(sent.path).toBe('/access');
    expect(Object.keys(sent.body)).toEqual(['editToken']);
    expect(JSON.stringify(sent.body)).not.toContain(creatorSecret);
    expect(sent.headers.get('authorization')).toBe(null);
  });

  it('guards: POST only, allowed origins only, small well-formed bodies only, never cached', async () => {
    const h = harness();
    expect((await h.call('GET', 'ticket')).status).toBe(405);
    expect((await h.call('POST', 'ticket', { origin: 'https://evil.example', body: {} })).status).toBe(403);
    expect((await h.call('POST', 'ticket', { rawBody: '{not json' })).status).toBe(400);
    expect((await h.call('POST', 'ticket', { rawBody: '[1,2]' })).status).toBe(400);
    expect((await h.call('POST', 'ticket', { rawBody: JSON.stringify({ pad: 'x'.repeat(5000) }) })).status).toBe(400);
    const ok = await h.call('POST', 'ticket', { body: {} });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
  });

  it('is rate limited per IP', async () => {
    const h = harness();
    const statuses: number[] = [];
    for (let i = 0; i < 125; i++) statuses.push((await h.call('POST', 'ticket', { body: {} })).status);
    expect(statuses.slice(0, 120).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(120).every((s) => s === 429)).toBe(true);
  });

  describe('without ROOM_TICKET_SECRET (local dev fallback)', () => {
    it('returns no ticket, treats everyone as anonymous, and still reports the role', async () => {
      const h = harness({});
      expect(await h.ticket()).toMatchObject({ ticket: null, role: 'edit', locked: false, signedIn: false });
      expect(await h.ticket({ as: 'owner-pro' })).toMatchObject({ ticket: null, signedIn: false, userId: 'usr_anon01' });
    });

    it('a locked room is view-only for everyone, because nobody can be verified', async () => {
      const h = harness({});
      applyOwnerAction(h.room.store, { userId: OWNER, isPro: true, creatorSecretHash: null }, 'lock', null);
      expect(await h.ticket({ as: 'owner-pro' })).toMatchObject({ ticket: null, role: 'view', isOwner: false });
    });

    it('owner endpoints refuse to lock', async () => {
      const h = harness({});
      const res = await h.call('POST', 'lock', { as: 'owner-pro' });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('locking_unavailable');
      expect(h.room.store.read().locked).toBe(false);
    });
  });
});

describe('owner endpoints', () => {
  const ACTIONS = ['lock', 'unlock', 'invite', 'claim', 'release'] as const;

  it('every owner endpoint requires a verified user: nothing reaches the room otherwise', async () => {
    const h = harness();
    for (const action of ACTIONS) {
      expect((await h.call('POST', action)).status, action).toBe(401);
      expect((await h.call('POST', action, { as: 'forged-jwt' })).status, action).toBe(401);
      // Identity in the body is not identity.
      expect((await h.call('POST', action, { body: { userId: OWNER, isPro: true } })).status, action).toBe(401);
    }
    expect((await h.call('GET', 'access')).status).toBe(401);
    expect(h.room.calls).toEqual([]);
  });

  it('forwards only the verified id and the looked-up plan, ignoring what the body claims', async () => {
    const h = harness();
    await h.call('POST', 'lock', { as: 'other-free', body: { userId: OWNER, isPro: true, action: 'release' } });
    expect(h.room.calls[0]?.body).toEqual({ action: 'lock', userId: OTHER, isPro: false, creatorSecret: null });
  });

  it('a free user cannot lock or claim', async () => {
    const h = harness();
    for (const action of ['lock', 'claim'] as const) {
      const res = await h.call('POST', action, { as: 'other-free' });
      expect(res.status).toBe(402);
      expect(res.body.code).toBe('pro_required');
    }
    expect(h.room.store.read()).toMatchObject({ ownerUserId: null, locked: false });
  });

  it('a Pro user locks an unowned room and becomes its owner; another Pro user then cannot touch it', async () => {
    const h = harness();
    const locked = await h.call('POST', 'lock', { as: 'owner-pro' });
    expect(locked.status).toBe(200);
    expect(locked.body).toMatchObject({ locked: true, isOwner: true, hasOwner: true, claimed: true });

    for (const action of ACTIONS) {
      const res = await h.call('POST', action, { as: 'other-pro' });
      expect(res.status, action).toBe(403);
      expect(res.body.code, action).toBe('not_owner');
    }
    expect(h.room.store.read()).toMatchObject({ ownerUserId: OWNER, locked: true, editTokenHash: null });
  });

  it('claim needs the creator secret the room was created with', async () => {
    const h = harness();
    const creatorSecret = randomToken();
    h.room.store.recordCreatorSecret(await sha256Hex(creatorSecret));
    expect((await h.call('POST', 'claim', { as: 'other-pro' })).body.code).toBe('creator_secret_required');
    expect((await h.call('POST', 'lock', { as: 'other-pro', body: { creatorSecret: randomToken() } })).body.code).toBe('creator_secret_required');
    expect((await h.call('POST', 'claim', { as: 'owner-free', body: { creatorSecret } })).status).toBe(402);
    const claimed = await h.call('POST', 'claim', { as: 'owner-pro', body: { creatorSecret } });
    expect(claimed.body).toMatchObject({ isOwner: true, claimed: true, locked: false });
  });

  it('a lapsed owner can unlock but not lock again or mint an invite', async () => {
    const h = harness();
    await h.call('POST', 'lock', { as: 'owner-pro' });
    expect((await h.call('POST', 'invite', { as: 'owner-free' })).status).toBe(402);
    expect(h.room.store.read().locked).toBe(true);
    expect((await h.call('POST', 'unlock', { as: 'owner-free' })).body).toMatchObject({ locked: false, isOwner: true });
    expect((await h.call('POST', 'lock', { as: 'owner-free' })).status).toBe(402);
  });

  it('invite returns a fragment link and stores only a digest', async () => {
    const h = harness();
    await h.call('POST', 'lock', { as: 'owner-pro' });
    const res = await h.call('POST', 'invite', { as: 'owner-pro' });
    const url = new URL(String(res.body.inviteUrl));
    expect(url.search).toBe('');
    expect(url.hash).toBe(`#edit=${res.body.editToken}`);
    expect(res.body).toMatchObject({ hasInvite: true, inviteGen: 1 });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(JSON.stringify(h.room.storage.db.prepare('SELECT * FROM room_meta').all())).not.toContain(String(res.body.editToken));
  });

  it('GET access gives the caller their own view', async () => {
    const h = harness();
    await h.call('POST', 'lock', { as: 'owner-pro' });
    await h.call('POST', 'invite', { as: 'owner-pro' });
    expect((await h.call('GET', 'access', { as: 'owner-pro' })).body).toEqual({ locked: true, hasOwner: true, isOwner: true, hasInvite: true, inviteGen: 1, isPro: true, lockingAvailable: true });
    expect((await h.call('GET', 'access', { as: 'other-pro' })).body).toEqual({ locked: true, hasOwner: true, isOwner: false, hasInvite: false, inviteGen: null, isPro: true, lockingAvailable: true });
  });

  it('guards: method, origin, body shape, room id, unknown routes', async () => {
    const h = harness();
    expect((await h.call('GET', 'lock', { as: 'owner-pro' })).status).toBe(405);
    expect((await h.call('POST', 'access', { as: 'owner-pro' })).status).toBe(405);
    expect((await h.call('POST', 'lock', { as: 'owner-pro', origin: 'https://evil.example' })).status).toBe(403);
    expect((await h.call('POST', 'lock', { as: 'owner-pro', rawBody: 'nope' })).status).toBe(400);
    expect((await h.call('POST', 'destroy', { as: 'owner-pro' })).status).toBe(404);
    const badRoom = await handleRoomRequest(
      new Request('https://wayline.run/api/rooms/a!b/lock', { method: 'POST', headers: { origin: 'https://wayline.run' } }),
      h.env,
      {} as ExecutionContext,
      identityAs('owner-pro')
    );
    expect(badRoom.status).toBe(400);
    expect(h.room.store.read().locked).toBe(false);
  });
});

describe('POST /api/rooms/:id/voting', () => {
  it('needs a signed-in caller, and tells the room only the verified id and plan', async () => {
    const h = harness();
    const anon = await h.call('POST', 'voting', { body: { enabled: true } });
    expect(anon.status).toBe(401);
    expect(anon.headers.get('www-authenticate')).toBe('Bearer');
    expect(h.room.calls).toHaveLength(0);

    h.room.present.add(OTHER);
    // Identity in the body is ignored: the caller is whoever the JWT says.
    const res = await h.call('POST', 'voting', { as: 'other-pro', body: { enabled: true, userId: OWNER, isPro: false, action: 'clear' } });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: true, cleared: 0 });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(h.room.calls).toEqual([
      expect.objectContaining({ path: '/voting', body: { action: 'enable', userId: OTHER, isPro: true } }),
    ]);
    expect(h.room.calls[0]?.headers.get('authorization')).toBeNull();
  });

  it('unowned room: a Pro user in the room toggles; a free user cannot enable; nobody outside the room can', async () => {
    const h = harness();
    h.room.present.add(OTHER);
    const free = await h.call('POST', 'voting', { as: 'other-free', body: { enabled: true } });
    expect(free.status).toBe(402);
    expect(free.body.code).toBe('pro_required');
    expect(h.room.votes.isEnabled()).toBe(false);

    const outside = await h.call('POST', 'voting', { as: 'owner-pro', body: { enabled: true } });
    expect(outside.status).toBe(403);
    expect(outside.body.code).toBe('not_in_room');

    expect((await h.call('POST', 'voting', { as: 'other-pro', body: { enabled: true } })).body).toEqual({ enabled: true, cleared: 0 });
    expect(h.room.votes.enabledBy()).toBe(OTHER);
  });

  it('a lapsed organizer can turn voting off and clear, but not back on', async () => {
    const h = harness();
    h.room.present.add(OTHER);
    await h.call('POST', 'voting', { as: 'other-pro', body: { enabled: true } });
    h.room.votes.cast('a:usr_1', 'main', true);

    const off = await h.call('POST', 'voting', { as: 'other-free', body: { enabled: false } });
    expect(off.status).toBe(200);
    expect(off.body).toEqual({ enabled: false, cleared: 0 });
    // Turning it off kept the vote.
    expect(h.room.storage.count('votes')).toBe(1);
    expect((await h.call('POST', 'voting', { as: 'other-free', body: { clear: true } })).body).toEqual({ enabled: false, cleared: 1 });
    const on = await h.call('POST', 'voting', { as: 'other-free', body: { enabled: true } });
    expect(on.status).toBe(402);
    expect(h.room.votes.isEnabled()).toBe(false);
  });

  it('owned room: only the owner; a lapsed owner can turn it off but not on', async () => {
    const h = harness();
    await h.call('POST', 'lock', { as: 'owner-pro' });
    h.room.present.add(OTHER);
    for (const body of [{ enabled: true }, { enabled: false }, { clear: true }]) {
      const res = await h.call('POST', 'voting', { as: 'other-pro', body });
      expect(res.status, JSON.stringify(body)).toBe(403);
      expect(res.body.code).toBe('not_owner');
    }
    expect((await h.call('POST', 'voting', { as: 'owner-free', body: { enabled: true } })).status).toBe(402);
    // The owner need not be connected.
    expect((await h.call('POST', 'voting', { as: 'owner-pro', body: { enabled: true } })).body).toEqual({ enabled: true, cleared: 0 });
    expect((await h.call('POST', 'voting', { as: 'owner-free', body: { enabled: false } })).body).toEqual({ enabled: false, cleared: 0 });
  });

  it('is refused without ROOM_TICKET_SECRET, before the room is asked', async () => {
    const h = harness({});
    const res = await h.call('POST', 'voting', { as: 'owner-pro', body: { enabled: true } });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('voting_unavailable');
    expect(h.room.calls).toHaveLength(0);
  });

  it('guards: method, origin, body shape, unopened room', async () => {
    const h = harness();
    h.room.present.add(OWNER);
    expect((await h.call('GET', 'voting', { as: 'owner-pro' })).status).toBe(405);
    expect((await h.call('POST', 'voting', { as: 'owner-pro', origin: 'https://evil.example', body: { enabled: true } })).status).toBe(403);
    for (const body of [{}, { enabled: 'yes' }, { enabled: 1 }, { clear: false }, { enabled: true, clear: true }, { clear: 'true' }]) {
      expect((await h.call('POST', 'voting', { as: 'owner-pro', body })).status, JSON.stringify(body)).toBe(400);
    }
    expect((await h.call('POST', 'voting', { as: 'owner-pro', rawBody: 'nope' })).status).toBe(400);
    expect(h.room.calls).toHaveLength(0);
    h.room.initialized = false;
    const unopened = await h.call('POST', 'voting', { as: 'owner-pro', body: { enabled: true } });
    expect(unopened.status).toBe(404);
    expect(unopened.body.code).toBe('room_not_found');
  });
});
