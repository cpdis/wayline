import { garminAccountAccess, garminApiFetch } from '../../api/garmin';
import type { RoomAccessProbe } from '../room/routes';
import { sanitizeTrimEnds, sanitizeZones, type PrivacyOptions } from '../../shared/heatmap/privacy';
import type { Env } from '../env';
import { getAuthedUser, getEntitlements, isUuid, lookupSubscription, requireProUser } from '../lib/auth';
import { getClientIp, guardApiRequest } from '../lib/guard';
import { adminRest, adminRpc } from '../lib/supabaseAdmin';
import { crewHeatmap, type CrewDeps } from './crew';
import {
  ACTIVITY_PERMISSION,
  fetchPermissions,
  parseNotification,
  processNotification,
  type AccessLookup,
  type GarminSyncDeps,
  type GarminTrackRow,
} from './garminSync';

/**
 * Heatmap endpoints (Worker only):
 *
 *   GET  /api/rooms-heatmap/:roomId   crew heatmap: merged tracks of the room's sharers (crew.ts).
 *                                     Deliberately outside /api/rooms/*, which the room router owns.
 *   GET  /api/heatmap/garmin-sync     is Garmin auto-sync on for this account?
 *   POST /api/heatmap/garmin-sync     { enabled } turn it on or off
 *   POST /api/garmin/activity         Garmin Activity API notifications (garminSync.ts)
 *
 * The last three exist only when GARMIN_ACTIVITY_SYNC_ENABLED is "1" or "true"; otherwise they
 * answer 404 and the SPA shows no Garmin sync UI. Setting the flag is a manual owner step after
 * Garmin approves Activity API access (plan A7.3).
 *
 * Privacy zones never pass through the SPA-facing endpoints here: the browser reads and writes
 * `heatmap_settings` straight to Supabase under RLS. The only server-side read is in the Garmin
 * notification job, with the service role, to trim a pushed activity before it is stored.
 */

const CREW_PATH_RE = /^\/api\/rooms-heatmap\/([^/]+)\/?$/;
const SYNC_PATH = '/api/heatmap/garmin-sync';
const NOTIFY_PATH = '/api/garmin/activity';
const MAX_NOTIFICATION_BYTES = 4 * 1024 * 1024;
/** Upper bound on one notification's background work (Garmin pulls and Supabase writes). */
const JOB_TIMEOUT_MS = 25_000;
const GARMIN_USER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

const notFound = (): Response => json({ error: 'Not found' }, 404);
const methodNotAllowed = (allow: string): Response => json({ error: 'Method not allowed' }, 405, { Allow: allow });

export function garminActivitySyncEnabled(env: Pick<Env, 'GARMIN_ACTIVITY_SYNC_ENABLED'>): boolean {
  const flag = (env.GARMIN_ACTIVITY_SYNC_ENABLED ?? '').trim().toLowerCase();
  return flag === '1' || flag === 'true';
}

async function restJson<T>(env: Env, path: string, init?: RequestInit): Promise<T> {
  const res = await adminRest(env, path, init);
  if (!res) throw new Error('Supabase is not configured');
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`Supabase answered ${res.status}`);
  }
  return (res.status === 204 ? null : await res.json()) as T;
}

async function restOk(env: Env, path: string, init: RequestInit): Promise<void> {
  const res = await adminRest(env, path, init);
  if (!res) throw new Error('Supabase is not configured');
  await res.body?.cancel();
  if (!res.ok) throw new Error(`Supabase answered ${res.status}`);
}

// --- Crew heatmap ---------------------------------------------------------------------------------

function crewDeps(env: Env): CrewDeps {
  return {
    async isSharer(roomId, userId) {
      if (!isUuid(userId)) return false;
      // roomId has passed isValidRoomId ([A-Za-z0-9_-]), so it is safe inside a filter.
      const rows = await restJson<unknown[]>(
        env,
        `room_heatmap_shares?select=room_id&room_id=eq.${roomId}&user_id=eq.${userId.toLowerCase()}&limit=1`
      );
      return Array.isArray(rows) && rows.length === 1;
    },
    async hasOwnTracks(userId) {
      if (!isUuid(userId)) return false;
      const rows = await restJson<unknown[]>(
        env,
        `heatmap_tracks?select=id&user_id=eq.${userId.toLowerCase()}&limit=1`
      );
      return Array.isArray(rows) && rows.length === 1;
    },
    async isInRoom(roomId, userId) {
      const target = new URL('https://room.internal/access');
      target.searchParams.set('room', roomId);
      const res = await env.ROUTE_ROOMS.get(env.ROUTE_ROOMS.idFromName(roomId)).fetch(
        new Request(target, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ editToken: null, presentUserId: userId }),
        })
      );
      if (!res.ok) throw new Error(`Room answered ${res.status}`);
      const probe = (await res.json()) as RoomAccessProbe;
      return probe.present === true;
    },
    async aggregate(roomId) {
      const res = await adminRpc(env, 'room_heatmap_tracks', { p_room_id: roomId });
      if (!res) throw new Error('Supabase is not configured');
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`Supabase answered ${res.status}`);
      }
      return res.json();
    },
    now: () => Date.now(),
  };
}

async function handleCrew(request: Request, env: Env, rawRoomId: string): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed('GET');
  const blocked = await guardApiRequest(request, 'rooms-heatmap', 30);
  if (blocked) return blocked;
  let roomId: string;
  try {
    roomId = decodeURIComponent(rawRoomId);
  } catch {
    return json({ error: 'Invalid room', code: 'invalid_room' }, 400);
  }
  const auth = await requireProUser(request, env);
  if (auth instanceof Response) return auth;
  const result = await crewHeatmap(roomId, auth.user.userId, crewDeps(env));
  if (result.status !== 200) return json({ error: result.error, code: result.code }, result.status);
  return json(result.payload, 200, { 'Cache-Control': 'private, no-store' });
}

// --- Garmin auto-sync: per-user switch ---------------------------------------------------------------

interface ConnectionRow {
  user_id: string;
  garmin_user_id: string | null;
  activity_sync_enabled: boolean;
}

async function connectionOf(env: Env, userId: string): Promise<ConnectionRow | null> {
  const rows = await restJson<ConnectionRow[]>(
    env,
    `garmin_connections?select=user_id,garmin_user_id,activity_sync_enabled&user_id=eq.${userId.toLowerCase()}&limit=1`
  );
  return rows[0] ?? null;
}

async function accessFor(userId: string): Promise<AccessLookup> {
  try {
    const access = await garminAccountAccess(userId);
    if (access.kind !== 'ok') return { kind: access.kind };
    return {
      kind: 'ok',
      tokens: { accessToken: access.accessToken, spareAccessToken: access.spareAccessToken },
    };
  } catch {
    return { kind: 'unavailable' };
  }
}

const garminGet = (url: string, accessToken: string): Promise<Response> =>
  garminApiFetch(url, { method: 'GET', headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' } });

async function setActivitySync(env: Env, userId: string, enabled: boolean): Promise<void> {
  await restOk(env, `garmin_connections?user_id=eq.${userId.toLowerCase()}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ activity_sync_enabled: enabled }),
  });
}

async function handleSyncSetting(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST') return methodNotAllowed('GET, POST');
  const blocked = await guardApiRequest(request, 'heatmap-garmin-sync', 30);
  if (blocked) return blocked;
  const user = await getAuthedUser(request, env);
  if (!user) return json({ error: 'Sign in required', code: 'sign_in_required' }, 401);

  let row: ConnectionRow | null;
  try {
    row = await connectionOf(env, user.userId);
  } catch {
    return json({ error: 'Garmin sync is unavailable right now.', code: 'unavailable' }, 503);
  }
  // A connection only matches Garmin's notifications once it knows the Garmin user id.
  const connected = Boolean(row?.garmin_user_id);

  if (request.method === 'GET') {
    return json({ connected, enabled: connected && row?.activity_sync_enabled === true });
  }

  let enabled: unknown;
  try {
    const text = await request.text();
    enabled = text.length <= 200 ? (JSON.parse(text) as { enabled?: unknown }).enabled : undefined;
  } catch {
    enabled = undefined;
  }
  if (typeof enabled !== 'boolean') return json({ error: 'Invalid request', code: 'invalid_request' }, 400);

  try {
    if (!enabled) {
      // Turning it off never needs Pro: a lapsed account must be able to stop the sync.
      if (row) await setActivitySync(env, user.userId, false);
      return json({ connected, enabled: false });
    }

    const entitlements = await getEntitlements(user.userId, env);
    if (!entitlements.isPro) return json({ error: 'Wayline Pro required', code: 'pro_required' }, 402);
    if (!connected) {
      return json(
        { error: 'Connect Garmin to your Wayline account first (Export, Send to Garmin).', code: 'garmin_not_connected' },
        409
      );
    }
    const access = await accessFor(user.userId);
    if (access.kind === 'dead' || access.kind === 'none') {
      return json({ error: 'Your Garmin connection expired. Reconnect Garmin and try again.', code: 'garmin_not_connected' }, 409);
    }
    if (access.kind !== 'ok') return json({ error: 'Garmin did not respond. Try again in a moment.', code: 'garmin_unreachable' }, 502);
    const permissions = await fetchPermissions({ garminGet }, access.tokens);
    if (!permissions) return json({ error: 'Garmin did not respond. Try again in a moment.', code: 'garmin_unreachable' }, 502);
    if (!permissions.includes(ACTIVITY_PERMISSION)) {
      return json(
        {
          error: 'Garmin is not sharing activities with Wayline. Reconnect Garmin and allow activity access.',
          code: 'garmin_permission_missing',
        },
        409
      );
    }
    await setActivitySync(env, user.userId, true);
    return json({ connected: true, enabled: true });
  } catch {
    return json({ error: 'Garmin sync is unavailable right now.', code: 'unavailable' }, 503);
  }
}

// --- Garmin notifications ---------------------------------------------------------------------------

function syncDeps(env: Env): GarminSyncDeps {
  return {
    async findConnection(garminUserId) {
      if (!GARMIN_USER_ID_RE.test(garminUserId)) return null;
      const rows = await restJson<ConnectionRow[]>(
        env,
        `garmin_connections?select=user_id,garmin_user_id,activity_sync_enabled&garmin_user_id=eq.${garminUserId}&limit=1`
      );
      const row = rows[0];
      if (!row || !isUuid(row.user_id) || row.garmin_user_id !== garminUserId) return null;
      return { userId: row.user_id, activitySyncEnabled: row.activity_sync_enabled === true };
    },
    async isPro(userId) {
      // "Could not find out" is not Pro here: nothing is stored on a guess.
      const lookup = await lookupSubscription(userId, env);
      return lookup.ok && (await getEntitlements(userId, env)).isPro;
    },
    access: accessFor,
    garminGet,
    async privacy(userId): Promise<PrivacyOptions | null> {
      // Throws on any failure, so a pushed activity is dropped instead of stored untrimmed.
      const rows = await restJson<Array<{ privacy_zones: unknown; trim_ends_m: unknown }>>(
        env,
        `heatmap_settings?select=privacy_zones,trim_ends_m&user_id=eq.${userId.toLowerCase()}&limit=1`
      );
      const row = rows[0];
      if (!row) return null;
      return { zones: sanitizeZones(row.privacy_zones), trimEndsM: sanitizeTrimEnds(row.trim_ends_m) };
    },
    async upsertTracks(userId, rows: GarminTrackRow[]) {
      await restOk(env, 'heatmap_tracks?on_conflict=user_id,source,external_activity_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(rows.map((row) => ({ user_id: userId.toLowerCase(), ...row }))),
      });
    },
    setActivitySync: (userId, enabled) => setActivitySync(env, userId, enabled),
    async deleteConnection(userId) {
      await restOk(env, `garmin_connections?user_id=eq.${userId.toLowerCase()}`, { method: 'DELETE' });
    },
    async allow(garminUserId) {
      try {
        return (await env.RATE_LIMIT_60.limit({ key: `garmin-activity-user:${garminUserId}` })).success;
      } catch {
        return true;
      }
    },
    nowMs: () => Date.now(),
  };
}

async function readCapped(request: Request, maxBytes: number): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > maxBytes) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

async function handleNotification(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  // Garmin probes the URL when it is configured.
  if (request.method === 'GET') return json({ ok: true });
  if (request.method !== 'POST') return methodNotAllowed('GET, POST');

  // Garmin's servers send no Origin, so the browser-origin guard does not apply; the caller's IP
  // is rate limited instead (Garmin retries a 429 later; a flood from elsewhere is shed here).
  try {
    const { success } = await env.RATE_LIMIT_120.limit({ key: `garmin-activity:${getClientIp(request)}` });
    if (!success) return json({ error: 'Rate limit exceeded' }, 429, { 'Retry-After': '60' });
  } catch {
    // Limiter unavailable: carry on, the per-user limit still applies.
  }

  let parsed;
  try {
    const text = await readCapped(request, MAX_NOTIFICATION_BYTES);
    parsed = parseNotification(text ? (JSON.parse(text) as unknown) : null, Math.floor(Date.now() / 1000));
  } catch {
    parsed = null;
  }
  // Always 200, quickly: Garmin retries anything else, and a body we cannot read will not get
  // better. The work happens after the response, bounded in time.
  if (parsed && parsed.sync.length + parsed.deregistrations.length + parsed.permissionChanges.length > 0) {
    const job = processNotification(parsed, syncDeps(env)).then(
      (report) => console.log('garmin activity notification', JSON.stringify(report)),
      (err: unknown) => console.error('garmin activity notification failed', err)
    );
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, JOB_TIMEOUT_MS));
    ctx.waitUntil(Promise.race([job, timeout]));
  }
  return json({ ok: true });
}

/** Routes heatmap endpoints; null when the path is not one of them. */
export async function handleHeatmapRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response | null> {
  const pathname = new URL(request.url).pathname.replace(/\/+$/, '');
  const crew = CREW_PATH_RE.exec(pathname);
  if (crew?.[1]) return handleCrew(request, env, crew[1]);
  if (pathname === SYNC_PATH) {
    return garminActivitySyncEnabled(env) ? handleSyncSetting(request, env) : notFound();
  }
  if (pathname === NOTIFY_PATH) {
    return garminActivitySyncEnabled(env) ? handleNotification(request, env, ctx) : notFound();
  }
  return null;
}
