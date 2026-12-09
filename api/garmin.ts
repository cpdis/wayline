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

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = UPSTREAM_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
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

async function readSession(request: Request, config: GarminConfig): Promise<GarminSession | null> {
  const cookies = parseCookies(request.headers.get('cookie'));
  const raw = cookies[SESSION_COOKIE_NAME];
  if (!raw) return null;
  const session = await decryptCookiePayload<GarminSession>(raw, config.cookieSecret);
  if (
    !session ||
    typeof session.accessToken !== 'string' ||
    typeof session.refreshToken !== 'string' ||
    typeof session.expiresAt !== 'number' ||
    typeof session.refreshExpiresAt !== 'number'
  ) {
    return null;
  }
  return session;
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

async function handleStatus(request: Request): Promise<Response> {
  const config = getGarminConfig();
  if (!config) {
    return jsonWithCookies({ configured: false, connected: false, hasCourseImport: false });
  }

  const session = await readSession(request, config);
  if (!session) {
    return jsonWithCookies({ configured: true, connected: false, hasCourseImport: false });
  }

  if (Date.now() >= session.refreshExpiresAt - 60_000) {
    return jsonWithCookies(
      { configured: true, connected: false, hasCourseImport: false },
      200,
      [clearCookie(SESSION_COOKIE_NAME, isSecureRequest(request))]
    );
  }

  return jsonWithCookies({
    configured: true,
    connected: true,
    hasCourseImport: session.hasCourseImport,
    expiresAt: session.expiresAt,
  });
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

  const { verifier, challenge } = await generatePkcePair();
  const state = generateOAuthState();

  const pkceCookie = serializeCookie(
    PKCE_COOKIE_NAME,
    await encryptCookiePayload<PkceCookieState>(
      {
        state,
        verifier,
        returnTo,
        createdAt: Date.now(),
      },
      config.cookieSecret
    ),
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

  return redirectWithCookies(authUrl.toString(), [pkceCookie]);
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

    const sessionCookie = await buildSessionCookie(session, config, secure);
    const resultFlag = session.hasCourseImport ? 'connected' : 'no_permission';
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

  let session = await readSession(request, config);
  if (!session) {
    return jsonWithCookies(
      { error: 'Please connect your Garmin account first.', code: 'REAUTH_REQUIRED' },
      401
    );
  }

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

    const postCourse = async (accessToken: string) =>
      fetchWithTimeout(GARMIN_CREATE_COURSE_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(sanitized),
      });

    let garminRes = await postCourse(session.accessToken);

    // If Garmin returns 401 and we haven't refreshed yet, attempt one token refresh & retry
    if (garminRes.status === 401 && !refreshedThisRequest) {
      const ok = await refreshSession();
      if (ok) {
        garminRes = await postCourse(session.accessToken);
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
      return jsonWithCookies(
        {
          error:
            'Course Import permission is disabled in your Garmin Connect account. Enable it under Garmin Connect → Account Information → Connected Apps, or reconnect.',
          code: 'PERMISSION_REQUIRED',
        },
        412,
        [await buildSessionCookie(updatedSession, config, secure)]
      );
    }

    if (garminRes.status === 429) {
      return jsonWithCookies(
        {
          error: 'Garmin rate limit reached — please wait a minute and try again.',
          code: 'RATE_LIMITED',
        },
        429,
        outgoingCookies
      );
    }

    if (!garminRes.ok) {
      return jsonWithCookies(
        {
          error: `Garmin rejected the course upload (HTTP ${garminRes.status}). Please try again or export GPX/TCX.`,
        },
        502,
        outgoingCookies
      );
    }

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

    if (!session.hasCourseImport) {
      const updatedSession: GarminSession = { ...session, hasCourseImport: true };
      outgoingCookies.length = 0;
      outgoingCookies.push(await buildSessionCookie(updatedSession, config, secure));
    }

    return jsonWithCookies(
      {
        ok: true,
        courseId,
        courseName: returnedName,
        garminUrl:
          courseId !== null
            ? `https://connect.garmin.com/modern/course/${encodeURIComponent(String(courseId))}`
            : 'https://connect.garmin.com/modern/courses',
      },
      200,
      outgoingCookies
    );
  } catch {
    return jsonWithCookies(
      { error: 'Unable to reach Garmin Connect right now. Please try again shortly.' },
      502,
      outgoingCookies
    );
  }
}

async function handleDisconnect(request: Request): Promise<Response> {
  const blocked = await guardApiRequest(request, 'garmin-disconnect', 20);
  if (blocked) return blocked;

  const config = getGarminConfig();
  const secure = isSecureRequest(request);
  const clearSession = clearCookie(SESSION_COOKIE_NAME, secure);

  if (config) {
    let session = await readSession(request, config);
    if (session) {
      try {
        if (Date.now() >= session.expiresAt - REFRESH_LEAD_MS) {
          const refreshed = await requestGarminToken(config, {
            grant_type: 'refresh_token',
            refresh_token: session.refreshToken,
          });
          if (refreshed.ok) {
            session = {
              ...session,
              accessToken: refreshed.accessToken,
              refreshToken: refreshed.refreshToken,
              expiresAt: refreshed.expiresAt,
              refreshExpiresAt: refreshed.refreshExpiresAt,
            };
          }
        }
        // Per Garmin OAuth2 PKCE spec Section 6, must call DELETE /partner-gateway/rest/user/registration
        await fetchWithTimeout(
          GARMIN_DEREGISTER_URL,
          {
            method: 'DELETE',
            headers: {
              Authorization: `Bearer ${session.accessToken}`,
            },
          },
          6_000
        );
      } catch {
        // Always clear local cookie even if Garmin deregistration fails transiently
      }
    }
  }

  return jsonWithCookies({ ok: true, disconnected: true }, 200, [clearSession]);
}

async function handleWebhook(request: Request): Promise<Response> {
  if (request.method === 'GET') {
    return jsonWithCookies({ ok: true });
  }
  // Garmin push notifications for deregistrations & userPermissionsChange expect HTTP 200.
  // Because tokens live strictly in user-scoped encrypted cookies (no central DB store),
  // any revoked user token is automatically cleared on next API call (401/412).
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
  if (action === 'webhook') return handleWebhook(request);
  return jsonWithCookies({ error: 'Not found' }, 404);
}
