import { describe, expect, it } from 'vitest';
import type { Env } from '../env';
import { lockStateOf } from './accessPolicy';
import { RoomAccessStore } from './accessStore';
import type { RoomIdentity } from './identity';
import { RoomPersistence } from './persistence';
import { handleRoomRequest } from './router';
import type { RoomAccessProbe, TicketResponse } from './routes';
import { MemoryRoomStorage } from './testStorage';
import { fromBase64Url, verifyTicket } from './ticket';
import { generateViewId, isViewIdShape, resolveRoomRef, viewIndexStub } from './viewLinks';

const SECRET = 'view-links-test-secret';
const ROOM = 'dgzk-3cnk-fep3';
const OWNER = '3f0c9a52-7d1e-4b7a-9d55-0c1f6f1f2a10';

type Ns = { idFromName: (name: string) => string; get: (id: string) => { fetch: (r: Request) => Promise<Response> } };

/** The index object `view:<id>`: the same contract as RouteRoomDO.handleViewTarget. */
class FakeIndex {
  target: string | null = null;
  async fetch(request: Request): Promise<Response> {
    if (request.method === 'GET') {
      return this.target ? Response.json({ roomId: this.target }) : Response.json({}, { status: 404 });
    }
    const { roomId } = (await request.json()) as { roomId: string };
    if (this.target && this.target !== roomId) return Response.json({}, { status: 409 });
    this.target = roomId;
    return Response.json({ roomId });
  }
}

/** A room: the access probe, the view link mint (RouteRoomDO.handleViewLink) and a socket stand-in. */
class FakeRoom {
  readonly storage = new MemoryRoomStorage();
  readonly store = new RoomAccessStore(this.storage, new RoomPersistence(this.storage));
  viewId: string | null = null;
  readonly sockets: URL[] = [];
  constructor(
    private readonly name: string,
    private readonly env: { ROUTE_ROOMS: Ns }
  ) {}
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/access') {
      const probe: RoomAccessProbe = { initialized: true, state: lockStateOf(this.store.read()), tokenGen: null };
      return Response.json(probe);
    }
    if (url.pathname === '/viewlink') {
      expect(url.searchParams.get('room')).toBe(this.name);
      if (!this.viewId) {
        const id = generateViewId();
        await viewIndexStub(this.env as unknown as Env, id).fetch(
          new Request('https://room.internal/view-target', { method: 'POST', body: JSON.stringify({ roomId: this.name }) })
        );
        this.viewId = id;
      }
      return Response.json({ viewId: this.viewId });
    }
    if (url.pathname === '/ws') {
      this.sockets.push(url);
      return Response.json({ ok: true });
    }
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
}

const identity: RoomIdentity = {
  getUser: async (request) =>
    request.headers.get('authorization') === 'Bearer owner' ? { userId: OWNER } : null,
  isPro: async () => true,
};

let ip = 0;
function harness() {
  const objects = new Map<string, FakeRoom | FakeIndex>();
  const env = {
    ROOM_TICKET_SECRET: SECRET,
    ROUTE_ROOMS: {
      idFromName: (name: string) => name,
      get: (name: string) => {
        let object = objects.get(name);
        if (!object) {
          object = name.startsWith('view:') ? new FakeIndex() : new FakeRoom(name, env);
          objects.set(name, object);
        }
        return object;
      },
    },
  } as unknown as Env & { ROUTE_ROOMS: Ns };
  const room = (name: string) => env.ROUTE_ROOMS.get(name) as unknown as FakeRoom;
  const addr = `10.1.0.${++ip}`;
  const call = async (method: string, path: string, opts: { body?: unknown; as?: string; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { 'x-forwarded-for': addr, origin: 'https://wayline.run', ...opts.headers };
    if (opts.as) headers.authorization = `Bearer ${opts.as}`;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    const res = await handleRoomRequest(
      new Request(`https://wayline.run/api/rooms/${path}`, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      }),
      env,
      {} as ExecutionContext,
      identity
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { env, room, call };
}

describe('view ids', () => {
  it('look like room ids with a fourth group, and never like generated room ids', () => {
    for (let i = 0; i < 200; i++) {
      const id = generateViewId();
      expect(isViewIdShape(id)).toBe(true);
      expect(id).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
      expect(id).not.toMatch(/[ilo01]/);
    }
    expect(isViewIdShape(ROOM)).toBe(false);
    expect(isViewIdShape('abcd-efgh-jkmn-pqr1')).toBe(false);
  });

  it('treats a view-shaped id that was never minted as an ordinary room id', async () => {
    const { env } = harness();
    const ref = await resolveRoomRef(env, 'abcd-efgh-jkmn-pqrs');
    expect(ref).toEqual({ ref: 'abcd-efgh-jkmn-pqrs', roomId: 'abcd-efgh-jkmn-pqrs', viaViewLink: false });
  });
});

describe('POST /api/rooms/:id/viewlink', () => {
  it('mints one view id per room and answers it again, also when asked through it', async () => {
    const { call } = harness();
    const first = await call('POST', `${ROOM}/viewlink`, { body: {} });
    expect(first.status).toBe(200);
    const viewId = String(first.body.viewId);
    expect(isViewIdShape(viewId)).toBe(true);
    expect((await call('POST', `${ROOM}/viewlink`, { body: {} })).body.viewId).toBe(viewId);
    expect((await call('POST', `${viewId}/viewlink`, { body: {} })).body.viewId).toBe(viewId);
  });

  it('refuses other methods', async () => {
    const { call } = harness();
    expect((await call('GET', `${ROOM}/viewlink`)).status).toBe(405);
  });
});

describe('opening a room through its view id', () => {
  async function minted() {
    const h = harness();
    const viewId = String((await h.call('POST', `${ROOM}/viewlink`, { body: {} })).body.viewId);
    return { ...h, viewId };
  }

  it('issues a view ticket bound to the view id, even for an unlocked room and its owner', async () => {
    const { call, viewId, room } = await minted();
    room(ROOM).store.update({ ownerUserId: OWNER });
    const res = await call('POST', `${viewId}/ticket`, { as: 'owner', body: { uid: 'usr_anon01', creatorSecret: 'x'.repeat(43) } });
    expect(res.status).toBe(200);
    const ticket = res.body as unknown as TicketResponse;
    expect(ticket.role).toBe('view');
    expect(ticket.isOwner).toBe(false);
    expect(ticket.viewLink).toBe(true);
    expect(ticket.roomIsNew).toBe(false);

    const verified = await verifyTicket(String(ticket.ticket), SECRET, viewId);
    expect(verified.ok && verified.claims.viewOnly).toBe(true);
    expect(verified.ok && verified.claims.creatorHash).toBeNull();
    expect((await verifyTicket(String(ticket.ticket), SECRET, ROOM)).ok).toBe(false);
    // The ticket's readable payload never names the room.
    const payload = new TextDecoder().decode(fromBase64Url(String(ticket.ticket).split('.')[1] ?? '') ?? new Uint8Array());
    expect(payload).not.toContain(ROOM);
  });

  it('ignores a request for edit and connects the room view-only', async () => {
    const { call, viewId, room } = await minted();
    const ticket = (await call('POST', `${viewId}/ticket`, { body: { uid: 'usr_anon01' } })).body as unknown as TicketResponse;
    const ws = await call('GET', `${viewId}/ws?ticket=${encodeURIComponent(String(ticket.ticket))}`, {
      headers: { upgrade: 'websocket' },
    });
    expect(ws.status).toBe(200);
    const socket = room(ROOM).sockets[0];
    expect(socket?.searchParams.get('room')).toBe(ROOM);
    expect(socket?.searchParams.get('viewOnly')).toBe('1');
    expect(socket?.searchParams.get('creator')).toBeNull();
  });

  it('does not accept a room ticket on the view id, or a view ticket on the room id', async () => {
    const { call, viewId } = await minted();
    const roomTicket = (await call('POST', `${ROOM}/ticket`, { body: { uid: 'usr_anon01' } })).body as unknown as TicketResponse;
    const viewTicket = (await call('POST', `${viewId}/ticket`, { body: { uid: 'usr_anon01' } })).body as unknown as TicketResponse;
    const upgrade = { headers: { upgrade: 'websocket' } };
    expect((await call('GET', `${viewId}/ws?ticket=${encodeURIComponent(String(roomTicket.ticket))}`, upgrade)).status).toBe(401);
    expect((await call('GET', `${ROOM}/ws?ticket=${encodeURIComponent(String(viewTicket.ticket))}`, upgrade)).status).toBe(401);
  });

  it('manages nothing: access, voting and owner actions are refused', async () => {
    const { call, viewId } = await minted();
    for (const action of ['lock', 'unlock', 'invite', 'claim', 'release', 'voting']) {
      const res = await call('POST', `${viewId}/${action}`, { as: 'owner', body: {} });
      expect(res.status).toBe(403);
    }
    expect((await call('GET', `${viewId}/access`, { as: 'owner' })).status).toBe(403);
  });
});
