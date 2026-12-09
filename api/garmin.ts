import {
  clearCookie,
  decryptCookiePayload,
  encryptCookiePayload,
  generateOAuthState,
  generatePkcePair,
  parseCookies,
  sanitizeReturnTo,
  serializeCookie,
  timingSafeStringEqual,
} from './_garminCrypto.js';
import {
  createConnection,
  getGarminAccountPlatform,
  isAccountPointer,
  loadConnection,
  permissionsFor,
  refreshConnection,
  swapTokens,
  type AccountConnection,
  type AccountPointer,
  type GarminAccountPlan,
  type GarminAccountPlatform,
  type GarminTokens,
  waitForNewerConnection,
} from './_garminAccount.js';
import { checkRateLimit, guardApiRequest } from './_guard.js';

const GARMIN_AUTHORIZE_URL = 'https://connect.garmin.com/oauth2Confirm';
const GARMIN_TOKEN_URL = 'https://diauth.garmin.com/di-oauth2-service/oauth/token';
const GARMIN_USER_ID_URL = 'https://apis.garmin.com/partner-gateway/rest/user/id';
const GARMIN_PERMISSIONS_URL = 'https://apis.garmin.com/partner-gateway/rest/user/permissions';
const GARMIN_DEREGISTER_URL = 'https://apis.garmin.com/partner-gateway/rest/user/registration';
const GARMIN_CREATE_COURSE_URL = 'https://apis.garmin.com/training-api/courses/v1/course';

const PKCE_COOKIE_NAME = 'wayline_garmin_pkce';
const SESSION_COOKIE_NAME = 'wayline_garmin_session';
const PKCE_TTL_MS = 10 * 60_000;
const REFRESH_LEAD_MS = 600_000; // Garmin OAuth2 spec recommends >= 600s before expiry
const DEFAULT_REFRESH_TTL_SEC = 7_775_998; // ~90 days
const UPSTREAM_TIMEOUT_MS = 12_000;
const MAX_COURSE_BODY_BYTES = 2_500_000;
const MAX_GEO_POINTS = 10_000;

const ALLOWED_ACTIVITY_TYPES = new Set([
  'RUNNING',
  'HIKING',
  'OTHER',
  'MOUNTAIN_BIKING',
  'TRAIL_RUNNING',
  'ROAD_CYCLING',
  'GRAVEL_CYCLING',
]);

const ALLOWED_COURSE_POINT_TYPES = new Set([
  'GENERIC',
  'SUMMIT',
  'VALLEY',
  'WATER',
  'FOOD',
  'DANGER',
  'FIRST_AID',
  'HORS_CATEGORIE',
  'FOURTH_CATEGORY',
  'THIRD_CATEGORY',
  'SECOND_CATEGORY',
  'FIRST_CATEGORY',
  'SPRINT',
  'SEGMENT_START',
  'SEGMENT_END',
  'SHAPING',
  'CAMPSITE',
  'AID_STATION',
  'REST_AREA',
  'GENERAL_DISTANCE',
  'SERVICE',
  'ENERGY_GEL',
  'SPORTS_DRINK',
  'MILE_MARKER',
  'CHECKPOINT',
  'SHELTER',
  'MEETING_SPOT',
  'OVERLOOK',
  'TOILET',
  'SHOWER',
  'GEAR',
  'SHARP_CURVE',
  'STEEP_INCLINE',
  'TUNNEL',
  'BRIDGE',
  'OBSTACLE',
  'CROSSING',
  'STORE',
  'TRANSITION',
  'NAVAID',
  'TRANSPORT',
  'ALERT',
  'INFO',
]);

interface GarminConfig {
  clientId: string;
  clientSecret: string;
  cookieSecret: string;
  redirectUri: string;
}

interface PkceCookieState {
  state: string;
  verifier: string;
  returnTo: string;
  createdAt: number;
  /** Wayline user who started the flow; only set by the authenticated POST (see handleAuthStart). */
  uid?: string;
}

interface GarminSession {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  refreshExpiresAt: number;
  userId?: string;
  hasCourseImport: boolean;
}

interface GarminTokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  refresh_token_expires_in?: unknown;
}

function getGarminConfig(): GarminConfig | null {
  const clientId = process.env.GARMIN_CLIENT_ID?.trim() || '';
  const clientSecret = process.env.GARMIN_CLIENT_SECRET?.trim() || '';
  if (!clientId || !clientSecret) return null;
  const cookieSecret = process.env.GARMIN_TOKEN_SECRET?.trim() || clientSecret;
  const redirectUri =
    process.env.GARMIN_REDIRECT_URI?.trim() || 'https://wayline.run/api/garmin/callback';
  return { clientId, clientSecret, cookieSecret, redirectUri };
}

function isSecureRequest(request: Request): boolean {
  try {
    const url = new URL(request.url);
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') {
      return url.protocol === 'https:';
    }
    return true;
  } catch {
    return true;
  }
}

function resolveAction(request: Request): string {
  const url = new URL(request.url);
  const queryAction = url.searchParams.get('action')?.trim();
  if (queryAction) return queryAction.toLowerCase();
  const match = url.pathname.match(/\/api\/garmin\/([a-zA-Z0-9_-]+)/);
  return match?.[1]?.toLowerCase() ?? '';
}

function redirectWithCookies(location: string, cookies: string[]): Response {
  const headers = new Headers({
    Location: location,
    'Cache-Control': 'no-store',
  });
  for (const cookie of cookies) {
    headers.append('Set-Cookie', cookie);
  }
  return new Response(null, { status: 302, headers });
}

function jsonWithCookies(
  body: unknown,
  status = 200,
  cookies: string[] = []
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  for (const cookie of cookies) {
    headers.append('Set-Cookie', cookie);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function appendQueryParams(path: string, params: Record<string, string>): string {
  const url = new URL(path, 'https://wayline.run');
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, v);
  }
  return `${url.pathname}${url.search}`;
}

/**
 * Local smoke tests only (`wrangler dev` against a fake Garmin): GARMIN_TEST_BASE replaces the
 * host of every server-to-server Garmin call. Honoured only for a loopback URL, like ROOM_TEST_*
 * in worker/room/access.ts, so setting it on a deployment cannot redirect tokens anywhere.
 */
function garminUpstreamUrl(url: string): string {
  const raw = process.env.GARMIN_TEST_BASE?.trim();
  if (!raw) return url;
  try {
    const base = new URL(raw);
    if (base.hostname !== 'localhost' && base.hostname !== '127.0.0.1') return url;
    const target = new URL(url);
    return `${base.origin}${target.pathname}${target.search}`;
  } catch {
    return url;
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = UPSTREAM_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(garminUpstreamUrl(url), { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function requestGarminToken(
  config: GarminConfig,
  params: Record<string, string>
): Promise<
  | {
      ok: true;
      accessToken: string;
      refreshToken: string;
      expiresAt: number;
      refreshExpiresAt: number;
    }
  | { ok: false; status: number }
> {
  const basicAuth = Buffer.from(`${config.clientId}:${config.clientSecret}`, 'utf8').toString(
    'base64'
  );

  // Per Garmin OAuth2 PKCE spec curl examples (Pages 3–4), send Basic auth header first
  const basicBody = new URLSearchParams(params);
  let res = await fetchWithTimeout(GARMIN_TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basicAuth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: basicBody.toString(),
  });

  // Fallback to client_secret_post body params if client auth via Basic is rejected
  if (res.status === 400 || res.status === 401) {
    const formBody = new URLSearchParams({
      ...params,
      client_id: config.clientId,
      client_secret: config.clientSecret,
    });
    res = await fetchWithTimeout(GARMIN_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: formBody.toString(),
    });
  }

  if (!res.ok) {
    return { ok: false, status: res.status };
  }

  const data = (await res.json()) as GarminTokenResponse;
  const accessToken = typeof data.access_token === 'string' ? data.access_token : '';
  const refreshToken = typeof data.refresh_token === 'string' ? data.refresh_token : '';
  const expiresIn =
    typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0
      ? data.expires_in
      : 86_400;
  const refreshExpiresIn =
    typeof data.refresh_token_expires_in === 'number' &&
    Number.isFinite(data.refresh_token_expires_in) &&
    data.refresh_token_expires_in > 0
      ? data.refresh_token_expires_in
      : DEFAULT_REFRESH_TTL_SEC;

  if (!accessToken || !refreshToken) {
    return { ok: false, status: 502 };
  }

  const now = Date.now();
  return {
    ok: true,
    accessToken,
    refreshToken,
    expiresAt: now + expiresIn * 1000,
    refreshExpiresAt: now + refreshExpiresIn * 1000,
  };
}

async function fetchGarminUserMeta(accessToken: string): Promise<{
  userId?: string;
  hasCourseImport: boolean;
}> {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
  };

  let userId: string | undefined;
  let hasCourseImport = true;

  const [idRes, permRes] = await Promise.allSettled([
    fetchWithTimeout(GARMIN_USER_ID_URL, { method: 'GET', headers }, 6_000),
    fetchWithTimeout(GARMIN_PERMISSIONS_URL, { method: 'GET', headers }, 6_000),
  ]);

  if (idRes.status === 'fulfilled' && idRes.value.ok) {
    try {
      const parsed = (await idRes.value.json()) as { userId?: unknown };
      if (typeof parsed.userId === 'string' && parsed.userId.trim()) {
        userId = parsed.userId.trim();
      }
    } catch {
      // Ignore non-JSON userId response
    }
  }

  if (permRes.status === 'fulfilled' && permRes.value.ok) {
    try {
      const parsed = (await permRes.value.json()) as { permissions?: unknown };
      if (Array.isArray(parsed.permissions)) {
        hasCourseImport = parsed.permissions.includes('COURSE_IMPORT');
      }
    } catch {
      // Default to true if permissions response cannot be parsed
    }
  }

  return { userId, hasCourseImport };
}

type StoredSessionCookie =
  | { kind: 'session'; session: GarminSession }
  | { kind: 'pointer'; pointer: AccountPointer };

/** The session cookie holds either tokens (cookie session) or a pointer to an account row. */
async function readSessionCookie(
  request: Request,
  config: GarminConfig
): Promise<StoredSessionCookie | null> {
  const cookies = parseCookies(request.headers.get('cookie'));
  const raw = cookies[SESSION_COOKIE_NAME];
  if (!raw) return null;
  const session = await decryptCookiePayload<GarminSession>(raw, config.cookieSecret);
  if (isAccountPointer(session)) return { kind: 'pointer', pointer: session };
  if (
    !session ||
    typeof session.accessToken !== 'string' ||
    typeof session.refreshToken !== 'string' ||
    typeof session.expiresAt !== 'number' ||
    typeof session.refreshExpiresAt !== 'number'
  ) {
    return null;
  }
  return { kind: 'session', session };
}

async function readSession(request: Request, config: GarminConfig): Promise<GarminSession | null> {
  const stored = await readSessionCookie(request, config);
  return stored?.kind === 'session' ? stored.session : null;
}

async function buildSessionCookie(
  session: GarminSession,
  config: GarminConfig,
  secure: boolean
): Promise<string> {
  const remainingSec = Math.max(60, Math.floor((session.refreshExpiresAt - Date.now()) / 1000));
  const encrypted = await encryptCookiePayload(session, config.cookieSecret);
  return serializeCookie(SESSION_COOKIE_NAME, encrypted, {
    maxAge: Math.min(remainingSec, DEFAULT_REFRESH_TTL_SEC),
    path: '/api/garmin',
    secure,
    httpOnly: true,
    sameSite: 'Lax',
  });
}

async function buildPointerCookie(
  conn: AccountConnection,
  config: GarminConfig,
  secure: boolean
): Promise<string> {
  const pointer: AccountPointer = { v: 1, mode: 'account', userId: conn.userId, c: conn.connId };
  return serializeCookie(
    SESSION_COOKIE_NAME,
    await encryptCookiePayload(pointer, config.cookieSecret),
    {
      maxAge: DEFAULT_REFRESH_TTL_SEC,
      path: '/api/garmin',
      secure,
      httpOnly: true,
      sameSite: 'Lax',
    }
  );
}

/** How this request reaches Garmin, plus session-cookie changes the response must carry. */
type GarminAccess =
  | { mode: 'cookie'; session: GarminSession | null; cookies: string[] }
  | { mode: 'account'; conn: AccountConnection; cookies: string[] };

const LAPSE_DELETE_ATTEMPTS = 2;

/**
 * Decides whether a request uses the browser's cookie session (free, and everyone on Vercel) or
 * the account row (Pro), and performs the two migrations between them.
 *
 * Authority. A valid Supabase JWT proves the Wayline user. A pointer cookie is also accepted on
 * its own (signed out, or an expired Supabase session): it is AES-GCM sealed by this server and
 * HttpOnly, it was only ever issued to a browser that proved the user and their Pro plan, and it
 * grants exactly what the free cookie session grants (send a course, disconnect), never access to
 * the Wayline account. It is weaker than a token cookie in one way: it names a connection id, so
 * disconnecting from any device, or connecting again, revokes it. When a JWT is present it wins:
 * a pointer for a different user is dropped, so one browser never acts on another account's row.
 *
 * Into the account (Pro): a signed-in Pro user holding a token cookie has it moved into
 * `garmin_connections` and the cookie replaced by a pointer. If the user already has a row, the
 * tokens Garmin issued most recently win (later refresh-token expiry), because a later successful
 * issue is the best evidence of which grant is alive. This needs a JWT: a cookie alone never
 * writes to an account.
 *
 * Back to the cookie (lapse, plan principle 5): when the owner is no longer Pro, the first browser
 * to arrive with either a JWT or a matching pointer takes the tokens into its own cookie session
 * and the row is deleted (compare-and-delete on the token version, so a concurrent refresh is not
 * lost). There is only one row and Garmin rotates refresh tokens, so only one browser can keep
 * the connection; the others see "not connected" and reconnect for free.
 *
 * An `unknown` plan (entitlement lookup failed) changes nothing in either direction.
 * Throws when the store is needed and unreachable.
 */
async function resolveAccess(
  request: Request,
  config: GarminConfig,
  platform: GarminAccountPlatform,
  secure: boolean
): Promise<GarminAccess> {
  const stored = await readSessionCookie(request, config);
  const session = stored?.kind === 'session' ? stored.session : null;
  let pointer = stored?.kind === 'pointer' ? stored.pointer : null;
  const cookies: string[] = [];
  const clear = clearCookie(SESSION_COOKIE_NAME, secure);
  const { store } = platform;
  const secret = config.cookieSecret;

  let signedInId: string | null = null;
  try {
    signedInId = await platform.getUserId(request);
  } catch {
    signedInId = null;
  }

  if (pointer && signedInId && pointer.userId.toLowerCase() !== signedInId.toLowerCase()) {
    pointer = null;
    cookies.push(clear);
  }

  const ownerId = signedInId ?? pointer?.userId ?? null;
  if (!ownerId) return { mode: 'cookie', session, cookies };

  let plan: GarminAccountPlan;
  try {
    plan = await platform.plan(ownerId);
  } catch {
    plan = 'unknown';
  }

  if (session) {
    if (plan !== 'pro' || !signedInId || Date.now() >= session.refreshExpiresAt - 60_000) {
      return { mode: 'cookie', session, cookies };
    }
    try {
      const existing = await loadConnection(store, secret, signedInId);
      const conn =
        !existing || session.refreshExpiresAt > existing.tokens.refreshExpiresAt
          ? await createConnection(store, secret, signedInId, {
              tokens: session,
              garminUserId: session.userId ?? null,
              hasCourseImport: session.hasCourseImport,
            })
          : existing;
      return { mode: 'account', conn, cookies: [await buildPointerCookie(conn, config, secure)] };
    } catch {
      // Store unreachable: the cookie session keeps working and is moved on a later request.
      return { mode: 'cookie', session, cookies };
    }
  }

  for (let attempt = 0; attempt < LAPSE_DELETE_ATTEMPTS; attempt++) {
    const conn = await loadConnection(store, secret, ownerId);
    if (!conn || !(signedInId || pointer?.c === conn.connId)) {
      if (pointer) cookies.push(clear);
      return { mode: 'cookie', session: null, cookies };
    }

    if (plan !== 'free') {
      if (plan === 'pro' && signedInId && pointer?.c !== conn.connId) {
        cookies.push(await buildPointerCookie(conn, config, secure));
      }
      return { mode: 'account', conn, cookies };
    }

    // Lapsed: delete first, so the tokens never exist in two places. Losing the response after
    // the delete costs a reconnect; keeping both copies would let rotation strand one of them.
    if (await store.delete(ownerId, conn.version)) {
      const moved: GarminSession = {
        accessToken: conn.tokens.accessToken,
        refreshToken: conn.tokens.refreshToken,
        expiresAt: conn.tokens.expiresAt,
        refreshExpiresAt: conn.tokens.refreshExpiresAt,
        userId: conn.garminUserId ?? undefined,
        hasCourseImport: conn.hasCourseImport,
      };
      return {
        mode: 'cookie',
        session: moved,
        cookies: [await buildSessionCookie(moved, config, secure)],
      };
    }
    // Another device refreshed between the read and the delete: read the new version and retry.
  }
  throw new Error('Garmin connection changed while moving it back to the cookie');
}

/**
 * Adds the session-cookie changes decided by resolveAccess unless the handler already set that
 * cookie itself (a refresh, a clear), which is newer.
 */
function withAccessCookies(response: Response, cookies: string[]): Response {
  if (cookies.length === 0) return response;
  const alreadySet = response.headers
    .getSetCookie()
    .some((cookie) => cookie.startsWith(`${SESSION_COOKIE_NAME}=`));
  if (alreadySet) return response;
  for (const cookie of cookies) response.headers.append('Set-Cookie', cookie);
  return response;
}

function accountsUnavailable(): Response {
  return jsonWithCookies(
    {
      error: 'Garmin account sync is temporarily unavailable. Please try again shortly.',
      code: 'SYNC_UNAVAILABLE',
    },
    503
  );
}

function statusFromSession(
  request: Request,
  session: GarminSession | null,
  extra: { syncedToAccount?: boolean } = {}
): Response {
  if (!session) {
    return jsonWithCookies({ configured: true, connected: false, hasCourseImport: false, ...extra });
  }

  if (Date.now() >= session.refreshExpiresAt - 60_000) {
    return jsonWithCookies(
      { configured: true, connected: false, hasCourseImport: false, ...extra },
      200,
      [clearCookie(SESSION_COOKIE_NAME, isSecureRequest(request))]
    );
  }

  return jsonWithCookies({
    configured: true,
    connected: true,
    hasCourseImport: session.hasCourseImport,
    expiresAt: session.expiresAt,
    ...extra,
  });
}

async function handleStatus(request: Request): Promise<Response> {
  const config = getGarminConfig();
  if (!config) {
    return jsonWithCookies({ configured: false, connected: false, hasCourseImport: false });
  }

  const platform = getGarminAccountPlatform();
  if (!platform) return statusFromSession(request, await readSession(request, config));

  // A request claiming an identity makes the server verify a JWT and read the database, so it is
  // rate limited. Requests without the header (every signed-out user) are not, as before.
  if (request.headers.has('authorization')) {
    const rate = await checkRateLimit(request, 'garmin-status', 60);
    if (!rate.allowed) {
      return jsonWithCookies(
        { error: 'Rate limit exceeded — please wait a moment and try again.' },
        429
      );
    }
  }

  const secure = isSecureRequest(request);
  const notConnected = { configured: true, connected: false, hasCourseImport: false, syncedToAccount: false };
  let access: GarminAccess;
  try {
    access = await resolveAccess(request, config, platform, secure);
  } catch {
    return jsonWithCookies(notConnected);
  }

  if (access.mode === 'cookie') {
    return withAccessCookies(
      statusFromSession(request, access.session, { syncedToAccount: false }),
      access.cookies
    );
  }

  const { conn } = access;
  if (Date.now() >= conn.tokens.refreshExpiresAt - 60_000) {
    await platform.store.delete(conn.userId, conn.version).catch(() => false);
    return jsonWithCookies(notConnected, 200, [clearCookie(SESSION_COOKIE_NAME, secure)]);
  }
  return jsonWithCookies(
    {
      configured: true,
      connected: true,
      hasCourseImport: conn.hasCourseImport,
      expiresAt: conn.tokens.expiresAt,
      syncedToAccount: true,
    },
    200,
    access.cookies
  );
}

/** Mints the PKCE cookie and the Garmin authorization URL for one OAuth attempt. */
async function beginAuthorization(
  request: Request,
  config: GarminConfig,
  returnTo: string,
  uid?: string
): Promise<{ pkceCookie: string; authorizeUrl: string }> {
  const { verifier, challenge } = await generatePkcePair();
  const state = generateOAuthState();
  const payload: PkceCookieState = { state, verifier, returnTo, createdAt: Date.now() };
  if (uid) payload.uid = uid;

  const pkceCookie = serializeCookie(
    PKCE_COOKIE_NAME,
    await encryptCookiePayload<PkceCookieState>(payload, config.cookieSecret),
    {
      maxAge: Math.floor(PKCE_TTL_MS / 1000),
      path: '/api/garmin',
      secure: isSecureRequest(request),
      httpOnly: true,
      sameSite: 'Lax',
    }
  );

  const authUrl = new URL(GARMIN_AUTHORIZE_URL);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', config.clientId);
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('redirect_uri', config.redirectUri);
  authUrl.searchParams.set('state', state);

  return { pkceCookie, authorizeUrl: authUrl.toString() };
}

async function handleAuth(request: Request): Promise<Response> {
  const rate = await checkRateLimit(request, 'garmin-auth', 20);
  if (!rate.allowed) {
    return jsonWithCookies(
      { error: 'Too many Garmin connection attempts — please wait a moment.' },
      429
    );
  }

  const config = getGarminConfig();
  const url = new URL(request.url);
  const returnTo = sanitizeReturnTo(url.searchParams.get('returnTo'));

  if (!config) {
    return redirectWithCookies(
      appendQueryParams(returnTo, { garmin: 'error', garmin_reason: 'not_configured' }),
      []
    );
  }

  const { pkceCookie, authorizeUrl } = await beginAuthorization(request, config, returnTo);
  return redirectWithCookies(authorizeUrl, [pkceCookie]);
}

/**
 * Starts OAuth for a signed-in user, so the callback knows which Wayline account to store the
 * connection on.
 *
 * `GET /api/garmin/auth` is a top-level navigation and cannot carry `Authorization`, and the
 * callback is a redirect from Garmin, so neither can prove who the user is. Instead:
 *
 * 1. The SPA calls `POST /api/garmin/auth` with its Supabase JWT. The server verifies the JWT and
 *    mints the usual PKCE cookie with the verified user id inside it (`uid`). The cookie is
 *    AES-GCM sealed and HttpOnly: the browser cannot read or alter it, and nobody can forge one.
 * 2. The response carries the Garmin authorization URL; the SPA navigates to it.
 * 3. The callback only completes if the request carries that cookie and the `state` Garmin
 *    returned matches the one inside it; the token exchange then needs the PKCE verifier from
 *    the same cookie. The connection is stored on the cookie's `uid` and on no other user:
 *    nothing in the callback URL, no header and no other cookie can change it.
 *
 * So a Garmin account can only land on the Wayline account whose JWT started the flow, in the
 * browser that started it. An attacker cannot finish their own flow in a victim's browser (the
 * victim has no matching PKCE cookie) and cannot finish a victim's authorization in their own
 * (the code is delivered to the victim's browser and is useless without the victim's verifier).
 * The plan is checked at the callback, not here: a free user's flow simply ends in the usual
 * cookie session.
 *
 * Signed-out users, Vercel, and any failure of this call use the unchanged GET flow.
 */
async function handleAuthStart(request: Request): Promise<Response> {
  const platform = getGarminAccountPlatform();
  if (!platform) return jsonWithCookies({ error: 'Not found' }, 404);

  const blocked = await guardApiRequest(request, 'garmin-auth', 20);
  if (blocked) return blocked;

  const config = getGarminConfig();
  if (!config) {
    return jsonWithCookies(
      { error: 'Garmin integration is not configured on this server.' },
      503
    );
  }

  let userId: string | null = null;
  try {
    userId = await platform.getUserId(request);
  } catch {
    userId = null;
  }
  if (!userId) {
    return jsonWithCookies({ error: 'Sign in required', code: 'SIGN_IN_REQUIRED' }, 401);
  }

  let returnTo = '/';
  try {
    const body = (await request.json()) as { returnTo?: unknown } | null;
    returnTo = sanitizeReturnTo(typeof body?.returnTo === 'string' ? body.returnTo : null);
  } catch {
    // No or malformed body: return to the home page
  }

  const { pkceCookie, authorizeUrl } = await beginAuthorization(request, config, returnTo, userId);
  return jsonWithCookies({ url: authorizeUrl }, 200, [pkceCookie]);
}

async function handleCallback(request: Request): Promise<Response> {
  const config = getGarminConfig();
  const secure = isSecureRequest(request);
  const clearPkce = clearCookie(PKCE_COOKIE_NAME, secure);

  if (!config) {
    return redirectWithCookies('/?garmin=error&garmin_reason=not_configured', [clearPkce]);
  }

  const url = new URL(request.url);
  const cookies = parseCookies(request.headers.get('cookie'));
  const rawPkce = cookies[PKCE_COOKIE_NAME];
  const pkce = rawPkce
    ? await decryptCookiePayload<PkceCookieState>(rawPkce, config.cookieSecret)
    : null;
  const returnTo = sanitizeReturnTo(pkce?.returnTo);

  const oauthError = url.searchParams.get('error');
  if (oauthError) {
    const status = oauthError === 'access_denied' ? 'denied' : 'error';
    return redirectWithCookies(appendQueryParams(returnTo, { garmin: status }), [clearPkce]);
  }

  const code = url.searchParams.get('code')?.trim() || '';
  const state = url.searchParams.get('state')?.trim() || '';

  if (
    !pkce ||
    !code ||
    !state ||
    Date.now() - pkce.createdAt > PKCE_TTL_MS ||
    !timingSafeStringEqual(pkce.state, state)
  ) {
    return redirectWithCookies(
      appendQueryParams(returnTo, { garmin: 'error', garmin_reason: 'invalid_state' }),
      [clearPkce]
    );
  }

  try {
    const tokenRes = await requestGarminToken(config, {
      grant_type: 'authorization_code',
      code,
      code_verifier: pkce.verifier,
      redirect_uri: config.redirectUri,
    });

    if (!tokenRes.ok) {
      return redirectWithCookies(
        appendQueryParams(returnTo, { garmin: 'error', garmin_reason: 'token_exchange' }),
        [clearPkce]
      );
    }

    const userMeta = await fetchGarminUserMeta(tokenRes.accessToken);
    const session: GarminSession = {
      accessToken: tokenRes.accessToken,
      refreshToken: tokenRes.refreshToken,
      expiresAt: tokenRes.expiresAt,
      refreshExpiresAt: tokenRes.refreshExpiresAt,
      userId: userMeta.userId,
      hasCourseImport: userMeta.hasCourseImport,
    };

    const resultFlag = session.hasCourseImport ? 'connected' : 'no_permission';

    // A flow started by handleAuthStart is stored on the account of the user who started it.
    const platform = getGarminAccountPlatform();
    if (platform && typeof pkce.uid === 'string' && pkce.uid) {
      try {
        if ((await platform.plan(pkce.uid)) === 'pro') {
          const conn = await createConnection(platform.store, config.cookieSecret, pkce.uid, {
            tokens: tokenRes,
            garminUserId: userMeta.userId ?? null,
            hasCourseImport: userMeta.hasCourseImport,
          });
          return redirectWithCookies(appendQueryParams(returnTo, { garmin: resultFlag }), [
            clearPkce,
            await buildPointerCookie(conn, config, secure),
          ]);
        }
      } catch {
        // Store unreachable: fall through to a cookie session, moved to the account later
      }
    }

    const sessionCookie = await buildSessionCookie(session, config, secure);
    return redirectWithCookies(appendQueryParams(returnTo, { garmin: resultFlag }), [
      clearPkce,
      sessionCookie,
    ]);
  } catch {
    return redirectWithCookies(
      appendQueryParams(returnTo, { garmin: 'error', garmin_reason: 'network' }),
      [clearPkce]
    );
  }
}

interface SanitizedCoursePayload {
  courseName: string;
  description?: string;
  distance: number;
  elevationGain: number;
  elevationLoss: number;
  activityType: string;
  coordinateSystem: 'WGS84';
  geoPoints: Array<{
    latitude: number;
    longitude: number;
    elevation?: number;
    distance?: number;
    information?: {
      name: string;
      coursePointType: string;
    };
  }>;
}

function validateAndSanitizeCourseBody(raw: unknown): SanitizedCoursePayload | string {
  if (!raw || typeof raw !== 'object') return 'Invalid course payload';
  const obj = raw as Record<string, unknown>;

  const courseName =
    typeof obj.courseName === 'string' ? obj.courseName.trim().slice(0, 100) : '';
  if (!courseName) return 'Course name is required';

  const description =
    typeof obj.description === 'string' && obj.description.trim()
      ? obj.description.trim().slice(0, 250)
      : undefined;

  const distance = Number(obj.distance);
  if (!Number.isFinite(distance) || distance <= 0 || distance > 1_000_000) {
    return 'Course distance must be a positive number under 1,000 km';
  }

  const elevationGain = Number(obj.elevationGain);
  const elevationLoss = Number(obj.elevationLoss);
  if (!Number.isFinite(elevationGain) || elevationGain < 0) {
    return 'Invalid elevationGain';
  }
  if (!Number.isFinite(elevationLoss) || elevationLoss < 0) {
    return 'Invalid elevationLoss';
  }

  const activityType =
    typeof obj.activityType === 'string' && ALLOWED_ACTIVITY_TYPES.has(obj.activityType)
      ? obj.activityType
      : 'RUNNING';

  if (!Array.isArray(obj.geoPoints) || obj.geoPoints.length < 2) {
    return 'At least 2 geoPoints are required';
  }
  if (obj.geoPoints.length > MAX_GEO_POINTS) {
    return `Course exceeds Garmin's ${MAX_GEO_POINTS} geoPoint limit`;
  }

  const sanitizedPoints: SanitizedCoursePayload['geoPoints'] = [];
  for (const pt of obj.geoPoints) {
    if (!pt || typeof pt !== 'object') return 'Invalid geoPoint entry';
    const p = pt as Record<string, unknown>;
    const lat = Number(p.latitude);
    const lng = Number(p.longitude);
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      return 'Invalid geoPoint coordinates';
    }

    const entry: SanitizedCoursePayload['geoPoints'][number] = {
      latitude: Math.round(lat * 1e6) / 1e6,
      longitude: Math.round(lng * 1e6) / 1e6,
    };

    if (p.elevation !== undefined) {
      const ele = Number(p.elevation);
      if (Number.isFinite(ele) && ele > -500 && ele < 10_000) {
        entry.elevation = Math.round(ele * 10) / 10;
      }
    }

    if (p.distance !== undefined) {
      const dist = Number(p.distance);
      if (Number.isFinite(dist) && dist >= 0) {
        entry.distance = Math.round(dist * 100) / 100;
      }
    }

    if (p.information && typeof p.information === 'object') {
      const info = p.information as Record<string, unknown>;
      const infoType =
        typeof info.coursePointType === 'string' &&
        ALLOWED_COURSE_POINT_TYPES.has(info.coursePointType)
          ? info.coursePointType
          : 'INFO';
      const infoName =
        typeof info.name === 'string' && info.name.trim()
          ? info.name.trim().slice(0, 40)
          : 'Note';
      entry.information = {
        name: infoName,
        coursePointType: infoType,
      };
    }

    sanitizedPoints.push(entry);
  }

  const payload: SanitizedCoursePayload = {
    courseName,
    distance: Math.round(distance * 100) / 100,
    elevationGain: Math.round(elevationGain * 100) / 100,
    elevationLoss: Math.round(elevationLoss * 100) / 100,
    geoPoints: sanitizedPoints,
    activityType,
    coordinateSystem: 'WGS84',
  };
  if (description) payload.description = description;
  return payload;
}

async function readCourseBody(request: Request): Promise<SanitizedCoursePayload | Response> {
  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return jsonWithCookies({ error: 'Unable to read request body' }, 400);
  }

  if (!rawText || rawText.length > MAX_COURSE_BODY_BYTES) {
    return jsonWithCookies({ error: 'Course payload is empty or too large' }, 400);
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawText);
  } catch {
    return jsonWithCookies({ error: 'Malformed JSON body' }, 400);
  }

  const sanitized = validateAndSanitizeCourseBody(parsedBody);
  if (typeof sanitized === 'string') {
    return jsonWithCookies({ error: sanitized }, 400);
  }
  return sanitized;
}

function postCourse(accessToken: string, course: SanitizedCoursePayload): Promise<Response> {
  return fetchWithTimeout(GARMIN_CREATE_COURSE_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(course),
  });
}

async function courseCreatedBody(
  garminRes: Response,
  sanitized: SanitizedCoursePayload
): Promise<{ ok: true; courseId: number | string | null; courseName: string; garminUrl: string }> {
  let courseId: number | string | null = null;
  let returnedName = sanitized.courseName;
  try {
    const created = (await garminRes.json()) as {
      courseId?: unknown;
      courseName?: unknown;
    };
    if (typeof created.courseId === 'number' || typeof created.courseId === 'string') {
      courseId = created.courseId;
    }
    if (typeof created.courseName === 'string' && created.courseName.trim()) {
      returnedName = created.courseName.trim();
    }
  } catch {
    // Accept 200 even if body parsing fails
  }
  return {
    ok: true,
    courseId,
    courseName: returnedName,
    garminUrl:
      courseId !== null
        ? `https://connect.garmin.com/modern/course/${encodeURIComponent(String(courseId))}`
        : 'https://connect.garmin.com/modern/courses',
  };
}

const PERMISSION_REQUIRED_BODY = {
  error:
    'Course Import permission is disabled in your Garmin Connect account. Enable it under Garmin Connect → Account Information → Connected Apps, or reconnect.',
  code: 'PERMISSION_REQUIRED',
};
const RATE_LIMITED_BODY = {
  error: 'Garmin rate limit reached — please wait a minute and try again.',
  code: 'RATE_LIMITED',
};
const GARMIN_UNREACHABLE_BODY = {
  error: 'Unable to reach Garmin Connect right now. Please try again shortly.',
};

function courseRejectedBody(status: number): { error: string } {
  return {
    error: `Garmin rejected the course upload (HTTP ${status}). Please try again or export GPX/TCX.`,
  };
}

async function handleSend(request: Request): Promise<Response> {
  const blocked = await guardApiRequest(request, 'garmin-send', 20);
  if (blocked) return blocked;

  const config = getGarminConfig();
  const secure = isSecureRequest(request);
  if (!config) {
    return jsonWithCookies(
      { error: 'Garmin integration is not configured on this server.' },
      503
    );
  }

  const platform = getGarminAccountPlatform();
  if (!platform) {
    return sendWithCookieSession(request, config, secure, await readSession(request, config));
  }

  let access: GarminAccess;
  try {
    access = await resolveAccess(request, config, platform, secure);
  } catch {
    return accountsUnavailable();
  }
  const response =
    access.mode === 'account'
      ? await sendWithAccount(request, config, secure, platform, access.conn)
      : await sendWithCookieSession(request, config, secure, access.session);
  return withAccessCookies(response, access.cookies);
}

/** Send using tokens held in the browser's cookie: the free flow, and everything on Vercel. */
async function sendWithCookieSession(
  request: Request,
  config: GarminConfig,
  secure: boolean,
  initialSession: GarminSession | null
): Promise<Response> {
  let session = initialSession;
  if (!session) {
    return jsonWithCookies(
      { error: 'Please connect your Garmin account first.', code: 'REAUTH_REQUIRED' },
      401
    );
  }

  const sanitized = await readCourseBody(request);
  if (sanitized instanceof Response) return sanitized;

  const outgoingCookies: string[] = [];
  let refreshedThisRequest = false;

  const refreshSession = async (): Promise<boolean> => {
    if (Date.now() >= session!.refreshExpiresAt - 60_000) {
      return false;
    }
    const refreshed = await requestGarminToken(config, {
      grant_type: 'refresh_token',
      refresh_token: session!.refreshToken,
    });
    if (!refreshed.ok) return false;
    session = {
      ...session!,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      expiresAt: refreshed.expiresAt,
      refreshExpiresAt: refreshed.refreshExpiresAt,
    };
    refreshedThisRequest = true;
    outgoingCookies.length = 0;
    outgoingCookies.push(await buildSessionCookie(session, config, secure));
    return true;
  };

  try {
    // Proactively refresh access token >= 600s before expiry per Garmin OAuth2 PKCE spec
    if (Date.now() >= session.expiresAt - REFRESH_LEAD_MS) {
      const ok = await refreshSession();
      if (!ok) {
        return jsonWithCookies(
          { error: 'Your Garmin session expired — please reconnect Garmin.', code: 'REAUTH_REQUIRED' },
          401,
          [clearCookie(SESSION_COOKIE_NAME, secure)]
        );
      }
    }

    let garminRes = await postCourse(session.accessToken, sanitized);

    // If Garmin returns 401 and we haven't refreshed yet, attempt one token refresh & retry
    if (garminRes.status === 401 && !refreshedThisRequest) {
      const ok = await refreshSession();
      if (ok) {
        garminRes = await postCourse(session.accessToken, sanitized);
      }
    }

    if (garminRes.status === 401) {
      return jsonWithCookies(
        { error: 'Your Garmin session expired — please reconnect Garmin.', code: 'REAUTH_REQUIRED' },
        401,
        [clearCookie(SESSION_COOKIE_NAME, secure)]
      );
    }

    if (garminRes.status === 412) {
      const updatedSession: GarminSession = { ...session, hasCourseImport: false };
      return jsonWithCookies(PERMISSION_REQUIRED_BODY, 412, [
        await buildSessionCookie(updatedSession, config, secure),
      ]);
    }

    if (garminRes.status === 429) {
      return jsonWithCookies(RATE_LIMITED_BODY, 429, outgoingCookies);
    }

    if (!garminRes.ok) {
      return jsonWithCookies(courseRejectedBody(garminRes.status), 502, outgoingCookies);
    }

    const created = await courseCreatedBody(garminRes, sanitized);

    if (!session.hasCourseImport) {
      const updatedSession: GarminSession = { ...session, hasCourseImport: true };
      outgoingCookies.length = 0;
      outgoingCookies.push(await buildSessionCookie(updatedSession, config, secure));
    }

    return jsonWithCookies(created, 200, outgoingCookies);
  } catch {
    return jsonWithCookies(GARMIN_UNREACHABLE_BODY, 502, outgoingCookies);
  }
}

const MAX_ACCOUNT_POSTS = 3;

/**
 * Send using the account row. Garmin calls are bounded: at most one refresh, at most
 * MAX_ACCOUNT_POSTS uploads with stored tokens and one with the spare. A 401 creates nothing at
 * Garmin, so retrying an upload cannot duplicate a course. See refreshConnection for the race.
 */
async function sendWithAccount(
  request: Request,
  config: GarminConfig,
  secure: boolean,
  platform: GarminAccountPlatform,
  initial: AccountConnection
): Promise<Response> {
  const sanitized = await readCourseBody(request);
  if (sanitized instanceof Response) return sanitized;

  const { store } = platform;
  const secret = config.cookieSecret;
  const clearPointer = clearCookie(SESSION_COOKIE_NAME, secure);
  let conn = initial;
  let spare: GarminTokens | null = null;
  let refresh = 'none' as 'none' | 'done' | 'unavailable';

  const disconnected = (): Response =>
    jsonWithCookies(
      {
        error: 'Garmin was disconnected from your Wayline account — please reconnect Garmin.',
        code: 'REAUTH_REQUIRED',
      },
      401,
      [clearPointer]
    );
  // Marks the connection as needing a reconnect on every device: the row is removed (only at the
  // version we judged dead, so a connection made meanwhile survives) and status reports it.
  const needsReconnect = async (): Promise<Response> => {
    await store.delete(conn.userId, conn.version);
    return jsonWithCookies(
      {
        error: 'Your Garmin connection expired — please reconnect Garmin.',
        code: 'REAUTH_REQUIRED',
      },
      401,
      [clearPointer]
    );
  };
  const unreachable = (): Response => jsonWithCookies(GARMIN_UNREACHABLE_BODY, 502);

  /** Null to carry on with `conn`; otherwise the response that ends the request. */
  const refreshTokens = async (): Promise<Response | null> => {
    const outcome = await refreshConnection(
      {
        store,
        secret,
        refreshAtGarmin: (refreshToken) =>
          requestGarminToken(config, { grant_type: 'refresh_token', refresh_token: refreshToken }),
        rereadDelaysMs: platform.refreshRereadDelaysMs,
      },
      conn
    );
    switch (outcome.kind) {
      case 'ok':
        refresh = 'done';
        conn = outcome.conn;
        spare = outcome.spare ?? null;
        return null;
      case 'gone':
        return disconnected();
      case 'dead':
        return needsReconnect();
      case 'unavailable':
        refresh = 'unavailable';
        // The access token may still be good for the last minutes of its life
        return Date.now() < conn.tokens.expiresAt ? null : unreachable();
    }
  };

  try {
    // Proactively refresh access token >= 600s before expiry per Garmin OAuth2 PKCE spec
    if (Date.now() >= conn.tokens.expiresAt - REFRESH_LEAD_MS) {
      const stop = await refreshTokens();
      if (stop) return stop;
    }

    let garminRes = await postCourse(conn.tokens.accessToken, sanitized);
    for (let posts = 1; garminRes.status === 401 && posts < MAX_ACCOUNT_POSTS; posts++) {
      const latest = await loadConnection(store, secret, conn.userId);
      if (!latest) return disconnected();
      if (latest.version !== conn.version) {
        // Another device rotated the tokens after we read the row
        conn = latest;
      } else if (refresh === 'none') {
        const stop = await refreshTokens();
        if (stop) return stop;
      } else if (refresh === 'done' && !spare) {
        // Tokens that were just issued or just read are rejected. Another device's refresh may
        // have invalidated them and be about to repair the row (case 3 in refreshConnection).
        const newer = await waitForNewerConnection(
          { store, secret, rereadDelaysMs: platform.refreshRereadDelaysMs },
          conn
        );
        if (newer === 'gone') return disconnected();
        if (!newer) break;
        conn = newer;
      } else {
        break;
      }
      garminRes = await postCourse(conn.tokens.accessToken, sanitized);
    }

    if (garminRes.status === 401 && spare) {
      // Our refresh succeeded but lost the swap, and Garmin now rejects the stored tokens: our
      // rotation invalidated the winner's. Ours are the live ones, so put them in the row.
      const mine: GarminTokens = spare;
      garminRes = await postCourse(mine.accessToken, sanitized);
      if (garminRes.status !== 401) {
        conn = (await swapTokens(store, secret, conn, mine)) ?? conn;
      }
    }

    if (garminRes.status === 401) {
      return refresh === 'unavailable' ? unreachable() : await needsReconnect();
    }

    if (garminRes.status === 412) {
      await store.setPermissions(conn.userId, permissionsFor(false));
      return jsonWithCookies(PERMISSION_REQUIRED_BODY, 412);
    }

    if (garminRes.status === 429) {
      return jsonWithCookies(RATE_LIMITED_BODY, 429);
    }

    if (!garminRes.ok) {
      return jsonWithCookies(courseRejectedBody(garminRes.status), 502);
    }

    const created = await courseCreatedBody(garminRes, sanitized);
    if (!conn.hasCourseImport) {
      await store.setPermissions(conn.userId, permissionsFor(true)).catch(() => undefined);
    }
    return jsonWithCookies(created, 200);
  } catch {
    return unreachable();
  }
}

async function handleDisconnect(request: Request): Promise<Response> {
  const blocked = await guardApiRequest(request, 'garmin-disconnect', 20);
  if (blocked) return blocked;

  const config = getGarminConfig();
  const secure = isSecureRequest(request);
  const clearSession = clearCookie(SESSION_COOKIE_NAME, secure);

  if (config) {
    const platform = getGarminAccountPlatform();
    let tokens: GarminTokens | null;
    if (!platform) {
      tokens = await readSession(request, config);
    } else {
      let access: GarminAccess;
      try {
        access = await resolveAccess(request, config, platform, secure);
      } catch {
        // The row could not be read, so nothing was disconnected: keep the pointer and say so
        return accountsUnavailable();
      }
      if (access.mode === 'account') {
        // Remove the row first: every device is disconnected even if Garmin cannot be reached
        try {
          await platform.store.delete(access.conn.userId);
        } catch {
          return accountsUnavailable();
        }
        tokens = access.conn.tokens;
      } else {
        tokens = access.session;
      }
    }
    if (tokens) await deregisterAtGarmin(config, tokens);
  }

  return jsonWithCookies({ ok: true, disconnected: true }, 200, [clearSession]);
}

async function deregisterAtGarmin(config: GarminConfig, tokens: GarminTokens): Promise<void> {
  let accessToken = tokens.accessToken;
  try {
    if (Date.now() >= tokens.expiresAt - REFRESH_LEAD_MS) {
      const refreshed = await requestGarminToken(config, {
        grant_type: 'refresh_token',
        refresh_token: tokens.refreshToken,
      });
      if (refreshed.ok) accessToken = refreshed.accessToken;
    }
    // Per Garmin OAuth2 PKCE spec Section 6, must call DELETE /partner-gateway/rest/user/registration
    await fetchWithTimeout(
      GARMIN_DEREGISTER_URL,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      },
      6_000
    );
  } catch {
    // Always clear local cookie even if Garmin deregistration fails transiently
  }
}

async function handleWebhook(request: Request): Promise<Response> {
  if (request.method === 'GET') {
    return jsonWithCookies({ ok: true });
  }
  // Garmin push notifications for deregistrations & userPermissionsChange expect HTTP 200.
  // Nothing is looked up here: cookie sessions hold their own tokens, and both they and
  // account rows (Pro) are cleared on the next API call that Garmin answers with 401/412.
  try {
    const text = await request.text();
    if (text && text.length <= 256_000) {
      JSON.parse(text);
    }
  } catch {
    // Still acknowledge to prevent Garmin retry storms on malformed probe bodies
  }
  return jsonWithCookies({ ok: true });
}

export async function GET(request: Request): Promise<Response> {
  const action = resolveAction(request);
  if (action === 'status') return handleStatus(request);
  if (action === 'auth') return handleAuth(request);
  if (action === 'callback') return handleCallback(request);
  if (action === 'webhook') return handleWebhook(request);
  return jsonWithCookies({ error: 'Not found' }, 404);
}

export async function POST(request: Request): Promise<Response> {
  const action = resolveAction(request);
  if (action === 'send') return handleSend(request);
  if (action === 'disconnect') return handleDisconnect(request);
  if (action === 'auth') return handleAuthStart(request);
  if (action === 'webhook') return handleWebhook(request);
  return jsonWithCookies({ error: 'Not found' }, 404);
}

// --- Server-to-server access for Worker jobs (heatmap activity sync) ---------------------------------

export type GarminAccountAccess =
  /** `spareAccessToken`: see refreshConnection case 3; try it only if Garmin answers 401. */
  | { kind: 'ok'; accessToken: string; spareAccessToken?: string }
  /** No Garmin configuration, no account platform, or no (readable) row for this user. */
  | { kind: 'none' }
  /** Garmin rejected the refresh token: the user has to reconnect. */
  | { kind: 'dead' }
  | { kind: 'unavailable' };

/**
 * A usable access token for a Wayline account's stored Garmin connection, refreshing it through
 * the same compare-and-swap path as Send to Garmin. For background work with no browser attached
 * (worker/heatmap); never deletes or repairs the row, which stays the interactive path's job.
 */
export async function garminAccountAccess(userId: string): Promise<GarminAccountAccess> {
  const config = getGarminConfig();
  const platform = getGarminAccountPlatform();
  if (!config || !platform) return { kind: 'none' };
  const conn = await loadConnection(platform.store, config.cookieSecret, userId);
  if (!conn) return { kind: 'none' };
  if (Date.now() < conn.tokens.expiresAt - REFRESH_LEAD_MS) {
    return { kind: 'ok', accessToken: conn.tokens.accessToken };
  }
  const outcome = await refreshConnection(
    {
      store: platform.store,
      secret: config.cookieSecret,
      refreshAtGarmin: (refreshToken) =>
        requestGarminToken(config, { grant_type: 'refresh_token', refresh_token: refreshToken }),
      rereadDelaysMs: platform.refreshRereadDelaysMs,
    },
    conn
  );
  switch (outcome.kind) {
    case 'ok':
      return {
        kind: 'ok',
        accessToken: outcome.conn.tokens.accessToken,
        ...(outcome.spare ? { spareAccessToken: outcome.spare.accessToken } : {}),
      };
    case 'gone':
      return { kind: 'none' };
    case 'dead':
      return { kind: 'dead' };
    case 'unavailable':
      return Date.now() < conn.tokens.expiresAt
        ? { kind: 'ok', accessToken: conn.tokens.accessToken }
        : { kind: 'unavailable' };
  }
}

/** Garmin API call with the shared timeout and the loopback-only GARMIN_TEST_BASE override. */
export function garminApiFetch(url: string, init: RequestInit, timeoutMs?: number): Promise<Response> {
  return fetchWithTimeout(url, init, timeoutMs);
}
