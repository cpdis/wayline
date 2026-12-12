import type { Env } from '../env';
import { getAuthedUser } from '../lib/auth';
import { checkRateLimit, guardApiRequest } from '../lib/guard';
import { adminRest } from '../lib/supabaseAdmin';
import {
  exchangeCode,
  fetchActivityPage,
  revokeToken,
  STRAVA_AUTHORIZE_URL,
  STRAVA_SCOPE,
  StravaHttpError,
  type FetchLike,
  type StravaTokens,
} from './api';
import { getStravaConfig, mayConnect, userAllowed, type StravaConfig } from './config';
import { openStravaState, openStravaTokens, randomToken, safeEqual, sealStravaState, sealStravaTokens } from './crypto';
import { createStravaStore, type StravaStore } from './store';
import { getAccessToken } from './tokens';
import { handleWebhookEvent, parseWebhookEvent } from './webhook';

/**
 * Strava endpoints (Worker only), all answering 404 unless the feature is configured (config.ts):
 *
 *   GET  /api/strava/status       { connected, dataChangedAt } or { connected: false, full? };
 *                                 404 for accounts that cannot see the feature
 *   POST /api/strava/auth         { returnTo } → { url } and a sealed state cookie
 *   GET  /api/strava/callback     Strava's redirect: exchanges the code, stores the tokens
 *   POST /api/strava/disconnect   revokes at Strava and deletes the row
 *   GET  /api/strava/activities   ?page=N → one page of the caller's activities, lines only
 *   GET  /api/strava/webhook      subscription validation (hub.challenge)
 *   POST /api/strava/webhook      events: deauthorization, activity create/update/delete
 *
 * Strava rules this follows (API Policy, effective 2026-06-01):
 *   - Only tokens are stored. Activity lines pass through to the browser, which caches them for
 *     at most 7 days (6.2, 5.7). Nothing here writes Strava data to heatmap_tracks.
 *   - Data goes only to the athlete it belongs to (2.3): every data path is keyed by the caller's
 *     verified Supabase user id; there is no room, view-link or crew path.
 *   - No Strava data goes to an AI model (5.3): the public MCP server (worker/agents) has no
 *     route to any of this.
 *   - Not a paid feature (5.8): nothing here checks the plan.
 */

const PREFIX = '/api/strava/';
const STATE_COOKIE = 'wayline_strava_state';
const STATE_TTL_MS = 10 * 60_000;
const MAX_WEBHOOK_BYTES = 16 * 1024;
const MAX_PAGE = 100;
const JOB_TIMEOUT_MS = 20_000;

interface StateCookie {
  state: string;
  uid: string;
  returnTo: string;
  createdAt: number;
}

export interface StravaDeps {
  config: StravaConfig;
  store: StravaStore;
  getUserId(request: Request): Promise<string | null>;
  fetch: FetchLike;
  now(): number;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

const notFound = (): Response => json({ error: 'Not found' }, 404);
const methodNotAllowed = (allow: string): Response => json({ error: 'Method not allowed' }, 405, { Allow: allow });

/** Same rules as the Garmin returnTo: a relative path on this site, nothing else. */
export function sanitizeReturnTo(raw: unknown): string {
  if (typeof raw !== 'string') return '/';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\') || /[\r\n]/.test(trimmed)) {
    return '/';
  }
  try {
    const parsed = new URL(trimmed, 'https://wayline.run');
    if (parsed.origin !== 'https://wayline.run' || parsed.pathname.startsWith('//')) return '/';
    // Drop any strava=... left over from an earlier attempt.
    parsed.searchParams.delete('strava');
    parsed.searchParams.delete('strava_reason');
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return '/';
  }
}

function withResult(returnTo: string, result: string, reason?: string): string {
  const url = new URL(returnTo, 'https://wayline.run');
  url.searchParams.set('strava', result);
  if (reason) url.searchParams.set('strava_reason', reason);
  return `${url.pathname}${url.search}`;
}

function stateCookie(value: string, secure: boolean, maxAgeSec: number): string {
  return [
    `${STATE_COOKIE}=${value}`,
    'Path=/api/strava',
    `Max-Age=${maxAgeSec}`,
    'HttpOnly',
    ...(secure ? ['Secure'] : []),
    'SameSite=Lax',
  ].join('; ');
}

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 302, headers });
}

/** Signed in and on the allow list, or a ready-made error response. */
async function allowedUser(request: Request, deps: StravaDeps): Promise<string | Response> {
  let userId: string | null = null;
  try {
    userId = await deps.getUserId(request);
  } catch {
    userId = null;
  }
  if (!userId) return json({ error: 'Sign in required', code: 'SIGN_IN_REQUIRED' }, 401);
  // Accounts outside the allow list see the feature as absent, not forbidden.
  if (!userAllowed(deps.config, userId)) return notFound();
  return userId;
}

// --- Handlers -------------------------------------------------------------------------------------

async function handleStatus(request: Request, deps: StravaDeps): Promise<Response> {
  const user = await allowedUser(request, deps);
  if (typeof user !== 'string') return user;
  try {
    const row = await deps.store.get(user);
    if (row) return json({ connected: true, dataChangedAt: row.dataChangedAt });
    const open = await mayConnect(deps.config, user, false, () => deps.store.count());
    return json(open ? { connected: false } : { connected: false, full: true });
  } catch {
    return json({ error: 'Could not reach Wayline storage. Try again shortly.' }, 503);
  }
}

async function handleAuthStart(request: Request, deps: StravaDeps): Promise<Response> {
  const user = await allowedUser(request, deps);
  if (typeof user !== 'string') return user;
  try {
    const connected = (await deps.store.get(user)) !== null;
    if (!(await mayConnect(deps.config, user, connected, () => deps.store.count()))) {
      return json({ error: 'Strava connections are full for now.', code: 'STRAVA_FULL' }, 409);
    }
  } catch {
    return json({ error: 'Could not reach Wayline storage. Try again shortly.' }, 503);
  }
  let returnTo = '/';
  try {
    const body = (await request.json()) as { returnTo?: unknown } | null;
    returnTo = sanitizeReturnTo(body?.returnTo);
  } catch {
    // No body: back to the home page.
  }
  const state = randomToken();
  const payload: StateCookie = { state, uid: user, returnTo, createdAt: deps.now() };
  const sealed = await sealStravaState(payload, deps.config.tokenSecret);

  const url = new URL(STRAVA_AUTHORIZE_URL);
  url.searchParams.set('client_id', deps.config.clientId);
  url.searchParams.set('redirect_uri', deps.config.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('approval_prompt', 'auto');
  url.searchParams.set('scope', STRAVA_SCOPE);
  url.searchParams.set('state', state);

  const secure = new URL(request.url).protocol === 'https:';
  return json({ url: url.toString() }, 200, {
    'Set-Cookie': stateCookie(sealed, secure, Math.floor(STATE_TTL_MS / 1000)),
  });
}

/**
 * The callback is a redirect from Strava and carries no Authorization header. The connection is
 * stored on the user id inside the sealed, HttpOnly state cookie that POST /auth minted for a
 * verified JWT, and only when the `state` Strava echoes matches the one in that cookie. So a
 * Strava account can only land on the Wayline account that started the flow, in the browser that
 * started it.
 */
async function handleCallback(request: Request, deps: StravaDeps): Promise<Response> {
  const url = new URL(request.url);
  const secure = url.protocol === 'https:';
  const clear = stateCookie('', secure, 0);
  const raw = readCookie(request, STATE_COOKIE);
  const cookie = raw ? await openStravaState<StateCookie>(raw, deps.config.tokenSecret) : null;
  const returnTo = sanitizeReturnTo(cookie?.returnTo);

  const error = url.searchParams.get('error');
  if (error) return redirect(withResult(returnTo, error === 'access_denied' ? 'denied' : 'error'), [clear]);

  const code = (url.searchParams.get('code') ?? '').trim();
  const state = (url.searchParams.get('state') ?? '').trim();
  if (
    !cookie ||
    typeof cookie.state !== 'string' ||
    typeof cookie.uid !== 'string' ||
    !code ||
    code.length > 512 ||
    !state ||
    deps.now() - cookie.createdAt > STATE_TTL_MS ||
    !safeEqual(cookie.state, state)
  ) {
    return redirect(withResult(returnTo, 'error', 'invalid_state'), [clear]);
  }
  if (!userAllowed(deps.config, cookie.uid)) return redirect(withResult(returnTo, 'error', 'not_available'), [clear]);

  // The athlete can untick activity access on Strava's consent screen; without it there is nothing to draw.
  const granted = (url.searchParams.get('scope') ?? '').split(',').map((s) => s.trim());
  if (!granted.includes('activity:read') && !granted.includes('activity:read_all')) {
    return redirect(withResult(returnTo, 'error', 'scope'), [clear]);
  }

  // Check the cap again: others may have connected since this flow started.
  try {
    const connected = (await deps.store.get(cookie.uid)) !== null;
    if (!(await mayConnect(deps.config, cookie.uid, connected, () => deps.store.count()))) {
      return redirect(withResult(returnTo, 'error', 'full'), [clear]);
    }
  } catch {
    return redirect(withResult(returnTo, 'error', 'storage'), [clear]);
  }

  try {
    const tokens = await exchangeCode(deps.config, code, deps.fetch);
    if (!tokens.athleteId) return redirect(withResult(returnTo, 'error', 'token_exchange'), [clear]);
    const stored: StravaTokens = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
    };
    const sealed = await sealStravaTokens(stored, deps.config.tokenSecret, cookie.uid);
    await deps.store.put(cookie.uid, tokens.athleteId, sealed, tokens.scope ?? granted.join(','));
    return redirect(withResult(returnTo, 'connected'), [clear]);
  } catch (err) {
    const reason = err instanceof StravaHttpError ? 'token_exchange' : 'storage';
    return redirect(withResult(returnTo, 'error', reason), [clear]);
  }
}

async function handleDisconnect(request: Request, deps: StravaDeps): Promise<Response> {
  const user = await allowedUser(request, deps);
  if (typeof user !== 'string') return user;
  try {
    const row = await deps.store.get(user);
    if (row) {
      const tokens = await openStravaTokens<StravaTokens>(row.sealedTokens, deps.config.tokenSecret, user);
      if (tokens) await revokeToken(deps.config, tokens.refreshToken, deps.fetch);
      await deps.store.remove(user);
    }
    return json({ connected: false });
  } catch {
    return json({ error: 'Could not disconnect Strava. Try again shortly.' }, 503);
  }
}

async function handleActivities(request: Request, deps: StravaDeps): Promise<Response> {
  const user = await allowedUser(request, deps);
  if (typeof user !== 'string') return user;
  const pageParam = new URL(request.url).searchParams.get('page') ?? '1';
  const page = /^\d{1,3}$/.test(pageParam) ? Number(pageParam) : NaN;
  if (!Number.isInteger(page) || page < 1 || page > MAX_PAGE) return json({ error: 'Invalid page' }, 400);

  const access = await getAccessToken(deps.config, deps.store, user, deps.fetch, deps.now);
  if (access.kind === 'none') return json({ error: 'Strava is not connected.', code: 'NOT_CONNECTED' }, 409);
  if (access.kind === 'unavailable') return json({ error: 'Strava did not answer. Try again shortly.' }, 503);

  try {
    const result = await fetchActivityPage(access.accessToken, page, deps.fetch);
    return json({ ...result, dataChangedAt: access.row.dataChangedAt });
  } catch (err) {
    if (err instanceof StravaHttpError && err.status === 429) {
      return json({ error: 'Strava is busy right now. Try again in 15 minutes.', code: 'STRAVA_RATE_LIMIT' }, 503, {
        'Retry-After': '900',
      });
    }
    if (err instanceof StravaHttpError && err.status === 401) {
      return json({ error: 'Strava is not connected.', code: 'NOT_CONNECTED' }, 409);
    }
    return json({ error: 'Strava did not answer. Try again shortly.' }, 503);
  }
}

function handleWebhookValidation(request: Request, deps: StravaDeps): Response {
  const params = new URL(request.url).searchParams;
  const challenge = params.get('hub.challenge') ?? '';
  const token = params.get('hub.verify_token') ?? '';
  if (
    params.get('hub.mode') !== 'subscribe' ||
    !deps.config.verifyToken ||
    !safeEqual(token, deps.config.verifyToken) ||
    !challenge ||
    challenge.length > 256
  ) {
    return json({ error: 'Forbidden' }, 403);
  }
  return json({ 'hub.challenge': challenge });
}

/** Strava wants a 200 within 2 seconds and retries otherwise, so the work runs after the answer. */
async function handleWebhookEventRequest(request: Request, deps: StravaDeps, ctx: ExecutionContext): Promise<Response> {
  const length = Number(request.headers.get('content-length') ?? '0');
  if (length > MAX_WEBHOOK_BYTES) return json({ error: 'Too large' }, 413);
  let text: string;
  try {
    text = await request.text();
  } catch {
    return json({ ok: true });
  }
  if (text.length > MAX_WEBHOOK_BYTES) return json({ error: 'Too large' }, 413);
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Ignored below.
  }
  const event = parseWebhookEvent(body);
  if (event) {
    const job = handleWebhookEvent(event, deps).catch(() => undefined);
    ctx.waitUntil(Promise.race([job, new Promise((resolve) => setTimeout(resolve, JOB_TIMEOUT_MS))]));
  }
  return json({ ok: true });
}

// --- Entry ----------------------------------------------------------------------------------------

export function stravaDeps(env: Env, config: StravaConfig): StravaDeps {
  return {
    config,
    store: createStravaStore((path, init) => adminRest(env, path, init)),
    getUserId: async (request) => (await getAuthedUser(request, env))?.userId ?? null,
    fetch: (input, init) => fetch(input, init),
    now: Date.now,
  };
}

/** Null when the path is not a Strava path. */
export async function handleStravaRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  makeDeps: (env: Env, config: StravaConfig) => StravaDeps = stravaDeps
): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith(PREFIX)) return null;
  const action = pathname.slice(PREFIX.length).replace(/\/+$/, '');

  const config = getStravaConfig(env);
  if (!config) return notFound();
  const deps = makeDeps(env, config);
  const method = request.method;

  switch (action) {
    case 'status': {
      if (method !== 'GET') return methodNotAllowed('GET');
      const blocked = await guardApiRequest(request, 'strava-status', 60);
      return blocked ?? handleStatus(request, deps);
    }
    case 'auth': {
      if (method !== 'POST') return methodNotAllowed('POST');
      const blocked = await guardApiRequest(request, 'strava-auth', 20);
      return blocked ?? handleAuthStart(request, deps);
    }
    case 'callback': {
      if (method !== 'GET') return methodNotAllowed('GET');
      const rate = await checkRateLimit(request, 'strava-callback', 20);
      if (!rate.allowed) return json({ error: 'Too many attempts. Wait a moment.' }, 429);
      return handleCallback(request, deps);
    }
    case 'disconnect': {
      if (method !== 'POST') return methodNotAllowed('POST');
      const blocked = await guardApiRequest(request, 'strava-disconnect', 20);
      return blocked ?? handleDisconnect(request, deps);
    }
    case 'activities': {
      if (method !== 'GET') return methodNotAllowed('GET');
      const blocked = await guardApiRequest(request, 'strava-activities', 30);
      return blocked ?? handleActivities(request, deps);
    }
    case 'webhook': {
      // Strava's servers send no Origin, so checkRateLimit applies its 20/min cap for scripts. Strava
      // retries a refused event, and a handful of athletes stays far below it.
      const rate = await checkRateLimit(request, 'strava-webhook', 120);
      if (!rate.allowed) return json({ error: 'Rate limit exceeded' }, 429);
      if (method === 'GET') return handleWebhookValidation(request, deps);
      if (method === 'POST') return handleWebhookEventRequest(request, deps, ctx);
      return methodNotAllowed('GET, POST');
    }
    default:
      return notFound();
  }
}
