import { useCallback, useEffect, useRef, useState } from 'react';
import { ROUTE_SHAPE_MAX_LENGTH } from './routeShape';
import type { User } from '@supabase/supabase-js';
import type { Sport } from '../types/route';
import { isSupabaseConfigured, supabase } from './supabase';
import { countNewAccount } from './visitCounter';

export interface SavedRouteSummary {
  roomId: string;
  title: string;
  sport: Sport;
  distanceMeters: number;
  ascentMeters: number;
  waypointCount: number;
  pinned: boolean;
  updatedAt: string;
  /** Route-library folder (Pro). Synced with the row; LWW like every other field. */
  folder: string | null;
  /** Route-library tags (Pro). Synced with the row; LWW like every other field. */
  tags: string[];
  /** Thumbnail line of the Main route (encoded polyline, lib/routeShape.ts); null if none yet. */
  shape?: string | null;
  /**
   * Local-only: the server refused to store this route (free cloud-sync limit or another
   * plan rule). It stays in the local list and is never dropped; a full sync tries it once
   * more, single-route writes skip it. Never sent to the cloud.
   */
  cloudRejected?: boolean;
}

export type TombstoneMap = Record<string, string>;

export const MAX_FOLDER_LENGTH = 40;
export const MAX_TAG_LENGTH = 24;
export const MAX_TAGS = 12;
/** Supabase Auth email OTP length (Dashboard → Auth → Email → OTP length). */
export const OTP_CODE_LENGTH = 8;

const STORAGE_ANON_ROUTES = 'wayline:saved_routes_v1';
const STORAGE_USER_ROUTES_PREFIX = 'wayline:saved_routes_user_v1:';
const STORAGE_TOMBSTONES_PREFIX = 'wayline:saved_routes_tombstones_v1:';
const STORAGE_LAST_ROOM = 'wayline:last_room_v1';
/** Device-side list cap (and cloud fetch page). The plan cap (10 free) is enforced by Postgres. */
const MAX_SAVED_ROUTES = 500;
const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface CloudSavedRouteRow {
  user_id: string;
  room_id: string;
  title: string;
  sport: string;
  distance_m: number;
  ascent_m: number;
  waypoint_count: number;
  pinned: boolean;
  updated_at: string;
  /** Absent until the route-library migration (`folder text`, `tags text[]`) is applied. */
  folder?: string | null;
  tags?: string[] | null;
  /** Absent until the route-shape migration (`shape text`) is applied. */
  shape?: string | null;
}

const BASE_COLUMNS =
  'user_id, room_id, title, sport, distance_m, ascent_m, waypoint_count, pinned, updated_at';
const LIBRARY_COLUMNS = `${BASE_COLUMNS}, folder, tags, shape`;

/** Minimal error shape returned by supabase-js / PostgREST. */
export interface CloudError {
  code?: string;
  message?: string;
  details?: string | null;
  hint?: string | null;
}

/**
 * The `saved_routes` operations sync needs. Wrapping supabase-js keeps the sync logic testable
 * with a fake (see savedRoutes.test.ts).
 */
export interface SavedRoutesCloud {
  select(
    userId: string,
    columns: string,
    limit: number
  ): Promise<{ data: CloudSavedRouteRow[] | null; error: CloudError | null }>;
  upsert(rows: CloudSavedRouteRow[]): Promise<{ error: CloudError | null }>;
  remove(userId: string, roomIds: string[]): Promise<{ error: CloudError | null }>;
}

function errorText(err: CloudError): string {
  return `${err.message ?? ''} ${err.details ?? ''} ${err.hint ?? ''}`;
}

/**
 * True when PostgREST/Postgres rejected the request because the `folder`/`tags` columns do not
 * exist yet (migration not applied): Postgres `42703 undefined_column`, or PostgREST's schema
 * cache miss `PGRST204` / `PGRST100`-style messages naming the column.
 */
export function isUnknownLibraryColumnError(err: CloudError | null | undefined): boolean {
  if (!err) return false;
  const text = errorText(err);
  if (err.code === '42703') return true; // only folder/tags can be missing from our column lists
  return /column/i.test(text) && /\b(folder|tags|shape)\b/i.test(text);
}

/**
 * True when the server refused the write on purpose (the free-plan cap trigger, a Pro-only
 * column rule, or row-level security), as opposed to a transient/network failure. Such a write
 * must not be retried in a loop.
 */
export function isSavedRouteRejectedError(err: CloudError | null | undefined): boolean {
  if (!err) return false;
  // P0001 raise_exception (trigger), 23514 check_violation, 42501 insufficient_privilege (RLS)
  if (err.code === 'P0001' || err.code === '23514' || err.code === '42501') return true;
  return /saved[_ ]?routes?[_ ]?limit|route limit|limit (of|reached)|free plan|requires? pro|upgrade/i.test(
    errorText(err)
  );
}

/** Per-session knowledge of whether the cloud table has the route-library columns. */
let libraryColumnsState: 'unknown' | 'present' | 'missing' = 'unknown';
const libraryColumnListeners = new Set<() => void>();

function setLibraryColumnsState(next: 'present' | 'missing'): void {
  if (libraryColumnsState === next) return;
  // Once missing, stay missing for the session (no flapping between requests).
  if (libraryColumnsState === 'missing') return;
  libraryColumnsState = next;
  for (const l of libraryColumnListeners) l();
}

/** False once a request proved the `folder`/`tags` columns are missing (session-wide). */
export function libraryColumnsAvailable(): boolean {
  return libraryColumnsState !== 'missing';
}

/** Test hook: forget what we learned about the cloud schema. */
export function resetLibraryColumnsStateForTests(): void {
  libraryColumnsState = 'unknown';
}

function routesStorageKey(userId: string | null): string {
  return userId ? `${STORAGE_USER_ROUTES_PREFIX}${userId}` : STORAGE_ANON_ROUTES;
}

function tombstonesStorageKey(userId: string | null): string {
  return `${STORAGE_TOMBSTONES_PREFIX}${userId ?? 'anon'}`;
}

export function sortRoutes(routes: SavedRouteSummary[]): SavedRouteSummary[] {
  return [...routes].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  });
}

function fromCloudRow(row: CloudSavedRouteRow): SavedRouteSummary {
  return {
    roomId: row.room_id,
    title: row.title || 'Untitled Course',
    sport: row.sport === 'bike' ? 'bike' : 'run',
    distanceMeters: Number.isFinite(row.distance_m) ? row.distance_m : 0,
    ascentMeters: Number.isFinite(row.ascent_m) ? row.ascent_m : 0,
    waypointCount: Number.isFinite(row.waypoint_count) ? row.waypoint_count : 0,
    pinned: Boolean(row.pinned),
    updatedAt: row.updated_at || new Date().toISOString(),
    folder: normalizeFolder(row.folder),
    tags: normalizeTags(row.tags),
    shape: normalizeShape(row.shape),
  };
}

/** A shape string the thumbnail can draw, or null. */
export function normalizeShape(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= ROUTE_SHAPE_MAX_LENGTH ? value : null;
}

export function toCloudRow(
  userId: string,
  r: SavedRouteSummary,
  includeLibrary = libraryColumnsAvailable()
): CloudSavedRouteRow {
  const row: CloudSavedRouteRow = {
    user_id: userId,
    room_id: r.roomId,
    title: r.title.trim() || 'Untitled Course',
    sport: r.sport === 'bike' ? 'bike' : 'run',
    distance_m: Math.round(r.distanceMeters * 10) / 10,
    ascent_m: Math.round(r.ascentMeters * 10) / 10,
    waypoint_count: Math.max(0, Math.round(r.waypointCount)),
    pinned: Boolean(r.pinned),
    updated_at: r.updatedAt,
  };
  if (includeLibrary) {
    row.folder = normalizeFolder(r.folder);
    row.tags = normalizeTags(r.tags);
    row.shape = normalizeShape(r.shape);
  }
  return row;
}

/** Trims and collapses whitespace; empty means "no folder". */
export function normalizeFolder(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, ' ').trim().slice(0, MAX_FOLDER_LENGTH).trim();
  return clean ? clean : null;
}

/** Trims, drops empties and case-insensitive duplicates, caps count and length. */
export function normalizeTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const tag = raw.replace(/\s+/g, ' ').trim().replace(/^#+\s*/, '').slice(0, MAX_TAG_LENGTH).trim();
    if (!tag) continue;
    const k = tag.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

/** Parses a comma-separated tag field ("gravel, long run, #hills"). */
export function parseTagInput(input: string): string[] {
  return normalizeTags(input.split(','));
}

export function loadLocalSavedRoutes(userId: string | null = null): SavedRouteSummary[] {
  try {
    const raw = localStorage.getItem(routesStorageKey(userId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const valid: SavedRouteSummary[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Partial<SavedRouteSummary>;
      if (typeof obj.roomId !== 'string' || !obj.roomId) continue;
      valid.push({
        roomId: obj.roomId,
        title: typeof obj.title === 'string' && obj.title.trim() ? obj.title : 'Untitled Course',
        sport: obj.sport === 'bike' ? 'bike' : 'run',
        distanceMeters:
          typeof obj.distanceMeters === 'number' && Number.isFinite(obj.distanceMeters)
            ? obj.distanceMeters
            : 0,
        ascentMeters:
          typeof obj.ascentMeters === 'number' && Number.isFinite(obj.ascentMeters)
            ? obj.ascentMeters
            : 0,
        waypointCount:
          typeof obj.waypointCount === 'number' && Number.isFinite(obj.waypointCount)
            ? obj.waypointCount
            : 0,
        pinned: Boolean(obj.pinned),
        updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
        folder: normalizeFolder(obj.folder),
        tags: normalizeTags(obj.tags),
        shape: normalizeShape(obj.shape),
        ...(obj.cloudRejected === true ? { cloudRejected: true } : {}),
      });
    }
    return sortRoutes(valid).slice(0, MAX_SAVED_ROUTES);
  } catch {
    return [];
  }
}

export function saveLocalSavedRoutes(
  routes: SavedRouteSummary[],
  userId: string | null = null
): void {
  try {
    localStorage.setItem(
      routesStorageKey(userId),
      JSON.stringify(sortRoutes(routes).slice(0, MAX_SAVED_ROUTES))
    );
  } catch {
    // Ignore storage quota errors
  }
}

function loadTombstones(userId: string | null): TombstoneMap {
  try {
    const raw = localStorage.getItem(tombstonesStorageKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const now = Date.now();
    const out: TombstoneMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v !== 'string') continue;
      const ts = Date.parse(v);
      if (Number.isFinite(ts) && now - ts <= TOMBSTONE_TTL_MS) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveTombstones(tombstones: TombstoneMap, userId: string | null): void {
  try {
    localStorage.setItem(tombstonesStorageKey(userId), JSON.stringify(tombstones));
  } catch {
    // Ignore storage quota errors
  }
}

/** Whether any list kept on this device, signed in or not, holds the route. */
export function isSavedOnThisDevice(roomId: string): boolean {
  try {
    const userIds = Object.keys(localStorage)
      .filter((key) => key.startsWith(STORAGE_USER_ROUTES_PREFIX))
      .map((key) => key.slice(STORAGE_USER_ROUTES_PREFIX.length));
    return [null, ...userIds].some((id) => loadLocalSavedRoutes(id).some((r) => r.roomId === roomId));
  } catch {
    return false;
  }
}

export function getLastOpenedRoomId(): string | null {
  try {
    const val = localStorage.getItem(STORAGE_LAST_ROOM);
    if (val && /^[a-zA-Z0-9_-]{6,40}$/.test(val)) return val;
  } catch {
    // Ignore storage read errors
  }
  return null;
}

export function setLastOpenedRoomId(roomId: string): void {
  try {
    if (/^[a-zA-Z0-9_-]{6,40}$/.test(roomId)) {
      localStorage.setItem(STORAGE_LAST_ROOM, roomId);
    }
  } catch {
    // Ignore storage write errors
  }
}

export interface MergeResult {
  merged: SavedRouteSummary[];
  toPushToCloud: SavedRouteSummary[];
  toDeleteFromCloud: string[];
  nextTombstones: TombstoneMap;
}

/**
 * Pure Last-Write-Wins + Tombstone merge between local saved routes (scoped strictly
 * to the authenticated user + unowned anonymous routes) and cloud rows.
 *
 * Guarantees (verified by SavedRoutesSync.tla):
 * - Unpinning sticks: `pinned` is taken strictly from the newer `updatedAt` record.
 * - Deletions do not resurrect: a local tombstone suppresses any cloud row with `updatedAt <= deletedAt`
 *   and schedules it for cloud deletion.
 */
export function mergeSavedRoutesState(
  localRoutes: SavedRouteSummary[],
  cloudRoutes: SavedRouteSummary[],
  tombstones: TombstoneMap
): MergeResult {
  const byRoom = new Map<string, SavedRouteSummary>();
  const toPushToCloud: SavedRouteSummary[] = [];
  const toDeleteFromCloud: string[] = [];
  const nextTombstones: TombstoneMap = { ...tombstones };

  for (const c of cloudRoutes) {
    const deletedIso = nextTombstones[c.roomId];
    if (deletedIso) {
      const deletedTs = Date.parse(deletedIso) || 0;
      const cloudTs = Date.parse(c.updatedAt) || 0;
      if (cloudTs <= deletedTs) {
        // Local deletion wins over older or equal cloud state
        toDeleteFromCloud.push(c.roomId);
        continue;
      }
      // Route was explicitly re-saved on another device strictly after deletion
      delete nextTombstones[c.roomId];
    }
    byRoom.set(c.roomId, c);
  }

  for (const l of localRoutes) {
    const deletedIso = nextTombstones[l.roomId];
    if (deletedIso) {
      const deletedTs = Date.parse(deletedIso) || 0;
      const localTs = Date.parse(l.updatedAt) || 0;
      if (localTs <= deletedTs) {
        continue;
      }
      delete nextTombstones[l.roomId];
    }

    const existing = byRoom.get(l.roomId);
    if (!existing) {
      byRoom.set(l.roomId, l);
      toPushToCloud.push(l);
    } else {
      const localTs = Date.parse(l.updatedAt) || 0;
      const cloudTs = Date.parse(existing.updatedAt) || 0;
      if (localTs > cloudTs) {
        // Strict LWW: newer timestamp wins all fields including `pinned` (unpin sticks!)
        byRoom.set(l.roomId, l);
        toPushToCloud.push(l);
      } else if (!existing.shape && l.shape) {
        // The thumbnail line is derived data: keep this device's copy when the cloud row has none.
        byRoom.set(l.roomId, { ...existing, shape: l.shape });
      }
    }
  }

  return {
    merged: sortRoutes(Array.from(byRoom.values())).slice(0, MAX_SAVED_ROUTES),
    toPushToCloud,
    toDeleteFromCloud,
    nextTombstones,
  };
}

/** supabase-js implementation of {@link SavedRoutesCloud}. */
function createSupabaseSavedRoutesCloud(): SavedRoutesCloud | null {
  const client = supabase;
  if (!client) return null;
  return {
    async select(userId, columns, limit) {
      const { data, error } = await client
        .from('saved_routes')
        .select(columns)
        .eq('user_id', userId)
        .order('pinned', { ascending: false })
        .order('updated_at', { ascending: false })
        .limit(limit);
      return { data: (data ?? null) as unknown as CloudSavedRouteRow[] | null, error };
    },
    async upsert(rows) {
      const { error } = await client
        .from('saved_routes')
        .upsert(rows, { onConflict: 'user_id,room_id' });
      return { error };
    },
    async remove(userId, roomIds) {
      const { error } = await client
        .from('saved_routes')
        .delete()
        .eq('user_id', userId)
        .in('room_id', roomIds);
      return { error };
    },
  };
}

const supabaseCloud = createSupabaseSavedRoutesCloud();

/** Fetches the user's cloud rows, retrying without `folder`/`tags` if those columns are missing. */
export async function fetchCloudRoutes(
  cloud: SavedRoutesCloud,
  userId: string
): Promise<SavedRouteSummary[]> {
  if (libraryColumnsAvailable()) {
    const res = await cloud.select(userId, LIBRARY_COLUMNS, MAX_SAVED_ROUTES);
    if (!res.error) {
      setLibraryColumnsState('present');
      return (res.data ?? []).map(fromCloudRow);
    }
    if (!isUnknownLibraryColumnError(res.error)) throw res.error;
    setLibraryColumnsState('missing');
  }
  const res = await cloud.select(userId, BASE_COLUMNS, MAX_SAVED_ROUTES);
  if (res.error) throw res.error;
  return (res.data ?? []).map(fromCloudRow);
}

type WriteOutcome = 'ok' | 'rejected' | 'transient';

async function upsertRows(
  cloud: SavedRoutesCloud,
  userId: string,
  routes: SavedRouteSummary[]
): Promise<WriteOutcome> {
  if (routes.length === 0) return 'ok';
  let res = await cloud.upsert(routes.map((r) => toCloudRow(userId, r)));
  if (res.error && libraryColumnsAvailable() && isUnknownLibraryColumnError(res.error)) {
    setLibraryColumnsState('missing');
    res = await cloud.upsert(routes.map((r) => toCloudRow(userId, r, false)));
  }
  if (!res.error) return 'ok';
  return isSavedRouteRejectedError(res.error) ? 'rejected' : 'transient';
}

export interface PushResult {
  /** Routes the server now holds. */
  synced: Set<string>;
  /** Routes the server refused on purpose (cap or plan rule): keep locally, do not retry now. */
  rejected: Set<string>;
}

/**
 * Writes routes to the cloud with bounded effort and no retry loop:
 * 1. Rows that already exist in the cloud (updates; the cap trigger allows them) in one batch.
 * 2. New rows newest first: one batch, and if the server refuses it, one row at a time until the
 *    first refusal; every row after that is marked rejected without another request.
 * A transient failure stops the pass and leaves the remaining rows unmarked (next sync retries).
 */
export async function pushRoutesToCloud(
  cloud: SavedRoutesCloud,
  userId: string,
  routes: SavedRouteSummary[],
  existingCloudIds: ReadonlySet<string>
): Promise<PushResult> {
  const synced = new Set<string>();
  const rejected = new Set<string>();
  const updates = routes.filter((r) => existingCloudIds.has(r.roomId));
  const inserts = routes
    .filter((r) => !existingCloudIds.has(r.roomId))
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));

  if (updates.length > 0) {
    const outcome = await upsertRows(cloud, userId, updates);
    if (outcome === 'ok') {
      for (const r of updates) synced.add(r.roomId);
    } else if (outcome === 'rejected') {
      // A plan rule refused the batch: find the offending rows one by one (bounded by count).
      for (const r of updates) {
        const one = await upsertRows(cloud, userId, [r]);
        if (one === 'ok') synced.add(r.roomId);
        else if (one === 'rejected') rejected.add(r.roomId);
        else return { synced, rejected };
      }
    } else {
      return { synced, rejected };
    }
  }

  if (inserts.length === 0) return { synced, rejected };

  // A previously refused route means we are probably at the cap: skip the doomed batch request.
  const trySingly = inserts.length === 1 || inserts.some((r) => r.cloudRejected);
  if (!trySingly) {
    const outcome = await upsertRows(cloud, userId, inserts);
    if (outcome === 'ok') {
      for (const r of inserts) synced.add(r.roomId);
      return { synced, rejected };
    }
    if (outcome === 'transient') return { synced, rejected };
  }
  for (let i = 0; i < inserts.length; i++) {
    const r = inserts[i] as SavedRouteSummary;
    const outcome = await upsertRows(cloud, userId, [r]);
    if (outcome === 'ok') {
      synced.add(r.roomId);
    } else if (outcome === 'rejected') {
      for (let j = i; j < inserts.length; j++) rejected.add((inserts[j] as SavedRouteSummary).roomId);
      break;
    } else {
      break;
    }
  }
  return { synced, rejected };
}

/** Applies push results to the local list: refused routes are flagged, synced ones unflagged. */
export function applyPushResult(
  routes: SavedRouteSummary[],
  result: PushResult
): SavedRouteSummary[] {
  let changed = false;
  const next = routes.map((r) => {
    if (result.rejected.has(r.roomId) && !r.cloudRejected) {
      changed = true;
      return { ...r, cloudRejected: true };
    }
    if (result.synced.has(r.roomId) && r.cloudRejected) {
      changed = true;
      const rest: SavedRouteSummary = { ...r };
      delete rest.cloudRejected;
      return rest;
    }
    return r;
  });
  return changed ? next : routes;
}

export async function mergeAndFetchCloudRoutes(
  cloud: SavedRoutesCloud,
  userId: string,
  userLocalRoutes: SavedRouteSummary[],
  anonRoutes: SavedRouteSummary[],
  tombstones: TombstoneMap
): Promise<{ merged: SavedRouteSummary[]; nextTombstones: TombstoneMap }> {
  const cloudRoutes = await fetchCloudRoutes(cloud, userId);

  // Combine user-scoped local routes with any pre-login anonymous routes (deduped by LWW)
  const combinedLocalMap = new Map<string, SavedRouteSummary>();
  for (const r of anonRoutes) combinedLocalMap.set(r.roomId, r);
  for (const r of userLocalRoutes) {
    const prev = combinedLocalMap.get(r.roomId);
    if (!prev || (Date.parse(r.updatedAt) || 0) >= (Date.parse(prev.updatedAt) || 0)) {
      combinedLocalMap.set(r.roomId, r);
    }
  }

  const { merged, toPushToCloud, toDeleteFromCloud, nextTombstones } = mergeSavedRoutesState(
    Array.from(combinedLocalMap.values()),
    cloudRoutes,
    tombstones
  );

  let result = merged;
  if (toPushToCloud.length > 0) {
    const existing = new Set(cloudRoutes.map((r) => r.roomId));
    const pushed = await pushRoutesToCloud(cloud, userId, toPushToCloud, existing);
    result = applyPushResult(merged, pushed);
  }

  if (toDeleteFromCloud.length > 0) {
    await cloud.remove(userId, toDeleteFromCloud);
  }

  return { merged: result, nextTombstones };
}

// ---------------------------------------------------------------------------
// Route library: pure search / filter helpers (used by RoutesModal)
// ---------------------------------------------------------------------------

export type FolderFilter = { kind: 'all' } | { kind: 'pinned' } | { kind: 'folder'; name: string };
export type DistanceBucketId = 'all' | 'short' | 'medium' | 'long' | 'xlong';

export interface RouteLibraryFilter {
  query: string;
  folder: FolderFilter;
  sport: Sport | 'all';
  distance: DistanceBucketId;
}

export const DEFAULT_LIBRARY_FILTER: RouteLibraryFilter = {
  query: '',
  folder: { kind: 'all' },
  sport: 'all',
  distance: 'all',
};

const METERS_PER_MILE = 1609.344;

/** Distance buckets in the user's unit: km 0-10/10-25/25-50/50+, mi 0-5/5-15/15-30/30+. */
export function distanceBuckets(
  unit: 'km' | 'mi'
): { id: Exclude<DistanceBucketId, 'all'>; label: string; min: number; max: number }[] {
  const edges = unit === 'mi' ? [0, 5, 15, 30] : [0, 10, 25, 50];
  const scale = unit === 'mi' ? METERS_PER_MILE : 1000;
  const ids = ['short', 'medium', 'long', 'xlong'] as const;
  return ids.map((id, i) => {
    const lo = edges[i] as number;
    const hi = edges[i + 1];
    return {
      id,
      label: hi === undefined ? `${lo}+ ${unit}` : i === 0 ? `< ${hi} ${unit}` : `${lo}–${hi} ${unit}`,
      min: lo * scale,
      max: hi === undefined ? Number.POSITIVE_INFINITY : hi * scale,
    };
  });
}

/** Unique folder names, case-insensitively deduped, sorted alphabetically. */
export function listFolders(routes: SavedRouteSummary[]): string[] {
  const byKey = new Map<string, string>();
  for (const r of routes) {
    if (!r.folder) continue;
    const k = r.folder.toLowerCase();
    if (!byKey.has(k)) byKey.set(k, r.folder);
  }
  return [...byKey.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

/**
 * Search + filters. Every whitespace-separated search term must appear in the title, folder or
 * a tag (case-insensitive); a `#term` must match the start of a tag. Order is preserved.
 */
export function filterSavedRoutes(
  routes: SavedRouteSummary[],
  filter: RouteLibraryFilter,
  unit: 'km' | 'mi' = 'km'
): SavedRouteSummary[] {
  const terms = filter.query.toLowerCase().split(/\s+/).filter(Boolean);
  const bucket =
    filter.distance === 'all' ? null : distanceBuckets(unit).find((b) => b.id === filter.distance);
  const folderKey = filter.folder.kind === 'folder' ? filter.folder.name.toLowerCase() : null;
  return routes.filter((r) => {
    if (filter.folder.kind === 'pinned' && !r.pinned) return false;
    if (folderKey !== null && (r.folder ?? '').toLowerCase() !== folderKey) return false;
    if (filter.sport !== 'all' && r.sport !== filter.sport) return false;
    if (bucket && (r.distanceMeters < bucket.min || r.distanceMeters >= bucket.max)) return false;
    if (terms.length === 0) return true;
    const tags = r.tags.map((t) => t.toLowerCase());
    const haystack = `${r.title} ${r.folder ?? ''} ${r.tags.join(' ')}`.toLowerCase();
    return terms.every((t) =>
      t.startsWith('#') && t.length > 1
        ? tags.some((tag) => tag.startsWith(t.slice(1)))
        : haystack.includes(t)
    );
  });
}

export function useSavedRoutes() {
  const [routes, setRoutes] = useState<SavedRouteSummary[]>(() => loadLocalSavedRoutes(null));
  const [user, setUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState<boolean>(isSupabaseConfigured);
  const [syncing, setSyncing] = useState<boolean>(false);
  const [libraryColumns, setLibraryColumns] = useState<boolean>(() => libraryColumnsAvailable());

  useEffect(() => {
    const listener = () => setLibraryColumns(libraryColumnsAvailable());
    libraryColumnListeners.add(listener);
    return () => {
      libraryColumnListeners.delete(listener);
    };
  }, []);

  const routesRef = useRef(routes);
  const userRef = useRef(user);
  const syncGenRef = useRef(0);
  const lastSyncedUserIdRef = useRef<string | null>(null);

  useEffect(() => {
    routesRef.current = routes;
  }, [routes]);

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  const syncWithCloud = useCallback(async (activeUser: User, force = false) => {
    if (!force && lastSyncedUserIdRef.current === activeUser.id) return;
    lastSyncedUserIdRef.current = activeUser.id;
    const gen = ++syncGenRef.current;

    const userLocal = loadLocalSavedRoutes(activeUser.id);
    const anonLocal = loadLocalSavedRoutes(null);
    const tombstones = loadTombstones(activeUser.id);

    setSyncing(true);
    try {
      if (!supabaseCloud) return;
      const { merged, nextTombstones } = await mergeAndFetchCloudRoutes(
        supabaseCloud,
        activeUser.id,
        userLocal,
        anonLocal,
        tombstones
      );

      // Discard stale sync result if a local edit, delete, or sign-out occurred mid-flight
      if (syncGenRef.current !== gen || userRef.current?.id !== activeUser.id) {
        return;
      }

      // Clear anonymous bucket once absorbed into this user's cloud account so signing out
      // can never leak User A's routes into a subsequent User B sign-in on the same browser.
      if (anonLocal.length > 0) {
        saveLocalSavedRoutes([], null);
      }
      saveLocalSavedRoutes(merged, activeUser.id);
      saveTombstones(nextTombstones, activeUser.id);
      routesRef.current = merged;
      setRoutes(merged);
    } catch {
      // Allow retry if initial sync failed offline
      if (lastSyncedUserIdRef.current === activeUser.id) {
        lastSyncedUserIdRef.current = null;
      }
    } finally {
      if (syncGenRef.current === gen) {
        setSyncing(false);
      }
    }
  }, []);

  // Initialize Supabase auth session (including magic-link PKCE code exchange) & listen for changes
  useEffect(() => {
    if (!supabase) return;

    let mounted = true;
    supabase.auth
      .getSession()
      .then(({ data }) => {
        if (!mounted) return;
        const sessionUser = data.session?.user ?? null;
        userRef.current = sessionUser;
        setUser(sessionUser);
        setAuthLoading(false);
        if (sessionUser) {
          const cached = loadLocalSavedRoutes(sessionUser.id);
          if (cached.length > 0) {
            routesRef.current = cached;
            setRoutes(cached);
          }
          void syncWithCloud(sessionUser);
        }
      })
      .catch(() => {
        if (mounted) setAuthLoading(false);
      });

    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!mounted) return;
      const nextUser = session?.user ?? null;
      const prevUserId = userRef.current?.id ?? null;
      userRef.current = nextUser;
      setUser(nextUser);
      setAuthLoading(false);

      if (nextUser) {
        // Strip PKCE ?code=... query parameter cleanly after magic link redirect
        try {
          const url = new URL(window.location.href);
          if (url.searchParams.has('code')) {
            url.searchParams.delete('code');
            window.history.replaceState({}, '', url.toString());
          }
        } catch {
          // Ignore URL cleanup errors
        }
        if (prevUserId !== nextUser.id) {
          const cached = loadLocalSavedRoutes(nextUser.id);
          routesRef.current = cached;
          setRoutes(cached);
        }
        countNewAccount(nextUser);
        void syncWithCloud(nextUser);
      } else if (prevUserId !== null) {
        // Signed out: isolate previous user's cloud routes from anonymous storage
        syncGenRef.current++;
        lastSyncedUserIdRef.current = null;
        const anonOnly = loadLocalSavedRoutes(null);
        routesRef.current = anonOnly;
        setRoutes(anonOnly);
      }
    });

    return () => {
      mounted = false;
      sub.subscription.unsubscribe();
    };
  }, [syncWithCloud]);

  /**
   * Single-route cloud write after a local change. Routes the server already refused are not
   * retried here (only a full sync tries them again), so autosave can never loop on a refusal.
   */
  const writeRouteToCloud = useCallback((activeUser: User, route: SavedRouteSummary) => {
    if (!supabaseCloud || route.cloudRejected) return;
    void upsertRows(supabaseCloud, activeUser.id, [route]).then((outcome) => {
      if (outcome !== 'rejected' || userRef.current?.id !== activeUser.id) return;
      const flagged = applyPushResult(routesRef.current, {
        synced: new Set(),
        rejected: new Set([route.roomId]),
      });
      if (flagged === routesRef.current) return;
      routesRef.current = flagged;
      setRoutes(flagged);
      saveLocalSavedRoutes(flagged, activeUser.id);
    });
  }, []);

  const upsertRoute = useCallback(
    (
      entry: Omit<SavedRouteSummary, 'pinned' | 'updatedAt' | 'folder' | 'tags' | 'cloudRejected' | 'shape'> & {
        shape?: string | null;
        pinned?: boolean;
      }
    ) => {
      syncGenRef.current++;
      const activeUser = userRef.current;
      const scopeUserId = activeUser?.id ?? null;
      const prev = routesRef.current;
      const existing = prev.find((r) => r.roomId === entry.roomId);
      const nowIso = new Date().toISOString();
      const nextItem: SavedRouteSummary = {
        roomId: entry.roomId,
        title: entry.title.trim() || 'Untitled Course',
        sport: entry.sport,
        distanceMeters: entry.distanceMeters,
        ascentMeters: entry.ascentMeters,
        waypointCount: entry.waypointCount,
        pinned: entry.pinned ?? existing?.pinned ?? false,
        updatedAt: nowIso,
        folder: existing?.folder ?? null,
        tags: existing?.tags ?? [],
        shape: entry.shape !== undefined ? entry.shape : (existing?.shape ?? null),
        ...(existing?.cloudRejected ? { cloudRejected: true } : {}),
      };

      // Clear any previous deletion tombstone if the user actively re-saves this room
      const tombstones = loadTombstones(scopeUserId);
      if (tombstones[entry.roomId]) {
        delete tombstones[entry.roomId];
        saveTombstones(tombstones, scopeUserId);
      }

      const nextList = sortRoutes([
        nextItem,
        ...prev.filter((r) => r.roomId !== entry.roomId),
      ]).slice(0, MAX_SAVED_ROUTES);

      routesRef.current = nextList;
      setRoutes(nextList);
      saveLocalSavedRoutes(nextList, scopeUserId);

      if (activeUser) writeRouteToCloud(activeUser, nextItem);
    },
    [writeRouteToCloud]
  );

  const togglePin = useCallback((roomId: string) => {
    syncGenRef.current++;
    const activeUser = userRef.current;
    const scopeUserId = activeUser?.id ?? null;
    const prev = routesRef.current;
    const target = prev.find((r) => r.roomId === roomId);
    if (!target) return;
    // Bump updatedAt so LWW merge preserves both pin and unpin across devices
    const updated: SavedRouteSummary = {
      ...target,
      pinned: !target.pinned,
      updatedAt: new Date().toISOString(),
    };
    const nextList = sortRoutes(prev.map((r) => (r.roomId === roomId ? updated : r)));
    routesRef.current = nextList;
    setRoutes(nextList);
    saveLocalSavedRoutes(nextList, scopeUserId);

    if (activeUser) writeRouteToCloud(activeUser, updated);
  }, [writeRouteToCloud]);

  /** Sets a route's folder and/or tags (Pro UI). Bumps updatedAt so LWW carries it to other devices. */
  const setRouteLibrary = useCallback(
    (roomId: string, patch: { folder?: string | null; tags?: string[] }) => {
      syncGenRef.current++;
      const activeUser = userRef.current;
      const scopeUserId = activeUser?.id ?? null;
      const prev = routesRef.current;
      const target = prev.find((r) => r.roomId === roomId);
      if (!target) return;
      const updated: SavedRouteSummary = {
        ...target,
        folder: patch.folder !== undefined ? normalizeFolder(patch.folder) : target.folder,
        tags: patch.tags !== undefined ? normalizeTags(patch.tags) : target.tags,
        updatedAt: new Date().toISOString(),
      };
      const nextList = sortRoutes(prev.map((r) => (r.roomId === roomId ? updated : r)));
      routesRef.current = nextList;
      setRoutes(nextList);
      saveLocalSavedRoutes(nextList, scopeUserId);
      if (activeUser) writeRouteToCloud(activeUser, updated);
    },
    [writeRouteToCloud]
  );

  const removeRoute = useCallback((roomId: string) => {
    syncGenRef.current++;
    const activeUser = userRef.current;
    const scopeUserId = activeUser?.id ?? null;
    const nextList = routesRef.current.filter((r) => r.roomId !== roomId);
    routesRef.current = nextList;
    setRoutes(nextList);
    saveLocalSavedRoutes(nextList, scopeUserId);

    // Record local deletion tombstone so overlapping or later syncs never resurrect this route
    const tombstones = loadTombstones(scopeUserId);
    tombstones[roomId] = new Date().toISOString();
    saveTombstones(tombstones, scopeUserId);

    if (supabaseCloud && activeUser) {
      void supabaseCloud.remove(activeUser.id, [roomId]);
    }
  }, []);

  const sendMagicLink = useCallback(async (email: string): Promise<{ error: string | null }> => {
    if (!supabase) {
      return { error: 'Cloud sync is not configured.' };
    }
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      return { error: 'Enter a valid email address.' };
    }
    const { error } = await supabase.auth.signInWithOtp({
      email: cleanEmail,
      options: {
        shouldCreateUser: true,
        emailRedirectTo: window.location.href,
      },
    });
    return { error: error ? error.message : null };
  }, []);

  const verifyEmailCode = useCallback(
    async (email: string, code: string): Promise<{ error: string | null }> => {
      if (!supabase) {
        return { error: 'Cloud sync is not configured.' };
      }
      const cleanEmail = email.trim().toLowerCase();
      const cleanToken = code.replace(/\s+/g, '');
      if (cleanToken.length < OTP_CODE_LENGTH) {
        return { error: `Enter the ${OTP_CODE_LENGTH}-digit code from your email.` };
      }
      const { error } = await supabase.auth.verifyOtp({
        email: cleanEmail,
        token: cleanToken,
        type: 'email',
      });
      return { error: error ? error.message : null };
    },
    []
  );

  const signOut = useCallback(async () => {
    if (!supabase) return;
    syncGenRef.current++;
    lastSyncedUserIdRef.current = null;
    const prevUserId = userRef.current?.id ?? null;
    await supabase.auth.signOut();
    userRef.current = null;
    setUser(null);
    // Clear previous user's locally cached cloud routes on sign-out to prevent cross-account leaks
    if (prevUserId) {
      try {
        localStorage.removeItem(routesStorageKey(prevUserId));
        localStorage.removeItem(tombstonesStorageKey(prevUserId));
      } catch {
        // Ignore storage removal errors
      }
    }
    const anonRoutes = loadLocalSavedRoutes(null);
    routesRef.current = anonRoutes;
    setRoutes(anonRoutes);
  }, []);

  const refreshCloud = useCallback(async () => {
    if (userRef.current) {
      await syncWithCloud(userRef.current, true);
    }
  }, [syncWithCloud]);

  return {
    routes,
    user,
    authLoading,
    syncing,
    isCloudEnabled: isSupabaseConfigured,
    /** False once the cloud table proved to lack `folder`/`tags` (disable that UI this session). */
    libraryColumns,
    upsertRoute,
    togglePin,
    setRouteLibrary,
    removeRoute,
    sendMagicLink,
    verifyEmailCode,
    signOut,
    refreshCloud,
  };
}
