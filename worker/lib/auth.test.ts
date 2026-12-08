import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Env } from '../env';
import {
  getAuthedUser,
  getEntitlements,
  invalidateEntitlements,
  lookupSubscription,
  requireProUser,
  verifySupabaseJwt,
} from './auth';

const SUPABASE_URL = 'https://auth-test.supabase.co';
const ISSUER = `${SUPABASE_URL}/auth/v1`;
const USER_ID = '7d9f1c0e-3b52-4a6f-9c1d-2e8a4b6f0a11';
const env = {
  SUPABASE_URL: `${SUPABASE_URL}/`,
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test',
} as unknown as Env;

type Keys = Awaited<ReturnType<typeof generateKeyPair>>;
let es256: Keys;
let rs256: Keys;
let stranger: Keys;
let jwks: { keys: JWK[] };

beforeAll(async () => {
  es256 = await generateKeyPair('ES256', { extractable: true });
  rs256 = await generateKeyPair('RS256', { extractable: true });
  stranger = await generateKeyPair('ES256', { extractable: true });
  jwks = {
    keys: [
      { ...(await exportJWK(es256.publicKey)), kid: 'es-key', alg: 'ES256', use: 'sig' },
      { ...(await exportJWK(rs256.publicKey)), kid: 'rs-key', alg: 'RS256', use: 'sig' },
    ],
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

interface TokenOptions {
  alg?: 'ES256' | 'RS256';
  key?: Keys;
  kid?: string;
  sub?: string | null;
  iss?: string;
  aud?: string;
  expiresIn?: number | null;
  email?: string;
}

async function accessToken(options: TokenOptions = {}): Promise<string> {
  const alg = options.alg ?? 'ES256';
  const key = options.key ?? (alg === 'RS256' ? rs256 : es256);
  const now = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT({ email: options.email ?? 'runner@example.com', role: 'authenticated' })
    .setProtectedHeader({ alg, kid: options.kid ?? (alg === 'RS256' ? 'rs-key' : 'es-key'), typ: 'JWT' })
    .setIssuer(options.iss ?? ISSUER)
    .setAudience(options.aud ?? 'authenticated')
    .setIssuedAt(now - 10);
  if (options.sub !== null) jwt.setSubject(options.sub ?? USER_ID);
  if (options.expiresIn !== null) jwt.setExpirationTime(now + (options.expiresIn ?? 3600));
  return jwt.sign(key.privateKey);
}

/** HS256 token as issued by a project on the legacy JWT secret; the Worker never has that secret. */
async function legacyToken(claims: { sub?: string; iss?: string; aud?: string; exp?: number } = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ role: 'authenticated' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(claims.iss ?? ISSUER)
    .setAudience(claims.aud ?? 'authenticated')
    .setSubject(claims.sub ?? USER_ID)
    .setExpirationTime(claims.exp ?? now + 3600)
    .sign(new TextEncoder().encode('legacy-jwt-secret-known-only-to-supabase'));
}

type FetchHandler = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>;

function stubFetch(handler: FetchHandler) {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    return handler(url, init);
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

const serveJwks: FetchHandler = (url) =>
  url.pathname === '/auth/v1/.well-known/jwks.json'
    ? Response.json(jwks)
    : new Response('unexpected', { status: 500 });

describe('verifySupabaseJwt: asymmetric tokens via JWKS', () => {
  it('verifies an ES256 token against the project JWKS and caches the key set', async () => {
    const fetchMock = stubFetch(serveJwks);
    expect(await verifySupabaseJwt(await accessToken(), env)).toEqual({
      userId: USER_ID,
      email: 'runner@example.com',
    });
    expect(await verifySupabaseJwt(await accessToken({ email: 'second@example.com' }), env)).toEqual({
      userId: USER_ID,
      email: 'second@example.com',
    });
    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls.every((url) => url === `${ISSUER}/.well-known/jwks.json`)).toBe(true);
    // Later tests in this file reuse the same isolate-level cache: at most one fetch here.
    expect(urls.length).toBeLessThanOrEqual(1);
  });

  it('verifies an RS256 token', async () => {
    stubFetch(serveJwks);
    expect(await verifySupabaseJwt(await accessToken({ alg: 'RS256' }), env)).toMatchObject({ userId: USER_ID });
  });

  it('rejects a token signed by a key that is not in the JWKS', async () => {
    stubFetch(serveJwks);
    expect(await verifySupabaseJwt(await accessToken({ key: stranger }), env)).toBeNull();
    expect(await verifySupabaseJwt(await accessToken({ key: stranger, kid: 'unknown-kid' }), env)).toBeNull();
  });

  it('rejects a tampered payload', async () => {
    stubFetch(serveJwks);
    const [header, , signature] = (await accessToken()).split('.');
    const forged = btoa(
      JSON.stringify({ sub: '99999999-9999-4999-8999-999999999999', iss: ISSUER, aud: 'authenticated', exp: 9999999999 })
    ).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
    expect(await verifySupabaseJwt(`${header}.${forged}.${signature}`, env)).toBeNull();
  });

  it('rejects the wrong issuer, the wrong audience and expired tokens', async () => {
    stubFetch(serveJwks);
    expect(await verifySupabaseJwt(await accessToken({ iss: 'https://other.supabase.co/auth/v1' }), env)).toBeNull();
    expect(await verifySupabaseJwt(await accessToken({ aud: 'anon' }), env)).toBeNull();
    expect(await verifySupabaseJwt(await accessToken({ expiresIn: -60 }), env)).toBeNull();
    expect(await verifySupabaseJwt(await accessToken({ expiresIn: null }), env)).toBeNull();
  });

  it('rejects tokens without a UUID subject', async () => {
    stubFetch(serveJwks);
    expect(await verifySupabaseJwt(await accessToken({ sub: null }), env)).toBeNull();
    expect(await verifySupabaseJwt(await accessToken({ sub: 'service_role' }), env)).toBeNull();
  });

  it('rejects unsigned and malformed tokens without calling out', async () => {
    const fetchMock = stubFetch(() => new Response('nope', { status: 500 }));
    const none = `${btoa(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${btoa(JSON.stringify({ sub: USER_ID }))}.`;
    for (const token of ['', 'abc', 'a.b.c', none, 'x'.repeat(5000)]) {
      expect(await verifySupabaseJwt(token, env)).toBeNull();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns null (never throws) when the JWKS cannot be fetched or Supabase is not configured', async () => {
    const otherProject = { ...env, SUPABASE_URL: 'https://jwks-down.supabase.co' } as Env;
    stubFetch(() => {
      throw new TypeError('network down');
    });
    const token = await accessToken({ iss: 'https://jwks-down.supabase.co/auth/v1' });
    expect(await verifySupabaseJwt(token, otherProject)).toBeNull();
    expect(await verifySupabaseJwt(await accessToken(), { ...env, SUPABASE_URL: '' } as Env)).toBeNull();
  });
});

describe('verifySupabaseJwt: HS256 fallback via GET /auth/v1/user', () => {
  it('asks Auth with the publishable key and accepts the user it returns', async () => {
    const token = await legacyToken();
    const fetchMock = stubFetch((url, init) => {
      expect(url.href).toBe(`${ISSUER}/user`);
      const headers = new Headers(init?.headers);
      expect(headers.get('apikey')).toBe('sb_publishable_test');
      expect(headers.get('authorization')).toBe(`Bearer ${token}`);
      return Response.json({ id: USER_ID, aud: 'authenticated', email: 'legacy@example.com' });
    });
    expect(await verifySupabaseJwt(token, env)).toEqual({ userId: USER_ID, email: 'legacy@example.com' });
    // Cached briefly: the second check of the same token is not another round trip.
    expect(await verifySupabaseJwt(token, env)).toEqual({ userId: USER_ID, email: 'legacy@example.com' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects when Auth rejects the token', async () => {
    stubFetch(() => Response.json({ msg: 'invalid JWT' }, { status: 401 }));
    expect(await verifySupabaseJwt(await legacyToken({ exp: Math.floor(Date.now() / 1000) + 1800 }), env)).toBeNull();
  });

  it('rejects when Auth returns a different user or audience', async () => {
    const other = '99999999-9999-4999-8999-999999999999';
    stubFetch(() => Response.json({ id: other, aud: 'authenticated' }));
    expect(await verifySupabaseJwt(await legacyToken({ exp: Math.floor(Date.now() / 1000) + 1700 }), env)).toBeNull();
    stubFetch(() => Response.json({ id: USER_ID, aud: 'anon' }));
    expect(await verifySupabaseJwt(await legacyToken({ exp: Math.floor(Date.now() / 1000) + 1600 }), env)).toBeNull();
  });

  it('checks iss, aud and exp before calling Auth', async () => {
    const fetchMock = stubFetch(() => Response.json({ id: USER_ID, aud: 'authenticated' }));
    const past = Math.floor(Date.now() / 1000) - 5;
    expect(await verifySupabaseJwt(await legacyToken({ exp: past }), env)).toBeNull();
    expect(await verifySupabaseJwt(await legacyToken({ iss: 'https://other.supabase.co/auth/v1' }), env)).toBeNull();
    expect(await verifySupabaseJwt(await legacyToken({ aud: 'anon' }), env)).toBeNull();
    expect(await verifySupabaseJwt(await legacyToken({ sub: 'not-a-uuid' }), env)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('needs the publishable key', async () => {
    const fetchMock = stubFetch(() => Response.json({ id: USER_ID, aud: 'authenticated' }));
    const noKey = { ...env, SUPABASE_PUBLISHABLE_KEY: '' } as Env;
    expect(await verifySupabaseJwt(await legacyToken({ exp: Math.floor(Date.now() / 1000) + 1500 }), noKey)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns null when Auth is unreachable', async () => {
    stubFetch(() => {
      throw new TypeError('network down');
    });
    expect(await verifySupabaseJwt(await legacyToken({ exp: Math.floor(Date.now() / 1000) + 1400 }), env)).toBeNull();
  });
});

describe('getAuthedUser', () => {
  it('reads the bearer token, and is null without one', async () => {
    stubFetch(serveJwks);
    const token = await accessToken();
    const withToken = new Request('https://wayline.run/api/me/entitlements', {
      headers: { Authorization: `bearer ${token}` },
    });
    expect(await getAuthedUser(withToken, env)).toMatchObject({ userId: USER_ID });
    expect(await getAuthedUser(new Request('https://wayline.run/api/me/entitlements'), env)).toBeNull();
    const basic = new Request('https://wayline.run/x', { headers: { Authorization: `Basic ${token}` } });
    expect(await getAuthedUser(basic, env)).toBeNull();
  });
});

describe('getEntitlements', () => {
  const inAYear = new Date(Date.now() + 365 * 86_400_000).toISOString();
  const proRow = {
    tier: 'pro',
    plan_code: 'founding_999',
    status: 'active',
    renews_at: inAYear,
    ends_at: null,
    cancel_at_period_end: false,
    revoked_at: null,
  };

  it('reads the subscriptions row with the service role and applies the rule', async () => {
    const user = '10000000-0000-4000-8000-000000000001';
    const fetchMock = stubFetch((url, init) => {
      expect(url.origin + url.pathname).toBe(`${SUPABASE_URL}/rest/v1/subscriptions`);
      expect(url.searchParams.get('user_id')).toBe(`eq.${user}`);
      expect(new Headers(init?.headers).get('apikey')).toBe('service-role-test');
      return Response.json([proRow]);
    });
    expect(await getEntitlements(user, env)).toEqual({
      userId: user,
      tier: 'pro',
      isPro: true,
      planCode: 'founding_999',
      status: 'active',
      renewsAt: inAYear,
      endsAt: null,
      cancelAtPeriodEnd: false,
      savedRouteLimit: null,
    });
    // Cached for ~30 s per isolate...
    await getEntitlements(user, env);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // ...unless asked for a fresh read or invalidated (webhook in this isolate).
    await getEntitlements(user, env, { fresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    invalidateEntitlements(user);
    await getEntitlements(user, env);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('is free when the user has no row', async () => {
    const user = '10000000-0000-4000-8000-000000000002';
    stubFetch(() => Response.json([]));
    expect(await getEntitlements(user, env)).toMatchObject({ isPro: false, tier: 'free', planCode: 'free', savedRouteLimit: 10 });
  });

  it('fails closed to free on errors, and does not cache the failure', async () => {
    const user = '10000000-0000-4000-8000-000000000003';
    stubFetch(() => new Response('boom', { status: 500 }));
    expect(await getEntitlements(user, env)).toMatchObject({ isPro: false, tier: 'free' });
    expect(await lookupSubscription(user, env)).toEqual({ ok: false });
    stubFetch(() => {
      throw new TypeError('network down');
    });
    expect(await getEntitlements(user, env)).toMatchObject({ isPro: false });
    stubFetch(() => Response.json({ message: 'not an array' }));
    expect(await getEntitlements(user, env)).toMatchObject({ isPro: false });
    stubFetch(() => Response.json([proRow]));
    expect(await getEntitlements(user, env)).toMatchObject({ isPro: true });
  });

  it('is free without the service role key, and never queries for a malformed user id', async () => {
    const fetchMock = stubFetch(() => Response.json([proRow]));
    const noKey = { ...env, SUPABASE_SERVICE_ROLE_KEY: undefined } as Env;
    expect(await getEntitlements('10000000-0000-4000-8000-000000000004', noKey)).toMatchObject({ isPro: false });
    expect(await getEntitlements('1&select=*', env)).toMatchObject({ isPro: false, userId: '1&select=*' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('expires a cached subscription on time', async () => {
    const user = '10000000-0000-4000-8000-000000000005';
    vi.useFakeTimers({ now: Date.parse('2027-01-01T00:00:00Z'), toFake: ['Date'] });
    try {
      stubFetch(() =>
        Response.json([{ ...proRow, status: 'cancelled', renews_at: null, ends_at: '2027-01-01T00:00:10Z' }])
      );
      expect((await getEntitlements(user, env)).isPro).toBe(true);
      vi.setSystemTime(Date.parse('2027-01-01T00:00:11Z'));
      expect((await getEntitlements(user, env)).isPro).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('requireProUser', () => {
  const request = async (): Promise<Request> =>
    new Request('https://wayline.run/api/pro-thing', { headers: { Authorization: `Bearer ${await accessToken()}` } });

  it('401 without a valid token', async () => {
    stubFetch(serveJwks);
    const result = await requireProUser(new Request('https://wayline.run/api/pro-thing'), env);
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(401);
  });

  it('402 with code pro_required for a free user', async () => {
    invalidateEntitlements(USER_ID);
    stubFetch((url, init) => (url.pathname.startsWith('/rest/') ? Response.json([]) : serveJwks(url, init)));
    const result = await requireProUser(await request(), env);
    expect((result as Response).status).toBe(402);
    expect(await (result as Response).json()).toEqual({ error: 'Wayline Pro required', code: 'pro_required' });
  });

  it('returns the user and entitlements for a Pro user', async () => {
    invalidateEntitlements(USER_ID);
    stubFetch((url, init) =>
      url.pathname.startsWith('/rest/')
        ? Response.json([
            {
              tier: 'pro',
              plan_code: 'standard_1499',
              status: 'active',
              renews_at: new Date(Date.now() + 86_400_000).toISOString(),
              ends_at: null,
              cancel_at_period_end: false,
              revoked_at: null,
            },
          ])
        : serveJwks(url, init)
    );
    const result = await requireProUser(await request(), env);
    expect(result).not.toBeInstanceOf(Response);
    expect(result).toMatchObject({
      user: { userId: USER_ID },
      entitlements: { isPro: true, planCode: 'standard_1499' },
    });
  });
});
