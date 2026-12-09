import { pathLengthMeters } from '../../shared/heatmap/geometry';
import type { LngLat } from '../../shared/heatmap/polyline';
import type { PrivacyOptions } from '../../shared/heatmap/privacy';
import { activityDay, buildTrackGeometry, type HeatmapSport } from '../../shared/heatmap/track';

/**
 * Garmin Activity API auto-sync for heatmaps (plan A7.3). Off unless GARMIN_ACTIVITY_SYNC_ENABLED
 * is set; enabling it is a manual owner step after Garmin approves the app.
 *
 * Trust model. Garmin's notifications are not signed, so a POST to this endpoint proves nothing
 * about who sent it. The body is therefore used for exactly two things:
 *   1. a Garmin user id, which only matters if it matches a stored connection that has activity
 *      sync switched on, and
 *   2. (ping notifications) the two numbers of an upload-time window, validated and clamped.
 * Everything that is stored comes from a request we make to Garmin with that user's own token.
 * A forged notification can at worst make us re-fetch a real user's real recent activities,
 * which the upsert then turns into a no-op. Callback URLs in the body are never fetched.
 *
 * ASSUMPTIONS. Garmin's Activity API documentation is partner-gated and was not available when
 * this was written. Everything marked ASSUMPTION below comes from public descriptions of the API
 * and must be checked against the partner documentation before the flag is turned on.
 */

/** ASSUMPTION: notification bodies are `{ "<summaryType>": [ { "userId": "...", ... } ] }`. */
const ACTIVITY_KEYS = ['activities', 'activityDetails', 'activityFiles', 'manuallyUpdatedActivities'] as const;
/** ASSUMPTION: `{ "deregistrations": [ { "userId" } ] }`. */
const DEREGISTRATION_KEY = 'deregistrations';
/** ASSUMPTION: `{ "userPermissionsChange": [ { "userId", "permissions": [...] } ] }`. */
const PERMISSION_KEY = 'userPermissionsChange';
/** ASSUMPTION: the permission a user grants for activity data is named ACTIVITY_EXPORT. */
export const ACTIVITY_PERMISSION = 'ACTIVITY_EXPORT';

/**
 * ASSUMPTION: activity details are pulled from this endpoint with the user's OAuth2 bearer token
 * and an upload-time window of at most 24 hours, and the answer is a JSON array of
 * `{ activityId, summary: { activityType, startTimeInSeconds }, samples: [ { latitudeInDegree,
 * longitudeInDegree } ] }`.
 */
export const GARMIN_ACTIVITY_DETAILS_URL = 'https://apis.garmin.com/wellness-api/rest/activityDetails';
export const GARMIN_USER_ID_URL = 'https://apis.garmin.com/partner-gateway/rest/user/id';
export const GARMIN_PERMISSIONS_URL = 'https://apis.garmin.com/partner-gateway/rest/user/permissions';

const GARMIN_USER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ACTIVITY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_WINDOW_SEC = 86_400;
const MAX_WINDOW_AGE_SEC = 30 * 86_400;
export const MAX_USERS_PER_NOTIFICATION = 20;
const MAX_ACTIVITIES_PER_PULL = 25;
const MAX_SAMPLES_PER_ACTIVITY = 200_000;
export const MAX_PULL_BYTES = 24 * 1024 * 1024;

export interface SyncWindow {
  startSec: number;
  endSec: number;
}

export interface ParsedNotification {
  /** Garmin user ids with new activity data, each with the window to pull. */
  sync: Array<{ garminUserId: string; window: SyncWindow | null }>;
  deregistrations: string[];
  permissionChanges: string[];
}

function userIdOf(item: unknown): string | null {
  if (typeof item !== 'object' || item === null) return null;
  const id = (item as Record<string, unknown>).userId;
  return typeof id === 'string' && GARMIN_USER_ID_RE.test(id) ? id : null;
}

/**
 * Reads the two window numbers out of a ping's callback URL. The URL itself is never requested:
 * only `uploadStartTimeInSeconds` / `uploadEndTimeInSeconds` are taken, and only if the URL is
 * Garmin's and the numbers describe a sane window.
 */
export function windowFromCallback(value: unknown, nowSec: number): SyncWindow | null {
  if (typeof value !== 'string' || value.length > 1000) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname !== 'apis.garmin.com') return null;
  const start = Number(url.searchParams.get('uploadStartTimeInSeconds'));
  const end = Number(url.searchParams.get('uploadEndTimeInSeconds'));
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  if (end <= start || end - start > MAX_WINDOW_SEC) return null;
  if (end > nowSec + 300 || start < nowSec - MAX_WINDOW_AGE_SEC) return null;
  return { startSec: start, endSec: end };
}

/** Never throws; anything unexpected is ignored. */
export function parseNotification(body: unknown, nowSec: number): ParsedNotification {
  const out: ParsedNotification = { sync: [], deregistrations: [], permissionChanges: [] };
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return out;
  const record = body as Record<string, unknown>;

  const seen = new Map<string, SyncWindow | null>();
  for (const key of ACTIVITY_KEYS) {
    const items = record[key];
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const id = userIdOf(item);
      if (!id) continue;
      const window = windowFromCallback((item as Record<string, unknown>).callbackURL, nowSec);
      // Two notifications for one user in a body: fall back to the default window for both.
      seen.set(id, seen.has(id) ? null : window);
      if (seen.size >= MAX_USERS_PER_NOTIFICATION) break;
    }
  }
  for (const [garminUserId, window] of seen) out.sync.push({ garminUserId, window });

  const ids = (key: string): string[] => {
    const items = record[key];
    if (!Array.isArray(items)) return [];
    const list = new Set<string>();
    for (const item of items) {
      const id = userIdOf(item);
      if (id) list.add(id);
      if (list.size >= MAX_USERS_PER_NOTIFICATION) break;
    }
    return [...list];
  };
  out.deregistrations = ids(DEREGISTRATION_KEY);
  out.permissionChanges = ids(PERMISSION_KEY);
  return out;
}

/** One row for `heatmap_tracks`, minus `user_id`. */
export interface GarminTrackRow {
  source: 'garmin_webhook';
  external_activity_id: string;
  sport: HeatmapSport;
  started_at: string | null;
  encoded_polyline: string;
  bbox: [number, number, number, number];
  distance_meters: number;
}

/** ASSUMPTION: Garmin activity type names contain these words (RUNNING, TRAIL_RUNNING, CYCLING...). */
export function sportFromGarminType(type: unknown): HeatmapSport {
  if (typeof type !== 'string') return 'other';
  const t = type.toUpperCase();
  if (/RUN|WALK|HIK|TREK/.test(t)) return 'run';
  if (/CYCL|BIK|RIDE/.test(t)) return 'bike';
  return 'other';
}

/**
 * Turns Garmin's activity-details answer into rows, with the user's privacy settings applied
 * before a row exists. Never throws; activities without usable positions (indoor, manual) and
 * activities entirely inside a privacy zone yield nothing.
 */
export function rowsFromActivityDetails(details: unknown, privacy: PrivacyOptions): GarminTrackRow[] {
  if (!Array.isArray(details)) return [];
  const rows: GarminTrackRow[] = [];
  const seen = new Set<string>();
  for (const detail of details.slice(0, MAX_ACTIVITIES_PER_PULL)) {
    if (typeof detail !== 'object' || detail === null) continue;
    const d = detail as Record<string, unknown>;
    const summary = (typeof d.summary === 'object' && d.summary !== null ? d.summary : {}) as Record<string, unknown>;
    const rawId = d.activityId ?? summary.activityId ?? d.summaryId;
    const id = typeof rawId === 'number' && Number.isSafeInteger(rawId) ? String(rawId) : rawId;
    if (typeof id !== 'string' || !ACTIVITY_ID_RE.test(id) || seen.has(id)) continue;
    if (!Array.isArray(d.samples)) continue;

    const coords: LngLat[] = [];
    for (const sample of d.samples.slice(0, MAX_SAMPLES_PER_ACTIVITY)) {
      if (typeof sample !== 'object' || sample === null) continue;
      const { latitudeInDegree: lat, longitudeInDegree: lng } = sample as Record<string, unknown>;
      if (
        typeof lat !== 'number' ||
        typeof lng !== 'number' ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        Math.abs(lat) > 90 ||
        Math.abs(lng) > 180 ||
        (lat === 0 && lng === 0)
      ) {
        continue;
      }
      coords.push([lng, lat]);
    }
    if (coords.length < 2 || pathLengthMeters(coords) < 1) continue;
    const geometry = buildTrackGeometry(coords, privacy);
    if (!geometry) continue;
    seen.add(id);
    const startSec = summary.startTimeInSeconds;
    rows.push({
      source: 'garmin_webhook',
      external_activity_id: `garmin-${id}`,
      sport: sportFromGarminType(summary.activityType),
      started_at: activityDay(typeof startSec === 'number' ? startSec * 1000 : undefined),
      encoded_polyline: geometry.encoded,
      bbox: geometry.bbox,
      distance_meters: geometry.distanceMeters,
    });
  }
  return rows;
}

export type AccessTokens = { accessToken: string; spareAccessToken?: string };
export type AccessLookup = { kind: 'ok'; tokens: AccessTokens } | { kind: 'none' | 'dead' | 'unavailable' };

export interface GarminSyncDeps {
  /** The Wayline account connected to this Garmin user, if any. Rejects when unreachable. */
  findConnection(garminUserId: string): Promise<{ userId: string; activitySyncEnabled: boolean } | null>;
  isPro(userId: string): Promise<boolean>;
  access(userId: string): Promise<AccessLookup>;
  /** A GET to Garmin with this bearer token. */
  garminGet(url: string, accessToken: string): Promise<Response>;
  /**
   * The user's privacy settings. Must REJECT when they cannot be read: `null` means "this user
   * has saved none", and nothing may ever be inserted untrimmed because a read failed.
   */
  privacy(userId: string): Promise<PrivacyOptions | null>;
  upsertTracks(userId: string, rows: GarminTrackRow[]): Promise<void>;
  setActivitySync(userId: string, enabled: boolean): Promise<void>;
  deleteConnection(userId: string): Promise<void>;
  /** Per-Garmin-user rate limit. */
  allow(garminUserId: string): Promise<boolean>;
  nowMs(): number;
}

export interface SyncReport {
  pulled: number;
  inserted: number;
  ignored: number;
  deregistered: number;
  syncDisabled: number;
  failed: number;
}

async function getWithTokens(
  deps: GarminSyncDeps,
  url: string,
  tokens: AccessTokens
): Promise<Response> {
  const first = await deps.garminGet(url, tokens.accessToken);
  if (first.status !== 401 || !tokens.spareAccessToken) return first;
  await first.body?.cancel();
  return deps.garminGet(url, tokens.spareAccessToken);
}

/** Reads a response body as JSON, refusing anything larger than `maxBytes`. */
async function readJsonCapped(res: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > maxBytes) {
    await res.body?.cancel();
    throw new Error('response too large');
  }
  if (!res.body) return JSON.parse(await res.text()) as unknown;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('response too large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

async function syncUser(
  garminUserId: string,
  window: SyncWindow | null,
  deps: GarminSyncDeps,
  report: SyncReport
): Promise<void> {
  const connection = await deps.findConnection(garminUserId);
  // Unknown Garmin user, or one who has not opted in: the notification is ignored entirely.
  if (!connection || !connection.activitySyncEnabled) {
    report.ignored += 1;
    return;
  }
  if (!(await deps.allow(garminUserId)) || !(await deps.isPro(connection.userId))) {
    report.ignored += 1;
    return;
  }
  const access = await deps.access(connection.userId);
  if (access.kind !== 'ok') {
    report.failed += 1;
    return;
  }

  const nowSec = Math.floor(deps.nowMs() / 1000);
  const range = window ?? { startSec: nowSec - MAX_WINDOW_SEC, endSec: nowSec };
  const url = `${GARMIN_ACTIVITY_DETAILS_URL}?uploadStartTimeInSeconds=${range.startSec}&uploadEndTimeInSeconds=${range.endSec}`;
  const res = await getWithTokens(deps, url, access.tokens);
  if (!res.ok) {
    await res.body?.cancel();
    report.failed += 1;
    return;
  }
  const details = await readJsonCapped(res, MAX_PULL_BYTES);
  report.pulled += 1;

  // Read after the pull and immediately before the insert, so a zone saved a moment ago applies.
  const privacy = (await deps.privacy(connection.userId)) ?? { zones: [] };
  const rows = rowsFromActivityDetails(details, privacy);
  if (rows.length === 0) return;
  await deps.upsertTracks(connection.userId, rows);
  report.inserted += rows.length;
}

/**
 * A deregistration notice is as unsigned as any other, so it is only a hint to go and look: the
 * connection is removed when Garmin itself no longer accepts the user's token (or it can no
 * longer be refreshed). A forged notice for a healthy connection changes nothing.
 */
async function verifyDeregistration(garminUserId: string, deps: GarminSyncDeps, report: SyncReport): Promise<void> {
  const connection = await deps.findConnection(garminUserId);
  if (!connection) {
    report.ignored += 1;
    return;
  }
  const access = await deps.access(connection.userId);
  if (access.kind === 'dead') {
    await deps.deleteConnection(connection.userId);
    report.deregistered += 1;
    return;
  }
  if (access.kind !== 'ok') {
    report.ignored += 1;
    return;
  }
  const res = await getWithTokens(deps, GARMIN_USER_ID_URL, access.tokens);
  await res.body?.cancel();
  if (res.status === 401 || res.status === 403) {
    await deps.deleteConnection(connection.userId);
    report.deregistered += 1;
  } else {
    report.ignored += 1;
  }
}

/** Re-reads the user's permissions from Garmin; sync is switched off when activity access is gone. */
async function verifyPermissions(garminUserId: string, deps: GarminSyncDeps, report: SyncReport): Promise<void> {
  const connection = await deps.findConnection(garminUserId);
  if (!connection || !connection.activitySyncEnabled) {
    report.ignored += 1;
    return;
  }
  const access = await deps.access(connection.userId);
  if (access.kind !== 'ok') {
    report.ignored += 1;
    return;
  }
  const permissions = await fetchPermissions(deps, access.tokens);
  if (permissions && !permissions.includes(ACTIVITY_PERMISSION)) {
    await deps.setActivitySync(connection.userId, false);
    report.syncDisabled += 1;
  } else {
    report.ignored += 1;
  }
}

/** The permissions Garmin reports for this user, or null when it could not be asked. */
export async function fetchPermissions(
  deps: Pick<GarminSyncDeps, 'garminGet'>,
  tokens: AccessTokens
): Promise<string[] | null> {
  const res = await getWithTokens(deps as GarminSyncDeps, GARMIN_PERMISSIONS_URL, tokens);
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  try {
    const body = (await res.json()) as { permissions?: unknown };
    if (!Array.isArray(body.permissions)) return null;
    return body.permissions.filter((p): p is string => typeof p === 'string');
  } catch {
    return null;
  }
}

/** Processes one notification. Never throws: each user's failure is counted and the rest go on. */
export async function processNotification(
  parsed: ParsedNotification,
  deps: GarminSyncDeps
): Promise<SyncReport> {
  const report: SyncReport = { pulled: 0, inserted: 0, ignored: 0, deregistered: 0, syncDisabled: 0, failed: 0 };
  const guard = async (work: Promise<void>): Promise<void> => {
    try {
      await work;
    } catch {
      report.failed += 1;
    }
  };
  for (const id of parsed.deregistrations) await guard(verifyDeregistration(id, deps, report));
  for (const id of parsed.permissionChanges) await guard(verifyPermissions(id, deps, report));
  for (const { garminUserId, window } of parsed.sync) await guard(syncUser(garminUserId, window, deps, report));
  return report;
}
