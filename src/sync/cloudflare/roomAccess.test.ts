import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  consumeInviteFromLocation,
  editInviteLink,
  loadRoomAccess,
  ownerAction,
  parseInviteFragment,
  requestRoomTicket,
  RoomAccessError,
  roomSocketUrl,
  updateRoomAccess,
  viewLinkFor,
  wantsViewMode,
  type RoomAccessDeps,
  type RoomTicket,
} from './roomAccess';

const ROOM = 'room-abcd';
const TOKEN = 'A'.repeat(43);

function stubWindow(href = `https://wayline.run/r/${ROOM}`) {
  const store = new Map<string, string>();
  const url = new URL(href);
  const replaced: string[] = [];
  const win = {
    location: url,
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    },
    history: {
      state: { kept: true },
      replaceState: (_state: unknown, _title: string, next: string) => {
        replaced.push(next);
        const parsed = new URL(next, url.origin);
        url.pathname = parsed.pathname;
        url.search = parsed.search;
        url.hash = parsed.hash;
      },
    },
  };
  vi.stubGlobal('window', win);
  return { store, url, replaced };
}

interface Call {
  path: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

function fakeServer(respond: (call: Call) => { status?: number; body: unknown }, token: string | null = null) {
  const calls: Call[] = [];
  const deps: RoomAccessDeps = {
    getAccessToken: async () => token,
    fetch: async (input, init) => {
      const call: Call = {
        path: input,
        method: init?.method ?? 'GET',
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null,
      };
      calls.push(call);
      const { status = 200, body } = respond(call);
      return new Response(JSON.stringify(body), { status });
    },
  };
  return { deps, calls };
}

const ticket = (extra: Partial<RoomTicket> = {}): RoomTicket => ({
  ticket: 'v1.payload.mac',
  userId: 'usr_me',
  role: 'edit',
  isOwner: false,
  locked: false,
  hasOwner: false,
  signedIn: false,
  roomIsNew: false,
  editTokenRejected: false,
  ...extra,
});

beforeEach(() => {
  stubWindow();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('invite links', () => {
  it('parses only a well-formed token from the fragment', () => {
    expect(parseInviteFragment(`#edit=${TOKEN}`)).toBe(TOKEN);
    expect(parseInviteFragment(`#x=1&edit=${TOKEN}`)).toBe(TOKEN);
    expect(parseInviteFragment('#edit=short')).toBe(null);
    expect(parseInviteFragment('#edit=<script>alert(1)</script>')).toBe(null);
    expect(parseInviteFragment('')).toBe(null);
  });

  it('moves the token from the address bar into localStorage and strips the fragment', () => {
    const { url, replaced } = stubWindow(`https://wayline.run/r/${ROOM}?mode=view#edit=${TOKEN}`);
    expect(consumeInviteFromLocation(ROOM)).toBe(true);
    expect(loadRoomAccess(ROOM).editToken).toBe(TOKEN);
    expect(replaced).toEqual([`/r/${ROOM}?mode=view`]);
    expect(url.href).not.toContain(TOKEN);
    expect(url.hash).toBe('');
  });

  it('strips a malformed invite too, storing nothing, and keeps unrelated fragments', () => {
    const { url } = stubWindow(`https://wayline.run/r/${ROOM}#edit=bad&section=2`);
    expect(consumeInviteFromLocation(ROOM)).toBe(false);
    expect(loadRoomAccess(ROOM).editToken).toBeUndefined();
    expect(url.hash).toBe('#section=2');
  });

  it('leaves a URL without an invite untouched', () => {
    const { replaced } = stubWindow(`https://wayline.run/r/${ROOM}#map`);
    expect(consumeInviteFromLocation(ROOM)).toBe(false);
    expect(replaced).toEqual([]);
  });

  it('keeps tokens per room', () => {
    updateRoomAccess('room-one', { editToken: 'B'.repeat(43) });
    updateRoomAccess('room-two', { editToken: 'C'.repeat(43) });
    expect(loadRoomAccess('room-one').editToken).toBe('B'.repeat(43));
    expect(loadRoomAccess('room-two').editToken).toBe('C'.repeat(43));
    expect(loadRoomAccess('room-three').editToken).toBeUndefined();
  });

  it('view links are the room\'s view id as a plain path, fetched once per room', async () => {
    const VIEW_ID = 'abcd-efgh-jkmn-pqrs';
    const { deps, calls } = fakeServer(() => ({ body: { viewId: VIEW_ID } }));
    expect(await viewLinkFor('room-view1', deps)).toBe(`https://wayline.run/r/${VIEW_ID}`);
    expect(await viewLinkFor('room-view1', deps)).toBe(`https://wayline.run/r/${VIEW_ID}`);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ path: '/api/rooms/room-view1/viewlink', method: 'POST' });
    expect(calls[0]?.headers.Authorization).toBeUndefined();
  });

  it('answers null for a view link the server could not give, and asks again next time', async () => {
    let fail = true;
    const { deps, calls } = fakeServer(() => (fail ? { status: 503, body: { error: 'nope' } } : { body: { viewId: 'abcd-efgh-jkmn-pqrs' } }));
    expect(await viewLinkFor('room-view2', deps)).toBeNull();
    fail = false;
    expect(await viewLinkFor('room-view2', deps)).toBe('https://wayline.run/r/abcd-efgh-jkmn-pqrs');
    expect(calls).toHaveLength(2);
  });

  it('still honours the old ?mode=view hint', () => {
    expect(wantsViewMode('?mode=view')).toBe(true);
    expect(wantsViewMode('?mode=edit')).toBe(false);
    expect(wantsViewMode('')).toBe(false);
  });
});

describe('requestRoomTicket', () => {
  it('sends secrets in the body and the JWT in a header, never in the URL', async () => {
    updateRoomAccess(ROOM, { editToken: TOKEN, creatorSecret: 'S'.repeat(43) });
    const { deps, calls } = fakeServer(() => ({ body: ticket() }), 'jwt-abc');
    await requestRoomTicket(ROOM, 'usr_me', { viewMode: true }, deps);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      path: `/api/rooms/${ROOM}/ticket`,
      method: 'POST',
      body: { uid: 'usr_me', editToken: TOKEN, creatorSecret: 'S'.repeat(43), mode: 'view' },
    });
    expect(calls[0]!.headers.Authorization).toBe('Bearer jwt-abc');
    expect(calls[0]!.path).not.toContain(TOKEN);
    expect(calls[0]!.path).not.toContain('jwt');
  });

  it('anonymous: no Authorization header, no edit token, no mode', async () => {
    const { deps, calls } = fakeServer(() => ({ body: ticket() }));
    await requestRoomTicket(ROOM, 'usr_me', {}, deps);
    expect(calls[0]!.headers.Authorization).toBeUndefined();
    expect(Object.keys(calls[0]!.body!).sort()).toEqual(['creatorSecret', 'uid']);
  });

  it('keeps the offered creator secret only when the room turned out to be new', async () => {
    const existing = fakeServer(() => ({ body: ticket({ roomIsNew: false }) }));
    await requestRoomTicket(ROOM, 'usr_me', {}, existing.deps);
    expect(loadRoomAccess(ROOM).creatorSecret).toBeUndefined();

    const fresh = fakeServer(() => ({ body: ticket({ roomIsNew: true }) }));
    await requestRoomTicket('room-new', 'usr_me', {}, fresh.deps);
    const offered = fresh.calls[0]!.body!.creatorSecret as string;
    expect(offered).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(loadRoomAccess('room-new').creatorSecret).toBe(offered);

    // Later tickets re-send the same secret rather than minting another.
    await requestRoomTicket('room-new', 'usr_me', {}, fresh.deps);
    expect(fresh.calls[1]!.body!.creatorSecret).toBe(offered);
  });

  it('does not keep a creator secret when the server issues no tickets (it could not record one)', async () => {
    const { deps } = fakeServer(() => ({ body: ticket({ roomIsNew: true, ticket: null }) }));
    await requestRoomTicket(ROOM, 'usr_me', {}, deps);
    expect(loadRoomAccess(ROOM).creatorSecret).toBeUndefined();
  });

  it('forgets an edit token the server rejected', async () => {
    updateRoomAccess(ROOM, { editToken: TOKEN });
    const { deps } = fakeServer(() => ({ body: ticket({ role: 'view', editTokenRejected: true }) }));
    await requestRoomTicket(ROOM, 'usr_me', {}, deps);
    expect(loadRoomAccess(ROOM).editToken).toBeUndefined();
  });

  it('surfaces failures as RoomAccessError so the socket layer retries', async () => {
    const limited = fakeServer(() => ({ status: 429, body: { error: 'slow down' } }));
    await expect(requestRoomTicket(ROOM, 'usr_me', {}, limited.deps)).rejects.toMatchObject({ code: 'rate_limited' });
    const offline: RoomAccessDeps = { getAccessToken: async () => null, fetch: async () => Promise.reject(new TypeError('failed')) };
    await expect(requestRoomTicket(ROOM, 'usr_me', {}, offline)).rejects.toBeInstanceOf(RoomAccessError);
  });

  it('builds a socket URL holding only the ticket (or only the uid without tickets)', () => {
    expect(roomSocketUrl(ROOM, { ticket: 'v1.a.b', userId: 'usr_me' })).toBe(`wss://wayline.run/api/rooms/${ROOM}/ws?ticket=v1.a.b`);
    expect(roomSocketUrl(ROOM, { ticket: null, userId: 'usr_me' })).toBe(`wss://wayline.run/api/rooms/${ROOM}/ws?uid=usr_me`);
  });
});

describe('owner actions', () => {
  const view = { locked: true, hasOwner: true, isOwner: true, hasInvite: false, inviteGen: null, claimed: true };

  it('refuses locally when signed out, without calling the server', async () => {
    const { deps, calls } = fakeServer(() => ({ body: view }));
    await expect(ownerAction(ROOM, 'lock', deps)).rejects.toMatchObject({ code: 'sign_in_required' });
    await expect(editInviteLink(ROOM, {}, deps)).rejects.toMatchObject({ code: 'sign_in_required' });
    expect(calls).toEqual([]);
  });

  it('lock sends the JWT and this browser\'s creator secret', async () => {
    updateRoomAccess(ROOM, { creatorSecret: 'S'.repeat(43) });
    const { deps, calls } = fakeServer(() => ({ body: view }), 'jwt-abc');
    expect(await ownerAction(ROOM, 'lock', deps)).toMatchObject({ locked: true, isOwner: true });
    expect(calls[0]).toMatchObject({ path: `/api/rooms/${ROOM}/lock`, method: 'POST', body: { creatorSecret: 'S'.repeat(43) } });
    expect(calls[0]!.headers.Authorization).toBe('Bearer jwt-abc');
  });

  it('maps server refusals to codes the UI can act on', async () => {
    const cases: [number, string | undefined, string][] = [
      [402, 'pro_required', 'pro_required'],
      [403, 'not_owner', 'not_owner'],
      [403, 'creator_secret_required', 'creator_secret_required'],
      [401, undefined, 'sign_in_required'],
      [503, 'locking_unavailable', 'locking_unavailable'],
      [500, 'something_new', 'unavailable'],
    ];
    for (const [status, code, expected] of cases) {
      const { deps } = fakeServer(() => ({ status, body: { error: 'nope', code } }), 'jwt');
      await expect(ownerAction(ROOM, 'lock', deps)).rejects.toMatchObject({ code: expected });
    }
  });

  it('mints an invite once, then re-copies it without rotating while it is still current', async () => {
    let gen = 0;
    const { deps, calls } = fakeServer((call) => {
      if (call.path.endsWith('/invite')) {
        gen += 1;
        return { body: { ...view, hasInvite: true, inviteGen: gen, editToken: `${gen}`.repeat(43), inviteUrl: `https://wayline.run/r/${ROOM}#edit=${`${gen}`.repeat(43)}` } };
      }
      return { body: { ...view, hasInvite: gen > 0, inviteGen: gen || null } };
    }, 'jwt');

    const first = await editInviteLink(ROOM, {}, deps);
    expect(first).toEqual({ url: `https://wayline.run/r/${ROOM}#edit=${'1'.repeat(43)}`, rotated: true });
    const again = await editInviteLink(ROOM, {}, deps);
    expect(again).toEqual({ url: first.url, rotated: false });
    expect(calls.filter((c) => c.path.endsWith('/invite'))).toHaveLength(1);

    const reset = await editInviteLink(ROOM, { reset: true }, deps);
    expect(reset).toEqual({ url: `https://wayline.run/r/${ROOM}#edit=${'2'.repeat(43)}`, rotated: true });

    // Rotated from another device: the cached link is stale, so a new one is minted.
    gen = 5;
    const elsewhere = await editInviteLink(ROOM, {}, deps);
    expect(elsewhere.rotated).toBe(true);
    expect(elsewhere.url).toContain('6'.repeat(43));
  });

  it('release forgets the cached invite', async () => {
    updateRoomAccess(ROOM, { invite: { token: TOKEN, gen: 1 } });
    const { deps } = fakeServer(() => ({ body: { ...view, locked: false, hasOwner: false, isOwner: false } }), 'jwt');
    await ownerAction(ROOM, 'release', deps);
    expect(loadRoomAccess(ROOM).invite).toBeUndefined();
  });
});
