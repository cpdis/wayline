import { describe, expect, it } from 'vitest';
import {
  isAllowedSocketOrigin,
  requireAdmin,
  resolveRoomAccess,
  timingSafeEqualStrings,
  type RoomEnv,
} from './access';
import { signTicket, type TicketClaims } from './ticket';

const env = (extra: Partial<RoomEnv> = {}) => extra as RoomEnv;
const req = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers });

describe('isAllowedSocketOrigin', () => {
  const at = (url: string, origin?: string) => isAllowedSocketOrigin(req(url, origin ? { origin } : {}));

  it('requires an Origin header', () => {
    expect(at('https://wayline.run/api/rooms/abcd/ws')).toBe(false);
    expect(isAllowedSocketOrigin(req('https://wayline.run/x', { referer: 'https://wayline.run/' }))).toBe(false);
  });

  it('allows production hosts and localhost', () => {
    expect(at('https://wayline.run/x', 'https://wayline.run')).toBe(true);
    expect(at('https://wayline.run/x', 'https://www.wayline.run')).toBe(true);
    expect(at('http://localhost:8787/x', 'http://localhost:5173')).toBe(true);
    expect(at('http://127.0.0.1:8787/x', 'http://127.0.0.1:8787')).toBe(true);
  });

  it('allows a workers.dev origin only for this very Worker', () => {
    const host = 'https://wayline.acct.workers.dev';
    expect(at(`${host}/x`, host)).toBe(true);
    expect(at(`${host}/x`, 'https://wayline.evil.workers.dev')).toBe(false);
    expect(at('https://wayline.run/x', host)).toBe(false);
  });

  it('rejects everything else', () => {
    for (const origin of ['https://evil.example', 'https://wayline.run.evil.example', 'https://notwayline.run', 'null', 'garbage']) {
      expect(at('https://wayline.run/x', origin)).toBe(false);
    }
  });
});

describe('resolveRoomAccess without ROOM_TICKET_SECRET (Phase 1 fallback)', () => {
  const resolve = async (url: string, e: RoomEnv = env()) => {
    const result = await resolveRoomAccess(req(url), e, 'abcd');
    if (!result.ok) throw new Error(result.code);
    return result.access;
  };

  it('needs no ticket, keeps a valid claimed user id, and grants nothing verified', async () => {
    expect(await resolve('https://wayline.run/api/rooms/abcd/ws?uid=usr_abc123')).toEqual({
      userId: 'usr_abc123',
      verified: false,
      tokenGen: null,
      viewOnly: false,
      creatorHash: null,
      ticket: null,
    });
  });

  it('never believes identity or grants put in the query string', async () => {
    const access = await resolve(
      'https://wayline.run/x?uid=usr_abc123&verified=1&gen=3&isOwner=1&creator=' + 'a'.repeat(64)
    );
    expect(access).toMatchObject({ verified: false, tokenGen: null, creatorHash: null });
  });

  it('replaces a missing or malformed user id', async () => {
    for (const uid of ['', 'a', 'has space', 'x'.repeat(65), '<script>']) {
      const access = await resolve(`https://wayline.run/x?uid=${encodeURIComponent(uid)}`);
      expect(access.userId).toMatch(/^anon_[0-9a-f]{12}$/);
    }
  });

  it('?role=view is ignored unless the test var is set AND the host is loopback', async () => {
    const view = async (url: string, e: RoomEnv) => (await resolve(url, e)).viewOnly;
    expect(await view('https://wayline.run/x?role=view', env())).toBe(false);
    expect(await view('http://localhost:8787/x?role=view', env())).toBe(false);
    expect(await view('https://wayline.run/x?role=view', env({ ROOM_TEST_VIEW_ROLE: '1' }))).toBe(false);
    expect(await view('https://wayline.acct.workers.dev/x?role=view', env({ ROOM_TEST_VIEW_ROLE: '1' }))).toBe(false);
    expect(await view('http://localhost:8787/x?role=view', env({ ROOM_TEST_VIEW_ROLE: 'true' }))).toBe(false);
    expect(await view('http://localhost:8787/x?role=view', env({ ROOM_TEST_VIEW_ROLE: '1' }))).toBe(true);
    expect(await view('http://127.0.0.1:8787/x', env({ ROOM_TEST_VIEW_ROLE: '1' }))).toBe(false);
  });
});

describe('resolveRoomAccess with ROOM_TICKET_SECRET', () => {
  const SECRET = 'test-ticket-secret';
  const NOW = 1_800_000_000_000;
  const e = env({ ROOM_TICKET_SECRET: SECRET });
  const claims = (extra: Partial<TicketClaims> = {}): TicketClaims => ({
    roomId: 'abcd',
    userId: 'usr_abc123',
    verified: false,
    role: 'edit',
    isOwner: false,
    tokenGen: null,
    viewOnly: false,
    creatorHash: null,
    ticketId: 'ticket-id-0123456789',
    expiresAt: NOW + 60_000,
    ...extra,
  });
  const resolve = (query: string, roomId = 'abcd', now = NOW) =>
    resolveRoomAccess(req(`https://wayline.run/api/rooms/${roomId}/ws${query}`), e, roomId, now);

  it('refuses an upgrade without a ticket, whatever else the query claims', async () => {
    expect(await resolve('')).toEqual({ ok: false, status: 401, code: 'ticket_required' });
    expect(await resolve('?uid=usr_abc123&verified=1&gen=1')).toMatchObject({ ok: false, code: 'ticket_required' });
  });

  it('takes identity and grants from the ticket only', async () => {
    const ticket = await signTicket(
      claims({ userId: '3f0c9a52-7d1e-4b7a-9d55-0c1f6f1f2a10', verified: true, tokenGen: 4, creatorHash: 'b'.repeat(64) }),
      SECRET
    );
    const result = await resolve(`?ticket=${ticket}&uid=someone_else&gen=9`);
    expect(result).toEqual({
      ok: true,
      access: {
        userId: '3f0c9a52-7d1e-4b7a-9d55-0c1f6f1f2a10',
        verified: true,
        tokenGen: 4,
        viewOnly: false,
        creatorHash: 'b'.repeat(64),
        ticket: { id: 'ticket-id-0123456789', expiresAt: NOW + 60_000 },
      },
    });
  });

  it('carries a chosen view-only session', async () => {
    const result = await resolve(`?ticket=${await signTicket(claims({ viewOnly: true, role: 'view' }), SECRET)}`);
    expect(result.ok && result.access.viewOnly).toBe(true);
  });

  it('rejects expired, wrong-room, tampered and foreign-key tickets', async () => {
    const good = await signTicket(claims(), SECRET);
    expect(await resolve(`?ticket=${good}`, 'abcd', NOW + 60_000)).toMatchObject({ ok: false, code: 'ticket_expired' });
    expect(await resolve(`?ticket=${good}`, 'other-room')).toMatchObject({ ok: false, code: 'ticket_wrong_room' });
    expect(await resolve(`?ticket=${good.slice(0, -2)}AA`)).toMatchObject({ ok: false, code: 'ticket_bad_signature' });
    const foreign = await signTicket(claims(), 'another-secret');
    expect(await resolve(`?ticket=${foreign}`)).toMatchObject({ ok: false, code: 'ticket_bad_signature' });
    expect(await resolve('?ticket=garbage')).toMatchObject({ ok: false, code: 'ticket_malformed' });
  });

  it('treats a blank secret as unset', async () => {
    const result = await resolveRoomAccess(req('https://wayline.run/x?uid=usr_abc123'), env({ ROOM_TICKET_SECRET: '  ' }), 'abcd');
    expect(result.ok && result.access.ticket).toBe(null);
  });
});

describe('admin auth', () => {
  it('compares secrets exactly', async () => {
    expect(await timingSafeEqualStrings('secret', 'secret')).toBe(true);
    expect(await timingSafeEqualStrings('secret', 'secreT')).toBe(false);
    expect(await timingSafeEqualStrings('secret', 'secret ')).toBe(false);
    expect(await timingSafeEqualStrings('', 'secret')).toBe(false);
  });

  it('404s when ADMIN_TOKEN is unset or blank, whatever is presented', async () => {
    const r = req('https://wayline.run/x', { authorization: 'Bearer anything' });
    expect((await requireAdmin(r, env()))?.status).toBe(404);
    expect((await requireAdmin(r, env({ ADMIN_TOKEN: '   ' })))?.status).toBe(404);
    expect((await requireAdmin(req('https://wayline.run/x', { authorization: 'Bearer ' }), env({ ADMIN_TOKEN: '' })))?.status).toBe(404);
  });

  it('401s on a missing, malformed or wrong token and passes the right one', async () => {
    const e = env({ ADMIN_TOKEN: 'tok_123' });
    const status = async (authorization?: string) =>
      (await requireAdmin(req('https://wayline.run/x', authorization ? { authorization } : {}), e))?.status ?? 200;
    expect(await status()).toBe(401);
    expect(await status('tok_123')).toBe(401);
    expect(await status('Basic tok_123')).toBe(401);
    expect(await status('Bearer tok_12')).toBe(401);
    expect(await status('Bearer tok_1234')).toBe(401);
    expect(await status('Bearer tok_123')).toBe(200);
  });
});
