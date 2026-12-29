import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../env';
import { handleVisitsRequest, type VisitsDeps } from './routes';

const OWNER = '3f0c9a52-7d1e-4b7a-9d55-0c1f6f1f2a10';
const OTHER = '9b2d6c1e-0a4f-4e0b-8a3c-5d7e9f1a2b3c';
const KEY = 'k3y0123456789abcdef0123';
const env = { OWNER_USER_IDS: ` ${OWNER.toUpperCase()} , not-an-id`, OWNER_PAGE_KEY: KEY } as Env;

let ip = 0;
const headers = (extra: Record<string, string> = {}) => ({
  Origin: 'https://wayline.run',
  'X-Forwarded-For': `203.0.113.${ip++ % 250}`,
  ...extra,
});
const count = (body: unknown, extra: Record<string, string> = {}) =>
  new Request('https://wayline.run/api/count', {
    method: 'POST',
    headers: headers(extra),
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const visits = (query = '', key = KEY, init: RequestInit = {}) =>
  new Request(`https://wayline.run/api/visits${query}`, { headers: headers({ 'X-Page-Key': key }), ...init });

const deps = (patch: Partial<VisitsDeps> = {}) => ({
  getUserId: vi.fn<VisitsDeps['getUserId']>(async () => OWNER),
  add: vi.fn<VisitsDeps['add']>(async () => true),
  read: vi.fn<VisitsDeps['read']>(async () => []),
  claimSecondPerson: vi.fn<VisitsDeps['claimSecondPerson']>(async () => true),
  now: () => Date.UTC(2027, 0, 20, 5),
  ...patch,
});

describe('POST /api/count', () => {
  it.each([
    ['1a', '1a'],
    [' 1B ', '1b'],
    ['12c', '12c'],
    ['', 'direct'],
    [undefined, 'direct'],
    ['0', 'other'],
    ['someone@example.com', 'other'],
    [{ a: 1 }, 'direct'],
  ])('counts ref %j as %s', async (ref, source) => {
    const d = deps();
    const res = await handleVisitsRequest(count({ step: 'visit', ref }), env, d);
    expect(res?.status).toBe(204);
    expect(d.add).toHaveBeenCalledExactlyOnceWith(env, source, 'visit');
  });

  it('refuses unknown steps, malformed and oversized bodies', async () => {
    const d = deps();
    for (const body of ['', 'null', '{', { step: 'purchase' }, { step: 'visit', ref: 'x'.repeat(600) }, { step: 'second_person' }]) {
      expect((await handleVisitsRequest(count(body), env, d))?.status).toBe(400);
    }
    expect(d.add).not.toHaveBeenCalled();
  });

  it('adds a second person only the first time per route', async () => {
    const body = { step: 'second_person', ref: '1a', roomId: 'abcd-efgh-jkmn' };
    const first = deps();
    await handleVisitsRequest(count(body), env, first);
    expect(first.claimSecondPerson).toHaveBeenCalledWith(env, 'abcd-efgh-jkmn');
    expect(first.add).toHaveBeenCalledWith(env, '1a', 'second_person');
    const later = deps({ claimSecondPerson: async () => false });
    expect((await handleVisitsRequest(count(body), env, later))?.status).toBe(204);
    expect(later.add).not.toHaveBeenCalled();
  });

  it('ignores bots and other sites', async () => {
    const d = deps();
    const bot = await handleVisitsRequest(count({ step: 'visit' }, { 'User-Agent': 'facebookexternalhit/1.1' }), env, d);
    expect(bot?.status).toBe(204);
    const foreign = await handleVisitsRequest(count({ step: 'visit' }, { Origin: 'https://evil.example' }), env, d);
    expect(foreign?.status).toBe(403);
    expect(d.add).not.toHaveBeenCalled();
  });

  it('answers 204 when the count cannot be saved', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const add of [async () => false, async () => Promise.reject(new Error('down'))]) {
      expect((await handleVisitsRequest(count({ step: 'visit' }), env, deps({ add })))?.status).toBe(204);
    }
    warn.mockRestore();
  });
});

describe('GET /api/visits', () => {
  it('answers the owner, covering whole UTC days up to today', async () => {
    const rows = [{ day: '2027-01-20', source: '1a', step: 'visit' as const, total: 3 }];
    const d = deps({ read: vi.fn(async () => rows) });
    const res = await handleVisitsRequest(visits('?days=7'), env, d);
    expect(res?.status).toBe(200);
    expect(res?.headers.get('Cache-Control')).toBe('no-store');
    expect(await res?.json()).toEqual({ today: '2027-01-20', days: 7, rows });
    expect(d.read).toHaveBeenCalledWith(env, '2027-01-14');
  });

  it('falls back to 30 days for any other range', async () => {
    const d = deps();
    await handleVisitsRequest(visits('?days=5000'), env, d);
    expect(d.read).toHaveBeenCalledWith(env, '2026-12-22');
  });

  it('does not exist for anyone else, or when the owner or the address is not set', async () => {
    const cases: [Env, string | null, Request][] = [
      [env, OTHER, visits()],
      [env, null, visits()],
      [env, OWNER, visits('', 'k3y0123456789abcdef0124')],
      [env, OWNER, visits('', '')],
      [env, OWNER, visits('', KEY, { method: 'POST' })],
      [{ OWNER_USER_IDS: OWNER } as Env, OWNER, visits()],
      [{ OWNER_USER_IDS: OWNER, OWNER_PAGE_KEY: 'short' } as Env, OWNER, visits('', 'short')],
      [{ OWNER_PAGE_KEY: KEY } as Env, OWNER, visits()],
      [{ OWNER_PAGE_KEY: KEY, OWNER_USER_IDS: 'not-an-id' } as Env, 'not-an-id', visits()],
    ];
    for (const [e, id, request] of cases) {
      const d = deps({ getUserId: async () => id });
      // Null: the router answers as for any unknown /api path.
      expect(await handleVisitsRequest(request, e, d)).toBeNull();
      expect(d.read).not.toHaveBeenCalled();
    }
  });

  it('answers 503 when the totals cannot be read', async () => {
    expect((await handleVisitsRequest(visits(), env, deps({ read: async () => null })))?.status).toBe(503);
  });

  it('leaves other paths alone', async () => {
    expect(await handleVisitsRequest(new Request('https://wayline.run/api/other'), env, deps())).toBeNull();
  });
});
