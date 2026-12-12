import { describe, expect, it } from 'vitest';
import type { Env } from '../env';
import { STRAVA_REVOKE_URL, STRAVA_TOKEN_URL, sportOf, toActivityLines, type StravaTokens } from './api';
import { getStravaConfig, type StravaConfig } from './config';
import { openStravaTokens, sealStravaState, sealStravaTokens } from './crypto';
import { handleStravaRequest, sanitizeReturnTo, type StravaDeps } from './routes';
import type { StravaRow, StravaStore } from './store';
import { getAccessToken } from './tokens';
import { parseWebhookEvent } from './webhook';

const USER = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const SECRET = 'test-token-secret-0123456789abcdef';
const NOW = 1_800_000_000_000;

const ENV: Partial<Env> = {
  STRAVA_ENABLED: '1',
  STRAVA_CLIENT_ID: '12345',
  STRAVA_CLIENT_SECRET: 'client-secret',
  STRAVA_TOKEN_SECRET: SECRET,
  STRAVA_WEBHOOK_VERIFY_TOKEN: 'verify-me',
  STRAVA_ALLOWED_USER_IDS: USER,
};

function memoryStore(): StravaStore & { rows: Map<string, StravaRow>; touched: number[] } {
  const rows = new Map<string, StravaRow>();
  const touched: number[] = [];
  return {
    rows,
    touched,
    async get(userId) {
      return rows.get(userId) ?? null;
    },
    async getByAthlete(athleteId) {
      return [...rows.values()].find((r) => r.athleteId === athleteId) ?? null;
    },
    async put(userId, athleteId, sealedTokens, scopes) {
      for (const [id, r] of rows) if (r.athleteId === athleteId && id !== userId) rows.delete(id);
      const row = { userId, athleteId, sealedTokens, tokenVersion: 0, scopes, dataChangedAt: new Date(NOW).toISOString() };
      rows.set(userId, row);
      return row;
    },
    async swapTokens(userId, expected, sealed) {
      const row = rows.get(userId);
      if (!row || row.tokenVersion !== expected) return false;
      rows.set(userId, { ...row, sealedTokens: sealed, tokenVersion: expected + 1 });
      return true;
    },
    async remove(userId) {
      rows.delete(userId);
    },
    async touch(athleteId) {
      touched.push(athleteId);
    },
    async count() {
      return rows.size;
    },
  };
}

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;

function harness(handler: Handler = () => new Response('unexpected', { status: 500 }), envExtra: Partial<Env> = {}) {
  const store = memoryStore();
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const waits: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => waits.push(p),
    passThroughOnException: () => undefined,
  } as unknown as ExecutionContext;
  const env = { ...ENV, ...envExtra } as Env;
  const makeDeps = (_env: Env, config: StravaConfig): StravaDeps => ({
    config,
    store,
    getUserId: async (request) => {
      const auth = request.headers.get('authorization') ?? '';
      return auth.startsWith('Bearer ') ? auth.slice(7) : null;
    },
    fetch: async (url, init) => {
      calls.push({ url, init });
      return handler(url, init);
    },
    now: () => NOW,
  });
  const call = (path: string, init: RequestInit & { user?: string } = {}) => {
    const headers = new Headers(init.headers);
    if (init.user) headers.set('Authorization', `Bearer ${init.user}`);
    return handleStravaRequest(new Request(`https://wayline.run${path}`, { ...init, headers }), env, ctx, makeDeps);
  };
  return { store, calls, call, waits, config: getStravaConfig(env)! };
}

async function connect(store: StravaStore, tokens: Partial<StravaTokens> = {}, userId = USER, athleteId = 777) {
  const full: StravaTokens = { accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: NOW + 3 * 3600_000, ...tokens };
  await store.put(userId, athleteId, await sealStravaTokens(full, SECRET, userId), 'read,activity:read');
}

describe('strava config', () => {
  it('stays off without the flag or secrets', () => {
    expect(getStravaConfig({})).toBeNull();
    expect(getStravaConfig({ ...ENV, STRAVA_ENABLED: '0' })).toBeNull();
    expect(getStravaConfig({ ...ENV, STRAVA_CLIENT_SECRET: '' })).toBeNull();
    expect(getStravaConfig({ ...ENV, STRAVA_TOKEN_SECRET: 'short' })).toBeNull();
    expect(getStravaConfig({ ...ENV, STRAVA_CLIENT_ID: 'abc' })).toBeNull();
  });

  it('reads the allow list, and a list with no valid id allows nobody', () => {
    expect([...getStravaConfig(ENV)!.allowedUserIds!]).toEqual([USER]);
    expect(getStravaConfig({ ...ENV, STRAVA_ALLOWED_USER_IDS: '' })!.allowedUserIds).toBeNull();
    expect(getStravaConfig({ ...ENV, STRAVA_ALLOWED_USER_IDS: 'not-a-uuid' })!.allowedUserIds!.size).toBe(0);
  });
});

describe('strava routes', () => {
  it('ignores other paths and answers 404 for every Strava path while off', async () => {
    const ctx = { waitUntil: () => undefined } as unknown as ExecutionContext;
    expect(await handleStravaRequest(new Request('https://wayline.run/api/route'), {} as Env, ctx)).toBeNull();
    for (const path of ['status', 'auth', 'callback', 'disconnect', 'activities', 'webhook']) {
      const res = await handleStravaRequest(new Request(`https://wayline.run/api/strava/${path}`), {} as Env, ctx);
      expect(res?.status).toBe(404);
    }
  });

  it('requires sign-in, and hides the feature from accounts outside the allow list', async () => {
    const h = harness();
    expect((await h.call('/api/strava/status'))!.status).toBe(401);
    expect((await h.call('/api/strava/status', { user: OTHER }))!.status).toBe(404);
    const res = await h.call('/api/strava/status', { user: USER });
    expect(res!.status).toBe(200);
    expect(await res!.json()).toEqual({ connected: false });
  });

  it('starts OAuth with the read scopes and a sealed state cookie', async () => {
    const h = harness();
    const res = await h.call('/api/strava/auth', { method: 'POST', user: USER, body: JSON.stringify({ returnTo: '/r/abc?x=1' }) });
    expect(res!.status).toBe(200);
    const { url } = (await res!.json()) as { url: string };
    const auth = new URL(url);
    expect(auth.origin + auth.pathname).toBe('https://www.strava.com/oauth/authorize');
    expect(auth.searchParams.get('client_id')).toBe('12345');
    expect(auth.searchParams.get('scope')).toBe('read,activity:read');
    expect(auth.searchParams.get('redirect_uri')).toBe('https://wayline.run/api/strava/callback');
    expect(auth.searchParams.get('state')).toBeTruthy();
    const cookie = res!.headers.get('set-cookie')!;
    expect(cookie).toMatch(/^wayline_strava_state=v1\./);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Path=/api/strava');
  });

  async function callback(h: ReturnType<typeof harness>, opts: { state?: string; cookieState?: string; scope?: string; uid?: string; age?: number } = {}) {
    const cookie = await sealStravaState(
      { state: opts.cookieState ?? 'S1', uid: opts.uid ?? USER, returnTo: '/r/abc', createdAt: NOW - (opts.age ?? 0) },
      SECRET
    );
    const q = new URLSearchParams({ code: 'CODE', state: opts.state ?? 'S1', scope: opts.scope ?? 'read,activity:read' });
    return h.call(`/api/strava/callback?${q}`, { headers: { cookie: `wayline_strava_state=${cookie}` } });
  }

  it('stores sealed tokens on the cookie user after a valid callback', async () => {
    const h = harness((url) => {
      expect(url).toBe(STRAVA_TOKEN_URL);
      return Response.json({ access_token: 'A', refresh_token: 'R', expires_at: NOW / 1000 + 21600, athlete: { id: 42 } });
    });
    const res = await callback(h);
    expect(res!.status).toBe(302);
    expect(res!.headers.get('location')).toBe('/r/abc?strava=connected');
    const row = h.store.rows.get(USER)!;
    expect(row.athleteId).toBe(42);
    expect(row.sealedTokens).not.toContain('"A"');
    expect(await openStravaTokens<StravaTokens>(row.sealedTokens, SECRET, USER)).toEqual({
      accessToken: 'A',
      refreshToken: 'R',
      expiresAt: NOW + 21600_000,
    });
    // A row sealed for one user does not open for another.
    expect(await openStravaTokens(row.sealedTokens, SECRET, OTHER)).toBeNull();
  });

  it('refuses a callback with a wrong or stale state, without activity scope, or for a user not allowed', async () => {
    for (const opts of [{ state: 'WRONG' }, { age: 11 * 60_000 }, { scope: 'read' }, { uid: OTHER }]) {
      const h = harness();
      const res = await callback(h, opts);
      expect(res!.status).toBe(302);
      expect(res!.headers.get('location')).toContain('strava=error');
      expect(h.calls).toHaveLength(0);
      expect(h.store.rows.size).toBe(0);
    }
    const h = harness();
    const res = await h.call('/api/strava/callback?code=C&state=S1');
    expect(res!.headers.get('location')).toBe('/?strava=error&strava_reason=invalid_state');
  });

  it('returns only id, sport, start and line for each activity', async () => {
    const h = harness((url) => {
      expect(url).toContain('/athlete/activities?per_page=200&page=2');
      return Response.json([
        { id: 1, id_str: '1', sport_type: 'TrailRun', start_date: '2026-11-01T06:00:00Z', name: 'Secret name', map: { summary_polyline: '_p~iF~ps|U_ulLnnqC' }, heartrate: 150 },
        { id: 2, sport_type: 'Workout', map: { summary_polyline: '' } },
        { id: 3, sport_type: 'Ride', map: { summary_polyline: 'abc' } },
      ]);
    });
    await connect(h.store);
    const res = await h.call('/api/strava/activities?page=2', { user: USER });
    expect(res!.status).toBe(200);
    const body = (await res!.json()) as { activities: unknown[]; more: boolean };
    expect(body.more).toBe(false);
    expect(body.activities).toEqual([
      { id: '1', sport: 'run', start: '2026-11-01T06:00:00Z', p: '_p~iF~ps|U_ulLnnqC' },
      { id: '3', sport: 'bike', start: null, p: 'abc' },
    ]);
    expect(JSON.stringify(body)).not.toContain('Secret name');
  });

  it('rejects bad pages and reports a missing connection', async () => {
    const h = harness();
    expect((await h.call('/api/strava/activities?page=0', { user: USER }))!.status).toBe(400);
    expect((await h.call('/api/strava/activities?page=x', { user: USER }))!.status).toBe(400);
    expect((await h.call('/api/strava/activities?page=1', { user: USER }))!.status).toBe(409);
  });

  it('disconnect revokes at Strava and deletes the row', async () => {
    const h = harness((url) => {
      expect(url).toBe(STRAVA_REVOKE_URL);
      return new Response(null, { status: 200 });
    });
    await connect(h.store);
    const res = await h.call('/api/strava/disconnect', { method: 'POST', user: USER });
    expect(await res!.json()).toEqual({ connected: false });
    expect(h.store.rows.size).toBe(0);
    expect(String(h.calls[0]!.init!.body)).toBe('token=refresh-1');
  });

  it('validates the webhook subscription only with the verify token', async () => {
    const h = harness();
    const ok = await h.call('/api/strava/webhook?hub.mode=subscribe&hub.challenge=abc123&hub.verify_token=verify-me');
    expect(await ok!.json()).toEqual({ 'hub.challenge': 'abc123' });
    const bad = await h.call('/api/strava/webhook?hub.mode=subscribe&hub.challenge=abc123&hub.verify_token=nope');
    expect(bad!.status).toBe(403);
  });

  it('marks activity changes for the athlete after answering', async () => {
    const h = harness();
    await connect(h.store);
    const res = await h.call('/api/strava/webhook', {
      method: 'POST',
      body: JSON.stringify({ object_type: 'activity', aspect_type: 'delete', owner_id: 777, object_id: 5, event_time: 1 }),
    });
    expect(res!.status).toBe(200);
    await Promise.all(h.waits);
    expect(h.store.touched).toEqual([777]);
  });

  it('ignores a forged deauthorization while the token still works', async () => {
    const h = harness((url) => {
      expect(url).toContain('/athlete');
      return Response.json({ id: 777 });
    });
    await connect(h.store);
    await h.call('/api/strava/webhook', {
      method: 'POST',
      body: JSON.stringify({ object_type: 'athlete', aspect_type: 'update', owner_id: 777, updates: { authorized: 'false' } }),
    });
    await Promise.all(h.waits);
    expect(h.store.rows.has(USER)).toBe(true);
  });

  it('deletes the connection on a real deauthorization', async () => {
    const h = harness(() => new Response(null, { status: 401 }));
    await connect(h.store);
    await h.call('/api/strava/webhook', {
      method: 'POST',
      body: JSON.stringify({ object_type: 'athlete', aspect_type: 'update', owner_id: 777, updates: { authorized: 'false' } }),
    });
    await Promise.all(h.waits);
    expect(h.store.rows.size).toBe(0);
  });
});

describe('strava first-come cap', () => {
  const CAPPED = { STRAVA_MAX_ATHLETES: '2' };

  it('reads the cap', () => {
    expect(getStravaConfig({ ...ENV, ...CAPPED })!.maxAthletes).toBe(2);
    for (const bad of ['', '0', '-1', 'ten', '1.5']) {
      expect(getStravaConfig({ ...ENV, STRAVA_MAX_ATHLETES: bad })!.maxAthletes).toBeNull();
    }
  });

  it('lets anyone signed in connect until the cap, then reports full, while listed and connected accounts keep access', async () => {
    const h = harness(undefined, CAPPED);
    const third = '33333333-2222-4333-8444-555555555555';
    expect(await (await h.call('/api/strava/status', { user: OTHER }))!.json()).toEqual({ connected: false });
    expect((await h.call('/api/strava/auth', { method: 'POST', user: OTHER }))!.status).toBe(200);

    await connect(h.store, {}, USER, 1);
    await connect(h.store, {}, OTHER, 2);
    expect(await (await h.call('/api/strava/status', { user: third }))!.json()).toEqual({ connected: false, full: true });
    const refused = await h.call('/api/strava/auth', { method: 'POST', user: third });
    expect(refused!.status).toBe(409);
    expect(await refused!.json()).toMatchObject({ code: 'STRAVA_FULL' });

    // Already connected: still fine (reconnect). On the list: always fine.
    expect((await h.call('/api/strava/auth', { method: 'POST', user: OTHER }))!.status).toBe(200);
    h.store.rows.delete(USER);
    await connect(h.store, {}, third, 3);
    expect((await h.call('/api/strava/auth', { method: 'POST', user: USER }))!.status).toBe(200);
  });

  it('refuses a callback once the cap filled during the flow', async () => {
    const h = harness(() => new Response('unexpected', { status: 500 }), { ...CAPPED, STRAVA_ALLOWED_USER_IDS: '' });
    await connect(h.store, {}, USER, 1);
    await connect(h.store, {}, '33333333-2222-4333-8444-555555555555', 3);
    const cookie = await sealStravaState({ state: 'S1', uid: OTHER, returnTo: '/', createdAt: NOW }, SECRET);
    const res = await h.call('/api/strava/callback?code=C&state=S1&scope=read,activity:read', {
      headers: { cookie: `wayline_strava_state=${cookie}` },
    });
    expect(res!.headers.get('location')).toBe('/?strava=error&strava_reason=full');
    expect(h.calls).toHaveLength(0);
  });
});

describe('strava tokens', () => {
  it('uses a token with time left, and refreshes one near expiry with compare-and-swap', async () => {
    const h = harness((url, init) => {
      expect(url).toBe(STRAVA_TOKEN_URL);
      expect(String(init?.body)).toContain('grant_type=refresh_token');
      return Response.json({ access_token: 'A2', refresh_token: 'R2', expires_at: NOW / 1000 + 21600 });
    });
    await connect(h.store);
    const noFetch = async (): Promise<Response> => {
      throw new Error('no fetch expected');
    };
    expect(await getAccessToken(h.config, h.store, USER, noFetch, () => NOW)).toMatchObject({
      kind: 'ok',
      accessToken: 'access-1',
    });

    await connect(h.store, { expiresAt: NOW + 60_000 });
    const fetchFn = async (url: string, init?: RequestInit) => {
      h.calls.push({ url, init });
      return Response.json({ access_token: 'A2', refresh_token: 'R2', expires_at: NOW / 1000 + 21600 });
    };
    const result = await getAccessToken(h.config, h.store, USER, fetchFn, () => NOW);
    expect(result).toMatchObject({ kind: 'ok', accessToken: 'A2' });
    const row = h.store.rows.get(USER)!;
    expect(row.tokenVersion).toBe(1);
    expect(await openStravaTokens<StravaTokens>(row.sealedTokens, SECRET, USER)).toMatchObject({ refreshToken: 'R2' });
  });

  it('removes a connection Strava no longer accepts', async () => {
    const h = harness();
    await connect(h.store, { expiresAt: NOW });
    const result = await getAccessToken(h.config, h.store, USER, async () => new Response('{}', { status: 400 }), () => NOW);
    expect(result).toEqual({ kind: 'none' });
    expect(h.store.rows.size).toBe(0);
  });
});

describe('strava parsing', () => {
  it('maps sport types', () => {
    expect(sportOf('Run')).toBe('run');
    expect(sportOf('GravelRide')).toBe('bike');
    expect(sportOf('Hike')).toBe('other');
    expect(sportOf(undefined)).toBe('other');
  });

  it('drops malformed activities', () => {
    expect(toActivityLines(null)).toEqual([]);
    expect(toActivityLines([{ id: 'x', map: { summary_polyline: 'abc' } }, { id: 1, map: { summary_polyline: 'a b' } }])).toEqual([]);
  });

  it('parses webhook events strictly', () => {
    expect(parseWebhookEvent({ object_type: 'athlete', aspect_type: 'update', owner_id: 5, updates: { authorized: 'false' } })).toMatchObject({
      deauthorized: true,
      ownerId: 5,
    });
    expect(parseWebhookEvent({ object_type: 'activity', aspect_type: 'create', owner_id: 5 })).toMatchObject({ deauthorized: false });
    expect(parseWebhookEvent({ object_type: 'activity', aspect_type: 'create', owner_id: -1 })).toBeNull();
    expect(parseWebhookEvent({ object_type: 'club', aspect_type: 'create', owner_id: 5 })).toBeNull();
    expect(parseWebhookEvent('nope')).toBeNull();
  });

  it('keeps returnTo on this site and strips old results', () => {
    expect(sanitizeReturnTo('/r/abc?strava=error&x=1')).toBe('/r/abc?x=1');
    expect(sanitizeReturnTo('//evil.example')).toBe('/');
    expect(sanitizeReturnTo('https://evil.example')).toBe('/');
    expect(sanitizeReturnTo(5)).toBe('/');
  });
});

describe('strava data boundaries (API Policy 2.3, 5.3, 6.2)', () => {
  // Static guards: these modules must never gain a path to Strava data. If one of these fails,
  // re-read the policy notes in worker/strava/routes.ts before changing the test.
  const read = async (path: string): Promise<string> => {
    const { readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    return readFile(fileURLToPath(new URL(path, import.meta.url).href), 'utf8');
  };

  it('keeps Strava out of the public MCP server and agent content', async () => {
    for (const file of ['../agents/mcp.ts', '../agents/content.ts', '../agents/discovery.ts']) {
      expect((await read(file)).toLowerCase()).not.toContain('strava/');
    }
  });

  it('keeps Strava out of the crew heatmap and the stored heatmap', async () => {
    expect((await read('../heatmap/crew.ts')).toLowerCase()).not.toContain('strava');
    expect((await read('../heatmap/routes.ts')).toLowerCase()).not.toContain('strava');
    const trackSource = await read('../../shared/heatmap/track.ts');
    expect(trackSource).toMatch(/export type HeatmapSource = [^;]*;/);
    expect(/export type HeatmapSource = [^;]*;/.exec(trackSource)![0].toLowerCase()).not.toContain('strava');
  });
});
