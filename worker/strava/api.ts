import type { StravaConfig } from './config';

/**
 * Strava HTTP calls: OAuth token exchange and refresh, revoke, and one page of the athlete's
 * activity list. Nothing here stores anything.
 *
 * Base URL: stay on www.strava.com until Strava confirms a date for the new one. It will be
 * https://v3.api.strava.com, expected in early 2027 (Strava API Team email, 2026-12-21). The
 * https://api-v3.strava.com address announced in June for 2027-01-04 was dropped, and requests to it
 * will fail. Change STRAVA_API_BASE once the date is confirmed; nothing else depends on the host.
 */
export const STRAVA_API_BASE = 'https://www.strava.com/api/v3';
export const STRAVA_AUTHORIZE_URL = 'https://www.strava.com/oauth/authorize';
export const STRAVA_TOKEN_URL = 'https://www.strava.com/oauth/token';
/** `POST /oauth/deauthorize` is retired on 2027-06-01; revoke is the supported replacement. */
export const STRAVA_REVOKE_URL = 'https://www.strava.com/oauth/revoke';
/** `activity:read` leaves out "Only You" activities and the parts of a run inside Strava privacy zones. */
export const STRAVA_SCOPE = 'read,activity:read';
export const ACTIVITIES_PER_PAGE = 200;
const TIMEOUT_MS = 10_000;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface StravaTokens {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface TokenExchange extends StravaTokens {
  athleteId: number | null;
  scope: string | null;
}

export class StravaHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

function parseTokenBody(body: unknown): TokenExchange | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  const accessToken = typeof b.access_token === 'string' ? b.access_token : '';
  const refreshToken = typeof b.refresh_token === 'string' ? b.refresh_token : '';
  const expiresAtSec = typeof b.expires_at === 'number' ? b.expires_at : NaN;
  if (!accessToken || !refreshToken || !Number.isFinite(expiresAtSec)) return null;
  const athlete = b.athlete as Record<string, unknown> | undefined;
  const id = athlete && typeof athlete.id === 'number' && Number.isSafeInteger(athlete.id) && athlete.id > 0 ? athlete.id : null;
  return {
    accessToken,
    refreshToken,
    expiresAt: expiresAtSec * 1000,
    athleteId: id,
    scope: typeof b.scope === 'string' ? b.scope : null,
  };
}

async function tokenRequest(
  config: StravaConfig,
  params: Record<string, string>,
  fetchFn: FetchLike
): Promise<TokenExchange> {
  const res = await fetchFn(STRAVA_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...params }).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new StravaHttpError(res.status, `Strava token endpoint answered ${res.status}`);
  }
  const parsed = parseTokenBody(await res.json().catch(() => null));
  if (!parsed) throw new StravaHttpError(502, 'Strava token response was not understood');
  return parsed;
}

export function exchangeCode(config: StravaConfig, code: string, fetchFn: FetchLike = fetch): Promise<TokenExchange> {
  return tokenRequest(config, { code, grant_type: 'authorization_code' }, fetchFn);
}

/**
 * Strava returns the same access token while it has more than an hour left, otherwise a new one;
 * the refresh token may change too, and the old one stops working as soon as a new one is issued.
 */
export function refreshTokens(config: StravaConfig, refreshToken: string, fetchFn: FetchLike = fetch): Promise<TokenExchange> {
  return tokenRequest(config, { refresh_token: refreshToken, grant_type: 'refresh_token' }, fetchFn);
}

/** Best effort: Strava answers 200 whether or not the token was known. Revoking either token revokes both. */
export async function revokeToken(config: StravaConfig, token: string, fetchFn: FetchLike = fetch): Promise<boolean> {
  try {
    const res = await fetchFn(STRAVA_REVOKE_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${btoa(`${config.clientId}:${config.clientSecret}`)}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ token }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

/** What the browser receives per activity: enough to draw it, nothing else. */
export interface StravaActivityLine {
  id: string;
  sport: 'run' | 'bike' | 'other';
  /** ISO start time (UTC). */
  start: string | null;
  /** Strava's summary polyline (Google polyline, precision 5). */
  p: string;
}

const RUN_TYPES = new Set(['Run', 'TrailRun', 'VirtualRun']);
const BIKE_TYPES = new Set([
  'Ride',
  'MountainBikeRide',
  'GravelRide',
  'EBikeRide',
  'EMountainBikeRide',
  'VirtualRide',
  'Velomobile',
  'Handcycle',
]);
const POLYLINE_RE = /^[\x3f-\x7e]{1,100000}$/;
const ID_RE = /^\d{1,20}$/;

export function sportOf(sportType: unknown): StravaActivityLine['sport'] {
  if (typeof sportType !== 'string') return 'other';
  if (RUN_TYPES.has(sportType)) return 'run';
  if (BIKE_TYPES.has(sportType)) return 'bike';
  return 'other';
}

/** Keeps only activities with a map line; drops every other field Strava sends. Never throws. */
export function toActivityLines(body: unknown): StravaActivityLine[] {
  if (!Array.isArray(body)) return [];
  const out: StravaActivityLine[] = [];
  for (const item of body) {
    if (typeof item !== 'object' || item === null) continue;
    const a = item as Record<string, unknown>;
    const id = typeof a.id_str === 'string' ? a.id_str : typeof a.id === 'number' ? String(a.id) : '';
    const map = a.map as Record<string, unknown> | undefined;
    const p = map && typeof map.summary_polyline === 'string' ? map.summary_polyline : '';
    if (!ID_RE.test(id) || !POLYLINE_RE.test(p)) continue;
    const start = typeof a.start_date === 'string' && !Number.isNaN(Date.parse(a.start_date)) ? a.start_date : null;
    out.push({ id, sport: sportOf(a.sport_type ?? a.type), start, p });
  }
  return out;
}

export interface ActivityPage {
  activities: StravaActivityLine[];
  /** True when Strava returned a full page, so there may be another. */
  more: boolean;
}

export async function fetchActivityPage(
  accessToken: string,
  page: number,
  fetchFn: FetchLike = fetch
): Promise<ActivityPage> {
  const url = new URL(`${STRAVA_API_BASE}/athlete/activities`);
  url.searchParams.set('per_page', String(ACTIVITIES_PER_PAGE));
  url.searchParams.set('page', String(page));
  const res = await fetchFn(url.toString(), {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new StravaHttpError(res.status, `Strava activities answered ${res.status}`);
  }
  const body = await res.json().catch(() => null);
  const count = Array.isArray(body) ? body.length : 0;
  return { activities: toActivityLines(body), more: count >= ACTIVITIES_PER_PAGE };
}

/** True when the token still works (used to check a deauthorization event before acting on it). */
export async function tokenStillWorks(accessToken: string, fetchFn: FetchLike = fetch): Promise<boolean | null> {
  try {
    const res = await fetchFn(`${STRAVA_API_BASE}/athlete`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.body?.cancel();
    if (res.ok) return true;
    if (res.status === 401 || res.status === 403) return false;
    return null;
  } catch {
    return null;
  }
}
