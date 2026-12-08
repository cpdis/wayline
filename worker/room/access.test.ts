import { describe, expect, it } from 'vitest';
import {
  isAllowedSocketOrigin,
  requireAdmin,
  resolveRoomAccess,
  timingSafeEqualStrings,
  type RoomEnv,
} from './access';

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

describe('resolveRoomAccess', () => {
  it('gives everyone edit in Phase 1 and keeps a valid claimed user id', () => {
    expect(resolveRoomAccess(req('https://wayline.run/api/rooms/abcd/ws?uid=usr_abc123'), env())).toEqual({
      role: 'edit',
      userId: 'usr_abc123',
    });
  });

  it('replaces a missing or malformed user id', () => {
    for (const uid of ['', 'a', 'has space', 'x'.repeat(65), '<script>']) {
      const access = resolveRoomAccess(req(`https://wayline.run/x?uid=${encodeURIComponent(uid)}`), env());
      expect(access.userId).toMatch(/^anon_[0-9a-f]{12}$/);
    }
  });

  it('?role=view is ignored unless the test var is set AND the host is loopback', () => {
    const view = (url: string, e: RoomEnv) => resolveRoomAccess(req(url), e).role;
    expect(view('https://wayline.run/x?role=view', env())).toBe('edit');
    expect(view('http://localhost:8787/x?role=view', env())).toBe('edit');
    expect(view('https://wayline.run/x?role=view', env({ ROOM_TEST_VIEW_ROLE: '1' }))).toBe('edit');
    expect(view('https://wayline.acct.workers.dev/x?role=view', env({ ROOM_TEST_VIEW_ROLE: '1' }))).toBe('edit');
    expect(view('http://localhost:8787/x?role=view', env({ ROOM_TEST_VIEW_ROLE: 'true' }))).toBe('edit');
    expect(view('http://localhost:8787/x?role=view', env({ ROOM_TEST_VIEW_ROLE: '1' }))).toBe('view');
    expect(view('http://127.0.0.1:8787/x', env({ ROOM_TEST_VIEW_ROLE: '1' }))).toBe('edit');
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
