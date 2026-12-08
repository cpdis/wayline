import { readFileSync } from 'node:fs';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Env } from '../env';
import { invalidateEntitlements } from '../lib/auth';
import { POLAR_API_VERSION } from './polar';
import { handleBillingRequest } from './routes';
import {
  FOUNDING_PRODUCT,
  OTHER_PRODUCT,
  PERIOD_END,
  polarEvent,
  polarOrder,
  polarSubscription,
  signWebhook,
  STANDARD_PRODUCT,
  SUBSCRIPTION_ID,
  USER_ID,
  WEBHOOK_SECRET,
} from './testFixtures';

const SUPABASE_URL = 'https://billing-test.supabase.co';
const ORIGIN = 'https://wayline.run';
const POLAR_SANDBOX = 'https://sandbox-api.polar.sh';
const POLAR_PRODUCTION = 'https://api.polar.sh';

const env = {
  SUPABASE_URL,
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test',
  POLAR_ACCESS_TOKEN: 'polar_oat_test',
  POLAR_WEBHOOK_SECRET: WEBHOOK_SECRET,
  POLAR_SERVER: 'sandbox',
  POLAR_ACTIVE_PRODUCT_ID: FOUNDING_PRODUCT,
  POLAR_FOUNDING_PRODUCT_ID: FOUNDING_PRODUCT,
  POLAR_STANDARD_PRODUCT_ID: STANDARD_PRODUCT,
} as unknown as Env;

let signingKey: Awaited<ReturnType<typeof generateKeyPair>>;
let jwks: { keys: JWK[] };

beforeAll(async () => {
  signingKey = await generateKeyPair('ES256', { extractable: true });
  jwks = { keys: [{ ...(await exportJWK(signingKey.publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' }] };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  invalidateEntitlements(USER_ID);
});

async function bearer(userId = USER_ID): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ email: 'runner@example.com' })
    .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
    .setIssuer(`${SUPABASE_URL}/auth/v1`)
    .setAudience('authenticated')
    .setSubject(userId)
    .setExpirationTime(now + 600)
    .sign(signingKey.privateKey);
  return `Bearer ${token}`;
}

interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: unknown;
}

interface Backend {
  /** The subscriptions row PostgREST returns for the user (null: no row; 'error': 500). */
  subscription?: Record<string, unknown> | null | 'error';
  /** Result of rpc/apply_subscription_event, or an HTTP status to fail with. */
  rpc?: string | number;
  /** Polar handler; default answers 500 so an unexpected call fails the test's expectations. */
  polar?: (call: Call) => Response;
}

/** Stubs fetch with a fake Supabase (JWKS, PostgREST) and Polar, recording every call. */
function stubBackends(backend: Backend = {}) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      const call: Call = {
        method: init?.method ?? 'GET',
        url,
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      if (url.origin === SUPABASE_URL) {
        if (url.pathname === '/auth/v1/.well-known/jwks.json') return Response.json(jwks);
        if (url.pathname === '/rest/v1/subscriptions') {
          if (backend.subscription === 'error') return new Response('boom', { status: 500 });
          return Response.json(backend.subscription ? [backend.subscription] : []);
        }
        if (url.pathname === '/rest/v1/rpc/apply_subscription_event') {
          if (typeof backend.rpc === 'number') return new Response('{"message":"boom"}', { status: backend.rpc });
          return Response.json(backend.rpc ?? 'applied');
        }
      }
      if (url.origin === POLAR_SANDBOX || url.origin === POLAR_PRODUCTION) {
        return backend.polar ? backend.polar(call) : new Response('unexpected Polar call', { status: 500 });
      }
      return new Response('unexpected fetch', { status: 500 });
    })
  );
  const to = (origin: string, path?: string) =>
    calls.filter((c) => c.url.origin === origin && (path === undefined || c.url.pathname === path));
  return {
    calls,
    polarCalls: () => [...to(POLAR_SANDBOX), ...to(POLAR_PRODUCTION)],
    rpcCalls: () => to(SUPABASE_URL, '/rest/v1/rpc/apply_subscription_event'),
  };
}

let ipCounter = 0;
/** A browser-like request from a fresh IP, so the per-IP rate limiter never interferes. */
function appRequest(path: string, init: RequestInit & { auth?: string } = {}): Request {
  ipCounter += 1;
  const headers = new Headers(init.headers);
  headers.set('origin', ORIGIN);
  headers.set('x-forwarded-for', `203.0.113.${ipCounter % 250}`);
  if (init.auth) headers.set('authorization', init.auth);
  return new Request(`${ORIGIN}${path}`, { ...init, headers });
}

async function webhookRequest(
  payload: unknown,
  options: { id?: string; secret?: string; ageSec?: number; mutateBody?: (body: string) => string } = {}
): Promise<Request> {
  const body = JSON.stringify(payload);
  const headers = await signWebhook({
    secret: options.secret ?? WEBHOOK_SECRET,
    id: options.id ?? 'evt_test_1',
    timestampSec: Math.floor(Date.now() / 1000) - (options.ageSec ?? 0),
    body,
  });
  // No Origin header: the webhook comes from Polar's servers.
  return new Request(`${ORIGIN}/api/billing/webhook`, {
    method: 'POST',
    headers,
    body: options.mutateBody ? options.mutateBody(body) : body,
  });
}

const activeRow = {
  tier: 'pro',
  plan_code: 'founding_999',
  status: 'active',
  renews_at: new Date(Date.now() + 300 * 86_400_000).toISOString(),
  ends_at: null,
  cancel_at_period_end: false,
  revoked_at: null,
};

const polarOk = (overrides: Record<string, (call: Call) => Response> = {}) => (call: Call): Response => {
  const key = `${call.method} ${call.url.pathname}`;
  if (overrides[key]) return overrides[key](call);
  if (key === `GET /v1/subscriptions/${SUBSCRIPTION_ID}`) return Response.json(polarSubscription());
  if (key === `DELETE /v1/subscriptions/${SUBSCRIPTION_ID}`) return Response.json(polarSubscription({ status: 'canceled' }));
  if (key === 'POST /v1/checkouts/') return Response.json({ id: 'co_1', url: 'https://sandbox.polar.sh/checkout/co_1' }, { status: 201 });
  if (key === 'POST /v1/customer-sessions/') {
    return Response.json({ id: 'cs_1', token: 'tok', customer_portal_url: 'https://sandbox.polar.sh/wayline/portal?customer_session_token=tok' }, { status: 201 });
  }
  return new Response('{"error":"ResourceNotFound"}', { status: 404 });
};

describe('routing and configuration', () => {
  it('returns null for paths it does not own', async () => {
    stubBackends();
    expect(await handleBillingRequest(appRequest('/api/route'), env)).toBeNull();
    expect(await handleBillingRequest(appRequest('/api/billing'), env)).toBeNull();
    expect(await handleBillingRequest(appRequest('/api/billing/webhook/extra'), env)).toBeNull();
  });

  it.each([
    ['GET', '/api/me/entitlements'],
    ['POST', '/api/billing/checkout'],
    ['POST', '/api/billing/portal'],
    ['POST', '/api/billing/webhook'],
  ])('%s %s answers 503 billing_unconfigured until billing is configured', async (method, path) => {
    const backends = stubBackends();
    for (const missing of ['POLAR_ACCESS_TOKEN', 'POLAR_WEBHOOK_SECRET', 'POLAR_SERVER', 'SUPABASE_SERVICE_ROLE_KEY']) {
      const res = await handleBillingRequest(appRequest(path, { method }), { ...env, [missing]: '' } as Env);
      expect(res?.status).toBe(503);
      expect(await res?.json()).toEqual({ error: 'Billing is not configured', code: 'billing_unconfigured' });
      expect(res?.headers.get('cache-control')).toBe('no-store');
    }
    expect(backends.calls).toHaveLength(0);
  });

  it('rejects the wrong method', async () => {
    stubBackends();
    expect((await handleBillingRequest(appRequest('/api/me/entitlements', { method: 'POST' }), env))?.status).toBe(405);
    expect((await handleBillingRequest(appRequest('/api/billing/checkout'), env))?.status).toBe(405);
    expect((await handleBillingRequest(appRequest('/api/billing/portal'), env))?.status).toBe(405);
    expect((await handleBillingRequest(appRequest('/api/billing/webhook'), env))?.status).toBe(405);
  });

  it('applies the origin guard to the user-facing endpoints, not to the webhook', async () => {
    stubBackends({ polar: polarOk() });
    for (const [method, path] of [['GET', '/api/me/entitlements'], ['POST', '/api/billing/checkout'], ['POST', '/api/billing/portal']] as const) {
      const foreign = new Request(`${ORIGIN}${path}`, { method, headers: { origin: 'https://evil.example', authorization: await bearer() } });
      const res = await handleBillingRequest(foreign, env);
      expect(res?.status).toBe(403);
      expect(await res?.json()).toEqual({ error: 'Forbidden origin' });
    }
    const hook = await webhookRequest(polarEvent('checkout.created', {}));
    hook.headers.set('origin', 'https://evil.example');
    expect((await handleBillingRequest(hook, env))?.status).toBe(200);
  });
});

describe('GET /api/me/entitlements', () => {
  it('401 with the active offer when signed out', async () => {
    stubBackends();
    const res = await handleBillingRequest(appRequest('/api/me/entitlements'), env);
    expect(res?.status).toBe(401);
    expect(await res?.json()).toEqual({
      error: 'Sign in required',
      code: 'sign_in_required',
      activeOffer: { planCode: 'founding_999', priceUsd: 9.99, label: 'Founding Runner', interval: 'year' },
    });
  });

  it('returns the free plan for a user with no subscription', async () => {
    stubBackends({ subscription: null });
    const res = await handleBillingRequest(appRequest('/api/me/entitlements', { auth: await bearer() }), env);
    expect(res?.status).toBe(200);
    expect(await res?.json()).toEqual({
      userId: USER_ID,
      tier: 'free',
      isPro: false,
      planCode: 'free',
      status: 'inactive',
      renewsAt: null,
      endsAt: null,
      cancelAtPeriodEnd: false,
      savedRouteLimit: 10,
      currentPeriodEnd: null,
      activeOffer: { planCode: 'founding_999', priceUsd: 9.99, label: 'Founding Runner', interval: 'year' },
    });
  });

  it('returns Pro for an entitled subscription, and the Standard offer once that is active', async () => {
    stubBackends({ subscription: activeRow });
    const standardEnv = { ...env, POLAR_ACTIVE_PRODUCT_ID: STANDARD_PRODUCT } as Env;
    const res = await handleBillingRequest(appRequest('/api/me/entitlements?fresh=1', { auth: await bearer() }), standardEnv);
    expect(await res?.json()).toMatchObject({
      tier: 'pro',
      isPro: true,
      planCode: 'founding_999',
      savedRouteLimit: null,
      currentPeriodEnd: activeRow.renews_at,
      activeOffer: { planCode: 'standard_1499', priceUsd: 14.99, label: 'Wayline Pro' },
    });
  });

  it('fails closed to free when Supabase is down', async () => {
    stubBackends({ subscription: 'error' });
    const res = await handleBillingRequest(appRequest('/api/me/entitlements', { auth: await bearer() }), env);
    expect(res?.status).toBe(200);
    expect(await res?.json()).toMatchObject({ isPro: false, tier: 'free' });
  });
});

describe('POST /api/billing/checkout', () => {
  it('401 when signed out', async () => {
    const backends = stubBackends({ polar: polarOk() });
    const res = await handleBillingRequest(appRequest('/api/billing/checkout', { method: 'POST' }), env);
    expect(res?.status).toBe(401);
    expect(backends.polarCalls()).toHaveLength(0);
  });

  it('creates a checkout for the active product with our user id attached', async () => {
    const backends = stubBackends({ subscription: null, polar: polarOk() });
    const res = await handleBillingRequest(
      appRequest('/api/billing/checkout', { method: 'POST', auth: await bearer(), body: JSON.stringify({ returnPath: '/r/abc123' }) }),
      env
    );
    expect(res?.status).toBe(200);
    expect(await res?.json()).toEqual({ checkoutUrl: 'https://sandbox.polar.sh/checkout/co_1' });
    const [call] = backends.polarCalls();
    expect(call?.method).toBe('POST');
    expect(call?.url.href).toBe(`${POLAR_SANDBOX}/v1/checkouts/`);
    expect(call?.headers.get('authorization')).toBe('Bearer polar_oat_test');
    expect(call?.headers.get('polar-version')).toBe(POLAR_API_VERSION);
    expect(call?.body).toEqual({
      products: [FOUNDING_PRODUCT],
      external_customer_id: USER_ID,
      customer_email: 'runner@example.com',
      metadata: { user_id: USER_ID },
      success_url: `${ORIGIN}/r/abc123?checkout=success&checkout_id={CHECKOUT_ID}`,
      return_url: `${ORIGIN}/r/abc123`,
    });
  });

  it('only returns to the app root or a room, never to a client-supplied URL', async () => {
    for (const returnPath of ['https://evil.example/', '//evil.example', '/r/../../x', '/privacy', 42, '/r/a b']) {
      const backends = stubBackends({ subscription: null, polar: polarOk() });
      await handleBillingRequest(
        appRequest('/api/billing/checkout', { method: 'POST', auth: await bearer(), body: JSON.stringify({ returnPath }) }),
        env
      );
      expect(backends.polarCalls()[0]?.body).toMatchObject({
        success_url: `${ORIGIN}/?checkout=success&checkout_id={CHECKOUT_ID}`,
        return_url: `${ORIGIN}/`,
      });
    }
  });

  it('uses the Standard product once POLAR_ACTIVE_PRODUCT_ID points at it', async () => {
    const backends = stubBackends({ subscription: null, polar: polarOk() });
    await handleBillingRequest(
      appRequest('/api/billing/checkout', { method: 'POST', auth: await bearer() }),
      { ...env, POLAR_ACTIVE_PRODUCT_ID: STANDARD_PRODUCT } as Env
    );
    expect(backends.polarCalls()[0]?.body).toMatchObject({ products: [STANDARD_PRODUCT] });
  });

  it('returns the portal instead of a second checkout when already entitled (A5.5)', async () => {
    for (const subscription of [
      activeRow,
      { ...activeRow, status: 'cancelled', renews_at: null, ends_at: new Date(Date.now() + 86_400_000).toISOString(), cancel_at_period_end: true },
    ]) {
      const backends = stubBackends({ subscription, polar: polarOk() });
      const res = await handleBillingRequest(appRequest('/api/billing/checkout', { method: 'POST', auth: await bearer() }), env);
      expect(await res?.json()).toEqual({
        portalUrl: 'https://sandbox.polar.sh/wayline/portal?customer_session_token=tok',
        alreadySubscribed: true,
      });
      expect(backends.polarCalls().map((c) => c.url.pathname)).toEqual(['/v1/customer-sessions/']);
    }
  });

  it('409 already_subscribed when entitled and the portal cannot be opened', async () => {
    stubBackends({ subscription: activeRow, polar: () => new Response('{}', { status: 500 }) });
    const res = await handleBillingRequest(appRequest('/api/billing/checkout', { method: 'POST', auth: await bearer() }), env);
    expect(res?.status).toBe(409);
    expect(await res?.json()).toMatchObject({ code: 'already_subscribed' });
  });

  it('lets a lapsed subscriber check out again', async () => {
    const backends = stubBackends({
      subscription: { ...activeRow, status: 'expired', renews_at: null, ends_at: new Date(Date.now() - 86_400_000).toISOString() },
      polar: polarOk(),
    });
    const res = await handleBillingRequest(appRequest('/api/billing/checkout', { method: 'POST', auth: await bearer() }), env);
    expect(await res?.json()).toEqual({ checkoutUrl: 'https://sandbox.polar.sh/checkout/co_1' });
    expect(backends.polarCalls()).toHaveLength(1);
  });

  it('refuses to start a checkout when the current plan cannot be read (no double charge)', async () => {
    const backends = stubBackends({ subscription: 'error', polar: polarOk() });
    const res = await handleBillingRequest(appRequest('/api/billing/checkout', { method: 'POST', auth: await bearer() }), env);
    expect(res?.status).toBe(503);
    expect(backends.polarCalls()).toHaveLength(0);
  });

  it('502 without leaking provider details when Polar fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    stubBackends({
      subscription: null,
      polar: () => Response.json({ error: 'Unauthorized', detail: 'token polar_oat_test is invalid' }, { status: 401 }),
    });
    const res = await handleBillingRequest(appRequest('/api/billing/checkout', { method: 'POST', auth: await bearer() }), env);
    expect(res?.status).toBe(502);
    expect(JSON.stringify(await res?.json())).not.toContain('polar_oat');
  });
});

describe('POST /api/billing/portal', () => {
  it('401 when signed out', async () => {
    stubBackends({ polar: polarOk() });
    expect((await handleBillingRequest(appRequest('/api/billing/portal', { method: 'POST' }), env))?.status).toBe(401);
  });

  it('creates a customer session by external customer id and returns its URL', async () => {
    const backends = stubBackends({ polar: polarOk() });
    const res = await handleBillingRequest(appRequest('/api/billing/portal', { method: 'POST', auth: await bearer() }), env);
    expect(await res?.json()).toEqual({ portalUrl: 'https://sandbox.polar.sh/wayline/portal?customer_session_token=tok' });
    const [call] = backends.polarCalls();
    expect(call?.url.href).toBe(`${POLAR_SANDBOX}/v1/customer-sessions/`);
    expect(call?.body).toEqual({ external_customer_id: USER_ID, return_url: `${ORIGIN}/` });
  });

  it('404 no_customer for a user Polar has never seen', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    stubBackends({ polar: () => Response.json({ error: 'ResourceNotFound' }, { status: 404 }) });
    const res = await handleBillingRequest(appRequest('/api/billing/portal', { method: 'POST', auth: await bearer() }), env);
    expect(res?.status).toBe(404);
    expect(await res?.json()).toMatchObject({ code: 'no_customer' });
  });
});

describe('POST /api/billing/webhook', () => {
  it('applies a subscription event through apply_subscription_event, keyed by webhook-id', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const backends = stubBackends({ polar: polarOk() });
    const res = await handleBillingRequest(
      await webhookRequest(polarEvent('subscription.active', polarSubscription()), { id: 'evt_abc' }),
      env
    );
    expect(res?.status).toBe(200);
    expect(await res?.json()).toEqual({ received: true, result: 'applied' });

    // Confirmed against the configured environment before granting.
    expect(backends.polarCalls().map((c) => `${c.method} ${c.url.href}`)).toEqual([
      `GET ${POLAR_SANDBOX}/v1/subscriptions/${SUBSCRIPTION_ID}`,
    ]);
    const [rpc] = backends.rpcCalls();
    expect(rpc?.headers.get('apikey')).toBe('service-role-test');
    expect(rpc?.body).toEqual({
      p_event_id: 'evt_abc',
      p_event_type: 'subscription.active',
      p_user_id: USER_ID,
      p_provider: 'polar',
      p_provider_subscription_id: SUBSCRIPTION_ID,
      p_provider_customer_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      p_provider_product_id: FOUNDING_PRODUCT,
      p_plan_code: 'founding_999',
      p_status: 'active',
      p_renews_at: new Date(PERIOD_END).toISOString(),
      p_ends_at: null,
      p_cancel_at_period_end: false,
      p_provider_updated_at: new Date('2026-12-08T03:00:06Z').toISOString(),
      p_revoke: false,
    });
  });

  it('sends exactly the parameters public.apply_subscription_event declares (PostgREST matches by name)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const migration = readFileSync(
      new URL('../../supabase/migrations/20261208090100_subscriptions_billing.sql', import.meta.url),
      'utf8'
    );
    const signature = /create or replace function public\.apply_subscription_event\(([^)]*)\)\s*returns text/.exec(migration)?.[1];
    const declared = [...(signature ?? '').matchAll(/^\s*(p_[a-z_]+)\s/gm)].map((m) => m[1]);
    expect(declared.length).toBe(14);

    const backends = stubBackends({ polar: polarOk(), rpc: 'revoked' });
    await handleBillingRequest(await webhookRequest(polarEvent('subscription.active', polarSubscription())), env);
    await handleBillingRequest(await webhookRequest(polarEvent('order.refunded', polarOrder())), env);
    const [grant, refund] = backends.rpcCalls();
    expect(Object.keys(grant?.body as object).sort()).toEqual([...declared].sort());
    expect(Object.keys(refund?.body as object).sort()).toEqual([...declared].sort());
  });

  it('reports what the database did (duplicate, stale, other_subscription) with 200', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const result of ['duplicate', 'stale', 'other_subscription', 'unknown_user']) {
      stubBackends({ polar: polarOk(), rpc: result });
      const res = await handleBillingRequest(await webhookRequest(polarEvent('subscription.updated', polarSubscription())), env);
      expect(res?.status).toBe(200);
      expect(await res?.json()).toEqual({ received: true, result });
    }
  });

  it('does not ask Polar before recording an event that grants nothing', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const backends = stubBackends();
    const revoked = polarSubscription({ status: 'canceled', ended_at: '2027-01-01T00:00:00Z' });
    const res = await handleBillingRequest(await webhookRequest(polarEvent('subscription.revoked', revoked)), env);
    expect(res?.status).toBe(200);
    expect(backends.polarCalls()).toHaveLength(0);
    expect(backends.rpcCalls()[0]?.body).toMatchObject({ p_status: 'expired', p_renews_at: null, p_revoke: false });
  });

  it('403 for a wrong secret, a tampered body and a stale timestamp, touching nothing', async () => {
    const backends = stubBackends({ polar: polarOk() });
    const payload = polarEvent('subscription.active', polarSubscription());

    const wrongSecret = await webhookRequest(payload, { secret: `whsec_${btoa('someone-elses-secret')}` });
    const res1 = await handleBillingRequest(wrongSecret, env);
    expect(res1?.status).toBe(403);
    expect(await res1?.json()).toEqual({ error: 'Invalid webhook signature', code: 'bad_signature' });

    const tampered = await webhookRequest(payload, { mutateBody: (body) => body.replace(USER_ID, '99999999-9999-4999-8999-999999999999') });
    expect((await handleBillingRequest(tampered, env))?.status).toBe(403);

    const stale = await webhookRequest(payload, { ageSec: 6 * 60 });
    const res3 = await handleBillingRequest(stale, env);
    expect(res3?.status).toBe(403);
    expect(await res3?.json()).toMatchObject({ code: 'stale_timestamp' });

    const unsigned = new Request(`${ORIGIN}/api/billing/webhook`, { method: 'POST', body: JSON.stringify(payload) });
    const res4 = await handleBillingRequest(unsigned, env);
    expect(res4?.status).toBe(403);
    expect(await res4?.json()).toMatchObject({ code: 'missing_headers' });

    expect(backends.calls).toHaveLength(0);
  });

  it('rejects sandbox events when POLAR_SERVER is production', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // A sandbox subscription does not exist in production: the production API answers 404.
    const backends = stubBackends({
      polar: (call) =>
        call.url.origin === POLAR_PRODUCTION
          ? Response.json({ error: 'ResourceNotFound', detail: 'Not found' }, { status: 404 })
          : Response.json(polarSubscription()),
    });
    const production = { ...env, POLAR_SERVER: 'production' } as Env;
    const res = await handleBillingRequest(await webhookRequest(polarEvent('subscription.active', polarSubscription())), production);
    expect(res?.status).toBe(403);
    expect(await res?.json()).toMatchObject({ code: 'wrong_environment' });
    expect(backends.polarCalls().map((c) => c.url.origin)).toEqual([POLAR_PRODUCTION]);
    expect(backends.rpcCalls()).toHaveLength(0);
  });

  it('rejects a grant when the confirmed subscription is for another user or product', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const confirmed of [
      polarSubscription({ metadata: { user_id: '99999999-9999-4999-8999-999999999999' }, customer: { external_id: null } }),
      polarSubscription({ product_id: OTHER_PRODUCT }),
      polarSubscription({ id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }),
    ]) {
      const backends = stubBackends({ polar: () => Response.json(confirmed) });
      const res = await handleBillingRequest(await webhookRequest(polarEvent('subscription.active', polarSubscription())), env);
      expect(res?.status).toBe(403);
      expect(backends.rpcCalls()).toHaveLength(0);
    }
  });

  it('asks for a retry (502) when Polar cannot confirm, and (500) when the database call fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const down = stubBackends({ polar: () => new Response('{}', { status: 503 }) });
    const res1 = await handleBillingRequest(await webhookRequest(polarEvent('subscription.active', polarSubscription())), env);
    expect(res1?.status).toBe(502);
    expect(down.rpcCalls()).toHaveLength(0);

    stubBackends({ polar: polarOk(), rpc: 500 });
    const res2 = await handleBillingRequest(await webhookRequest(polarEvent('subscription.active', polarSubscription())), env);
    expect(res2?.status).toBe(500);
  });

  it('ignores products outside the allow-list with 200', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const backends = stubBackends({ polar: polarOk() });
    const res = await handleBillingRequest(
      await webhookRequest(polarEvent('subscription.active', polarSubscription({ product_id: OTHER_PRODUCT }))),
      env
    );
    expect(res?.status).toBe(200);
    expect(await res?.json()).toEqual({ received: true, result: 'ignored', reason: 'product_not_allowed' });
    expect(backends.calls).toHaveLength(0);
  });

  it('acknowledges unknown events with 200 and ignores them', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const backends = stubBackends();
    for (const type of ['checkout.updated', 'order.paid', 'customer.state_changed', 'benefit_grant.created', 'brand.new_event']) {
      const res = await handleBillingRequest(await webhookRequest(polarEvent(type, { id: 'x' })), env);
      expect(res?.status).toBe(200);
      expect(await res?.json()).toEqual({ received: true, result: 'ignored', reason: 'unhandled_type' });
    }
    expect(backends.calls).toHaveLength(0);
  });

  it('a full refund ends the subscription at Polar, then revokes access', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const backends = stubBackends({ polar: polarOk(), rpc: 'revoked' });
    const res = await handleBillingRequest(await webhookRequest(polarEvent('order.refunded', polarOrder()), { id: 'evt_refund' }), env);
    expect(res?.status).toBe(200);
    expect(await res?.json()).toEqual({ received: true, result: 'revoked' });
    expect(backends.polarCalls().map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      `DELETE /v1/subscriptions/${SUBSCRIPTION_ID}`,
    ]);
    expect(backends.rpcCalls()[0]?.body).toMatchObject({
      p_event_id: 'evt_refund',
      p_event_type: 'order.refunded',
      p_user_id: USER_ID,
      p_provider_subscription_id: SUBSCRIPTION_ID,
      p_revoke: true,
    });
  });

  it('treats "already revoked" as done, but not a 403 for a missing scope', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const already = stubBackends({
      rpc: 'revoked',
      polar: () => Response.json({ error: 'AlreadyCanceledSubscription', detail: 'already revoked' }, { status: 403 }),
    });
    expect((await handleBillingRequest(await webhookRequest(polarEvent('order.refunded', polarOrder())), env))?.status).toBe(200);
    expect(already.rpcCalls()).toHaveLength(1);

    const forbidden = stubBackends({
      polar: () => Response.json({ error: 'insufficient_scope' }, { status: 403 }),
    });
    expect((await handleBillingRequest(await webhookRequest(polarEvent('order.refunded', polarOrder())), env))?.status).toBe(502);
    expect(forbidden.rpcCalls()).toHaveLength(0);
  });

  it('a partial refund changes nothing', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const backends = stubBackends({ polar: polarOk() });
    const res = await handleBillingRequest(
      await webhookRequest(polarEvent('order.refunded', polarOrder({ status: 'partially_refunded' }))),
      env
    );
    expect(await res?.json()).toEqual({ received: true, result: 'ignored', reason: 'partial_refund' });
    expect(backends.calls).toHaveLength(0);
  });

  it('400 for a correctly signed body that is not JSON, 413 for an oversized one', async () => {
    stubBackends();
    const headers = await signWebhook({ secret: WEBHOOK_SECRET, id: 'evt_txt', timestampSec: Math.floor(Date.now() / 1000), body: 'not json' });
    const res = await handleBillingRequest(new Request(`${ORIGIN}/api/billing/webhook`, { method: 'POST', headers, body: 'not json' }), env);
    expect(res?.status).toBe(400);

    const huge = 'x'.repeat(600 * 1024);
    const big = new Request(`${ORIGIN}/api/billing/webhook`, { method: 'POST', body: huge });
    expect((await handleBillingRequest(big, env))?.status).toBe(413);
  });
});
