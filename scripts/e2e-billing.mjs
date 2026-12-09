#!/usr/bin/env node
/**
 * Smoke test of the billing and entitlement endpoints against a local `wrangler dev`.
 *
 *   node scripts/e2e-billing.mjs
 *
 * Runs the Worker twice on free ports: once with no billing vars (every endpoint must answer
 * 503) and once configured against a fake Supabase (JWKS, PostgREST) and a fake Polar, both on
 * loopback. Talks to nothing but localhost: POLAR_API_URL points the Worker at the fake Polar.
 * The fake PostgREST emulates only the outcome codes of public.apply_subscription_event(); the
 * SQL itself is tested by supabase/tests/run.sh.
 */
import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8787 + Math.floor(Math.random() * 1000);
const FAKE_PORT = PORT + 1000;
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = `http://localhost:${PORT}`;
const FAKE = `http://127.0.0.1:${FAKE_PORT}`;

const USER_ID = randomUUID();
const FOUNDING = randomUUID();
const STANDARD = randomUUID();
const SUBSCRIPTION_ID = randomUUID();
const WEBHOOK_SECRET = `whsec_${Buffer.from('e2e-billing-signing-key').toString('base64')}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
const failures = [];

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ok    ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// --- Fake Supabase + Polar ---------------------------------------------------------------------------

const state = {
  /** user_id → subscriptions row */
  subscriptions: new Map(),
  events: new Set(),
  rpcCalls: [],
  polarCalls: [],
  /** Subscriptions that exist in "this Polar environment". */
  polarSubscriptions: new Map(),
  polarCustomers: new Set(),
};

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => resolve(data ? JSON.parse(data) : undefined));
  });
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function polarSubscription(overrides = {}) {
  return {
    id: SUBSCRIPTION_ID,
    created_at: new Date().toISOString(),
    modified_at: new Date().toISOString(),
    status: 'active',
    current_period_start: new Date().toISOString(),
    current_period_end: new Date(Date.now() + 365 * 86_400_000).toISOString(),
    trial_end: null,
    cancel_at_period_end: false,
    ends_at: null,
    ended_at: null,
    past_due_at: null,
    customer_id: 'cus_e2e',
    product_id: FOUNDING,
    metadata: { user_id: USER_ID },
    customer: { id: 'cus_e2e', external_id: USER_ID, email: 'runner@example.com' },
    ...overrides,
  };
}

async function startFakes(jwks) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, FAKE);
    const body = await readBody(req);

    // Supabase Auth + PostgREST
    if (url.pathname === '/auth/v1/.well-known/jwks.json') return send(res, 200, jwks);
    if (url.pathname.startsWith('/rest/v1/')) {
      if (req.headers.apikey !== 'e2e-service-role') return send(res, 401, { message: 'bad key' });
      if (url.pathname === '/rest/v1/subscriptions') {
        const userId = (url.searchParams.get('user_id') ?? '').replace(/^eq\./, '');
        const row = state.subscriptions.get(userId);
        return send(res, 200, row ? [row] : []);
      }
      if (url.pathname === '/rest/v1/rpc/apply_subscription_event') {
        state.rpcCalls.push(body);
        if (state.events.has(body.p_event_id)) return send(res, 200, 'duplicate');
        state.events.add(body.p_event_id);
        if (body.p_revoke) {
          const row = state.subscriptions.get(body.p_user_id);
          if (!row) return send(res, 200, 'no_subscription');
          row.revoked_at = new Date().toISOString();
          return send(res, 200, 'revoked');
        }
        state.subscriptions.set(body.p_user_id, {
          tier: 'pro',
          plan_code: body.p_plan_code,
          status: body.p_status,
          renews_at: body.p_renews_at,
          ends_at: body.p_ends_at,
          cancel_at_period_end: body.p_cancel_at_period_end,
          revoked_at: null,
        });
        return send(res, 200, 'applied');
      }
    }

    // Polar
    if (url.pathname.startsWith('/v1/')) {
      state.polarCalls.push({ method: req.method, path: url.pathname, headers: req.headers, body });
      if (req.headers.authorization !== 'Bearer polar_oat_e2e') return send(res, 401, { error: 'Unauthorized' });
      if (req.method === 'POST' && url.pathname === '/v1/checkouts/') {
        return send(res, 201, { id: 'co_e2e', url: 'https://sandbox.polar.sh/checkout/co_e2e' });
      }
      if (req.method === 'POST' && url.pathname === '/v1/customer-sessions/') {
        if (!state.polarCustomers.has(body.external_customer_id)) return send(res, 404, { error: 'ResourceNotFound' });
        return send(res, 201, { customer_portal_url: 'https://sandbox.polar.sh/wayline/portal?customer_session_token=e2e' });
      }
      const match = /^\/v1\/subscriptions\/([^/]+)$/.exec(url.pathname);
      if (match) {
        const subscription = state.polarSubscriptions.get(match[1]);
        if (!subscription) return send(res, 404, { error: 'ResourceNotFound' });
        if (req.method === 'DELETE') subscription.status = 'canceled';
        return send(res, 200, subscription);
      }
    }
    send(res, 404, { error: 'not found' });
  });
  await new Promise((resolve) => server.listen(FAKE_PORT, '127.0.0.1', resolve));
  return server;
}

// --- Worker ------------------------------------------------------------------------------------------

async function startWorker(vars) {
  const persistDir = mkdtempSync(path.join(tmpdir(), 'wayline-billing-e2e-'));
  if (!existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
    writeFileSync(path.join(ROOT, 'dist', 'index.html'), '<!doctype html><title>Wayline</title>');
  }
  const args = ['wrangler', 'dev', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', persistDir];
  for (const [key, value] of Object.entries(vars)) args.push('--var', `${key}:${value}`);
  const child = spawn('npx', args, {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
  });
  let log = '';
  child.stdout.on('data', (chunk) => (log += chunk));
  child.stderr.on('data', (chunk) => (log += chunk));

  const stop = async () => {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      // already gone
    }
    await sleep(1500);
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // already gone
    }
    rmSync(persistDir, { recursive: true, force: true });
  };

  for (let i = 0; i < 120; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/liveblocks-auth`);
      if (res.status === 410) return { stop, log: () => log };
    } catch {
      // not up yet
    }
    await sleep(500);
  }
  await stop();
  throw new Error(`wrangler dev did not start:\n${log.slice(-2000)}`);
}

// --- Requests ----------------------------------------------------------------------------------------

async function call(method, pathname, { token, body, origin = ORIGIN, headers = {} } = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      ...(origin ? { Origin: origin } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    // not JSON
  }
  return { status: res.status, json };
}

function webhook(payload, { id = `evt_${randomUUID()}`, secret = WEBHOOK_SECRET, tamper = false } = {}) {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
  return call('POST', '/api/billing/webhook', {
    origin: null,
    body: tamper ? body.replace(USER_ID, randomUUID()) : body,
    headers: { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}` },
  });
}

const ENDPOINTS = [
  ['GET', '/api/me/entitlements'],
  ['POST', '/api/billing/checkout'],
  ['POST', '/api/billing/portal'],
  ['POST', '/api/billing/webhook'],
];

async function unconfiguredRun() {
  console.log('\nUnconfigured Worker');
  const worker = await startWorker({});
  try {
    for (const [method, pathname] of ENDPOINTS) {
      const res = await call(method, pathname);
      check(
        `${method} ${pathname} → 503 billing_unconfigured`,
        res.status === 503 && res.json?.code === 'billing_unconfigured',
        `${res.status} ${JSON.stringify(res.json)}`
      );
    }
    const other = await call('GET', '/api/billing/nope');
    check('unknown billing path → 404', other.status === 404, String(other.status));
  } finally {
    await worker.stop();
  }
}

async function configuredRun(token) {
  console.log('\nConfigured Worker (fake Supabase + fake Polar on loopback)');
  const worker = await startWorker({
    SUPABASE_URL: FAKE,
    SUPABASE_PUBLISHABLE_KEY: 'e2e-publishable',
    SUPABASE_SERVICE_ROLE_KEY: 'e2e-service-role',
    POLAR_ACCESS_TOKEN: 'polar_oat_e2e',
    POLAR_WEBHOOK_SECRET: WEBHOOK_SECRET,
    POLAR_SERVER: 'sandbox',
    POLAR_API_URL: FAKE,
    POLAR_ACTIVE_PRODUCT_ID: FOUNDING,
    POLAR_FOUNDING_PRODUCT_ID: FOUNDING,
    POLAR_STANDARD_PRODUCT_ID: STANDARD,
  });
  try {
    let res = await call('GET', '/api/me/entitlements');
    check(
      'entitlements signed out → 401 with the active offer',
      res.status === 401 && res.json?.activeOffer?.label === 'Founding Runner' && res.json.activeOffer.priceUsd === 9.99,
      `${res.status} ${JSON.stringify(res.json)}`
    );
    res = await call('GET', '/api/me/entitlements', { token: 'not.a.jwt' });
    check('entitlements with a bad token → 401', res.status === 401, String(res.status));
    res = await call('GET', '/api/me/entitlements', { token, origin: 'https://evil.example' });
    check('entitlements from a foreign origin → 403', res.status === 403, String(res.status));

    res = await call('GET', '/api/me/entitlements', { token });
    check(
      'entitlements signed in → free, limit 10',
      res.status === 200 && res.json?.userId === USER_ID && res.json.isPro === false && res.json.savedRouteLimit === 10,
      `${res.status} ${JSON.stringify(res.json)}`
    );

    res = await call('POST', '/api/billing/checkout');
    check('checkout signed out → 401', res.status === 401, String(res.status));
    res = await call('POST', '/api/billing/checkout', { token, body: { returnPath: '/r/smoke-room' } });
    const checkoutCall = state.polarCalls.findLast((c) => c.path === '/v1/checkouts/');
    check('checkout → checkoutUrl', res.status === 200 && res.json?.checkoutUrl === 'https://sandbox.polar.sh/checkout/co_e2e', `${res.status} ${JSON.stringify(res.json)}`);
    check(
      'checkout sent the active product, our user id and the return URLs to Polar',
      checkoutCall?.body?.products?.[0] === FOUNDING &&
        checkoutCall.body.external_customer_id === USER_ID &&
        checkoutCall.body.metadata?.user_id === USER_ID &&
        checkoutCall.body.customer_email === 'runner@example.com' &&
        checkoutCall.body.success_url === `${BASE}/r/smoke-room?checkout=success&checkout_id={CHECKOUT_ID}` &&
        checkoutCall.headers['polar-version'] === '2026-10',
      JSON.stringify(checkoutCall?.body)
    );

    res = await call('POST', '/api/billing/portal', { token });
    check('portal before any purchase → 404 no_customer', res.status === 404 && res.json?.code === 'no_customer', `${res.status} ${JSON.stringify(res.json)}`);

    // The customer pays: Polar now knows the customer and the subscription, and sends webhooks.
    state.polarCustomers.add(USER_ID);
    state.polarSubscriptions.set(SUBSCRIPTION_ID, polarSubscription());
    const active = { type: 'subscription.active', timestamp: new Date().toISOString(), data: polarSubscription() };

    res = await webhook(active, { secret: `whsec_${Buffer.from('wrong-secret').toString('base64')}` });
    check('webhook with the wrong secret → 403', res.status === 403 && res.json?.code === 'bad_signature', `${res.status} ${JSON.stringify(res.json)}`);
    res = await webhook(active, { tamper: true });
    check('webhook with a tampered body → 403', res.status === 403, String(res.status));
    res = await call('POST', '/api/billing/webhook', { origin: null, body: active });
    check('unsigned webhook → 403', res.status === 403 && res.json?.code === 'missing_headers', `${res.status} ${JSON.stringify(res.json)}`);
    check('rejected webhooks reached neither Polar nor the database', state.rpcCalls.length === 0);

    res = await webhook(active, { id: 'evt_smoke_active' });
    check('signed subscription.active → 200 applied', res.status === 200 && res.json?.result === 'applied', `${res.status} ${JSON.stringify(res.json)}`);
    const rpc = state.rpcCalls.at(-1);
    check(
      'apply_subscription_event got the mapped row',
      rpc?.p_event_id === 'evt_smoke_active' && rpc.p_user_id === USER_ID && rpc.p_plan_code === 'founding_999' &&
        rpc.p_status === 'active' && rpc.p_provider_subscription_id === SUBSCRIPTION_ID && rpc.p_revoke === false,
      JSON.stringify(rpc)
    );
    res = await webhook(active, { id: 'evt_smoke_active' });
    check('same webhook-id again → 200 duplicate', res.status === 200 && res.json?.result === 'duplicate', `${res.status} ${JSON.stringify(res.json)}`);

    res = await call('GET', '/api/me/entitlements?fresh=1', { token });
    check(
      'entitlements after the webhook → Pro, unlimited',
      res.status === 200 && res.json?.isPro === true && res.json.tier === 'pro' && res.json.planCode === 'founding_999' && res.json.savedRouteLimit === null,
      `${res.status} ${JSON.stringify(res.json)}`
    );

    res = await call('POST', '/api/billing/checkout', { token });
    check('checkout while subscribed → the portal, not a second checkout', res.status === 200 && res.json?.alreadySubscribed === true && Boolean(res.json.portalUrl), `${res.status} ${JSON.stringify(res.json)}`);
    res = await call('POST', '/api/billing/portal', { token });
    check('portal → portalUrl', res.status === 200 && String(res.json?.portalUrl).includes('/portal?customer_session_token='), `${res.status} ${JSON.stringify(res.json)}`);

    res = await webhook({ type: 'customer.state_changed', timestamp: new Date().toISOString(), data: { id: 'cus_e2e' } });
    check('unknown event → 200 ignored', res.status === 200 && res.json?.result === 'ignored', `${res.status} ${JSON.stringify(res.json)}`);
    res = await webhook({ type: 'subscription.active', timestamp: new Date().toISOString(), data: polarSubscription({ product_id: randomUUID() }) });
    check('product outside the allow-list → 200 ignored', res.status === 200 && res.json?.reason === 'product_not_allowed', `${res.status} ${JSON.stringify(res.json)}`);

    const before = state.rpcCalls.length;
    res = await webhook({ type: 'subscription.active', timestamp: new Date().toISOString(), data: polarSubscription({ id: randomUUID() }) });
    check(
      'subscription unknown to the configured Polar environment → 403 wrong_environment, not applied',
      res.status === 403 && res.json?.code === 'wrong_environment' && state.rpcCalls.length === before,
      `${res.status} ${JSON.stringify(res.json)}`
    );

    res = await webhook({
      type: 'order.refunded',
      timestamp: new Date().toISOString(),
      data: { id: 'ord_e2e', status: 'refunded', subscription_id: SUBSCRIPTION_ID, product_id: FOUNDING, metadata: { user_id: USER_ID }, customer: { external_id: USER_ID } },
    });
    check('full refund → 200 revoked', res.status === 200 && res.json?.result === 'revoked', `${res.status} ${JSON.stringify(res.json)}`);
    check('refund ended the subscription at Polar', state.polarCalls.some((c) => c.method === 'DELETE' && c.path === `/v1/subscriptions/${SUBSCRIPTION_ID}`));
    res = await call('GET', '/api/me/entitlements?fresh=1', { token });
    check('entitlements after the refund → free again', res.status === 200 && res.json?.isPro === false && res.json.status === 'expired', `${res.status} ${JSON.stringify(res.json)}`);
  } finally {
    await worker.stop();
  }
}

const keys = await generateKeyPair('ES256', { extractable: true });
const jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'e2e', alg: 'ES256', use: 'sig' }] };
const token = await new SignJWT({ email: 'runner@example.com', role: 'authenticated' })
  .setProtectedHeader({ alg: 'ES256', kid: 'e2e' })
  .setIssuer(`${FAKE}/auth/v1`)
  .setAudience('authenticated')
  .setSubject(USER_ID)
  .setExpirationTime('10m')
  .sign(keys.privateKey);

const fakes = await startFakes(jwks);
try {
  await unconfiguredRun();
  await configuredRun(token);
} finally {
  fakes.close();
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  for (const name of failures) console.log(`  - ${name}`);
  process.exit(1);
}
