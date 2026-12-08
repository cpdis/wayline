import type { SupabaseClient } from '@supabase/supabase-js';
import {
  sanitizeTrimEnds,
  sanitizeZones,
  type PrivacyOptions,
  type PrivacyZone,
} from '../../../shared/heatmap/privacy';
import {
  MAX_TRACKS_PER_USER,
  retrimEncoded,
  type HeatmapSource,
  type HeatmapSport,
  type TrackGeometry,
} from '../../../shared/heatmap/track';
import type { HeatmapTrackRow } from './importPipeline';

/**
 * Heatmap storage, as the browser sees it. Everything goes straight to Supabase under row-level
 * security (owner only); none of it passes through the Worker. `HeatmapDb` is the seam: the
 * logic below (paged fetch, batch upload, re-trimming) is written against it and tested with an
 * in-memory fake.
 */

/** A stored track, trimmed to what the map and the panel need. */
export interface StoredTrack {
  id: string;
  source: HeatmapSource;
  externalId: string | null;
  sport: HeatmapSport;
  /** YYYY-MM-DD, or null when the file had no dates. */
  day: string | null;
  encoded: string;
  distanceMeters: number;
}

export interface HeatmapSettings {
  zones: PrivacyZone[];
  trimEndsM: number;
}

export interface DbError {
  message: string;
  code?: string;
}

export interface HeatmapDb {
  /** Changes whenever the user's set changes: `<count>:<latest updated_at>`. */
  marker(userId: string): Promise<string>;
  fetchPage(userId: string, from: number, to: number): Promise<StoredTrack[]>;
  /** Upserts on (user_id, source, external_activity_id) and returns the stored rows. */
  upsert(userId: string, rows: HeatmapTrackRow[]): Promise<{ tracks: StoredTrack[]; error: DbError | null }>;
  updateGeometry(id: string, geometry: TrackGeometry): Promise<DbError | null>;
  deleteTracks(ids: string[]): Promise<DbError | null>;
  /** Deletes the user's tracks, room shares and privacy settings. */
  deleteEverything(userId: string): Promise<DbError | null>;
  getSettings(userId: string): Promise<HeatmapSettings>;
  saveSettings(userId: string, settings: HeatmapSettings): Promise<DbError | null>;
  isSharing(userId: string, roomId: string): Promise<boolean>;
  setSharing(userId: string, roomId: string, on: boolean): Promise<DbError | null>;
}

const TRACK_COLUMNS = 'id,source,external_activity_id,sport,started_at,encoded_polyline,distance_meters';
export const FETCH_PAGE_SIZE = 1000;
export const UPLOAD_BATCH_SIZE = 100;

interface TrackRecord {
  id: string;
  source: HeatmapSource;
  external_activity_id: string | null;
  sport: HeatmapSport;
  started_at: string | null;
  encoded_polyline: string;
  distance_meters: number;
}

function toStored(row: TrackRecord): StoredTrack {
  return {
    id: row.id,
    source: row.source,
    externalId: row.external_activity_id,
    sport: row.sport === 'run' || row.sport === 'bike' ? row.sport : 'other',
    day: typeof row.started_at === 'string' ? row.started_at.slice(0, 10) : null,
    encoded: row.encoded_polyline,
    distanceMeters: row.distance_meters ?? 0,
  };
}

const toError = (error: { message: string; code?: string } | null): DbError | null =>
  error ? { message: error.message, code: error.code } : null;

export function createSupabaseHeatmapDb(client: SupabaseClient): HeatmapDb {
  return {
    async marker(userId) {
      const { data, count, error } = await client
        .from('heatmap_tracks')
        .select('updated_at', { count: 'exact' })
        .eq('user_id', userId)
        .order('updated_at', { ascending: false })
        .limit(1);
      if (error) throw new Error(error.message);
      const latest = (data as Array<{ updated_at: string }> | null)?.[0]?.updated_at ?? '';
      return `${count ?? 0}:${latest}`;
    },

    async fetchPage(userId, from, to) {
      const { data, error } = await client
        .from('heatmap_tracks')
        .select(TRACK_COLUMNS)
        .eq('user_id', userId)
        .order('id', { ascending: true })
        .range(from, to);
      if (error) throw new Error(error.message);
      return ((data ?? []) as TrackRecord[]).map(toStored);
    },

    async upsert(userId, rows) {
      const { data, error } = await client
        .from('heatmap_tracks')
        .upsert(
          rows.map((row) => ({ user_id: userId, ...row })),
          { onConflict: 'user_id,source,external_activity_id' }
        )
        .select(TRACK_COLUMNS);
      return { tracks: error ? [] : ((data ?? []) as TrackRecord[]).map(toStored), error: toError(error) };
    },

    async updateGeometry(id, geometry) {
      const { error } = await client
        .from('heatmap_tracks')
        .update({
          encoded_polyline: geometry.encoded,
          bbox: geometry.bbox,
          distance_meters: geometry.distanceMeters,
        })
        .eq('id', id);
      return toError(error);
    },

    async deleteTracks(ids) {
      if (ids.length === 0) return null;
      const { error } = await client.from('heatmap_tracks').delete().in('id', ids);
      return toError(error);
    },

    async deleteEverything(userId) {
      // Tracks first: if a later step fails, the sensitive bulk is already gone.
      for (const table of ['heatmap_tracks', 'room_heatmap_shares', 'heatmap_settings'] as const) {
        const { error } = await client.from(table).delete().eq('user_id', userId);
        if (error) return toError(error);
      }
      return null;
    },

    async getSettings(userId) {
      const { data, error } = await client
        .from('heatmap_settings')
        .select('privacy_zones,trim_ends_m')
        .eq('user_id', userId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      const row = data as { privacy_zones: unknown; trim_ends_m: unknown } | null;
      return { zones: sanitizeZones(row?.privacy_zones), trimEndsM: sanitizeTrimEnds(row?.trim_ends_m) };
    },

    async saveSettings(userId, settings) {
      const { error } = await client.from('heatmap_settings').upsert(
        {
          user_id: userId,
          privacy_zones: sanitizeZones(settings.zones),
          trim_ends_m: sanitizeTrimEnds(settings.trimEndsM),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' }
      );
      return toError(error);
    },

    async isSharing(userId, roomId) {
      const { data, error } = await client
        .from('room_heatmap_shares')
        .select('room_id')
        .eq('user_id', userId)
        .eq('room_id', roomId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return data !== null;
    },

    async setSharing(userId, roomId, on) {
      if (on) {
        const { error } = await client
          .from('room_heatmap_shares')
          .upsert({ room_id: roomId, user_id: userId }, { onConflict: 'room_id,user_id', ignoreDuplicates: true });
        return toError(error);
      }
      const { error } = await client.from('room_heatmap_shares').delete().eq('user_id', userId).eq('room_id', roomId);
      return toError(error);
    },
  };
}

// --- Fetch ------------------------------------------------------------------------------------------

/** The user's whole set, in pages (plan A7.4: no bbox queries; about 1.5 MB for 1,000 runs). */
export async function fetchAllTracks(db: HeatmapDb, userId: string): Promise<StoredTrack[]> {
  const all: StoredTrack[] = [];
  const maxPages = Math.ceil(MAX_TRACKS_PER_USER / FETCH_PAGE_SIZE) + 1;
  for (let page = 0; page < maxPages; page++) {
    const rows = await db.fetchPage(userId, page * FETCH_PAGE_SIZE, (page + 1) * FETCH_PAGE_SIZE - 1);
    all.push(...rows);
    if (rows.length < FETCH_PAGE_SIZE) break;
  }
  return all;
}

// --- Upload -----------------------------------------------------------------------------------------

export type UploadStop =
  /** The account is not (or no longer) Pro: Postgres refused the insert. */
  | 'pro_required'
  /** The per-user row cap. */
  | 'limit'
  /** Two batches in a row failed for another reason (offline, signed out, server error). */
  | 'failed';

export interface UploadResult {
  stored: StoredTrack[];
  failedRows: number;
  /** Rows not sent because the heatmap was already full. */
  overLimit: number;
  stop: UploadStop | null;
  message: string | null;
}

export function describeUploadStop(stop: UploadStop): string {
  switch (stop) {
    case 'pro_required':
      return 'Importing needs Wayline Pro. Nothing else was uploaded; what you already have is untouched.';
    case 'limit':
      return `Your heatmap is full (${MAX_TRACKS_PER_USER.toLocaleString('en-US')} activities). The rest was left out.`;
    case 'failed':
      return 'Uploading stopped: the connection dropped or you were signed out. Tracks saved so far are kept; import again to finish.';
  }
}

function classify(error: DbError): UploadStop | null {
  if (error.message.includes('pro_required')) return 'pro_required';
  if (error.message.includes('heatmap_track_limit_reached')) return 'limit';
  return null;
}

/**
 * Uploads sequentially in batches. One instance per import: it remembers what the heatmap already
 * holds so that
 *  - an activity that exists under another source (a loose file earlier, an archive now) updates
 *    that row instead of adding a second one, and
 *  - nothing is sent beyond the row cap (the server enforces it too; this avoids a failed batch).
 */
export class TrackUploader {
  private readonly sourceById = new Map<string, HeatmapSource>();
  private count: number;
  private consecutiveFailures = 0;
  /** Set when the server refused a batch for good: nothing more is sent. */
  private stopped: UploadStop | null = null;
  /** Set when rows were held back here because the heatmap is full; updates still go through. */
  private full = false;
  private readonly db: HeatmapDb;
  private readonly userId: string;
  private readonly retryDelayMs: number;

  constructor(db: HeatmapDb, userId: string, existing: readonly StoredTrack[], retryDelayMs = 1200) {
    this.db = db;
    this.userId = userId;
    this.retryDelayMs = retryDelayMs;
    this.count = existing.length;
    for (const track of existing) {
      if (track.externalId && !track.externalId.startsWith('garmin-')) this.sourceById.set(track.externalId, track.source);
    }
  }

  get stop(): UploadStop | null {
    return this.stopped ?? (this.full ? 'limit' : null);
  }

  async upload(rows: readonly HeatmapTrackRow[]): Promise<UploadResult> {
    const result: UploadResult = { stored: [], failedRows: 0, overLimit: 0, stop: this.stopped, message: null };
    if (this.stopped) {
      result.failedRows = rows.length;
      return result;
    }

    const send: HeatmapTrackRow[] = [];
    for (const row of rows) {
      const known = this.sourceById.get(row.external_activity_id);
      if (known) {
        send.push(known === row.source ? row : { ...row, source: known });
      } else if (this.count + 1 > MAX_TRACKS_PER_USER) {
        result.overLimit += 1;
      } else {
        this.count += 1;
        this.sourceById.set(row.external_activity_id, row.source);
        send.push(row);
      }
    }
    if (result.overLimit > 0) {
      this.full = true;
      result.stop = 'limit';
      result.message = describeUploadStop('limit');
    }

    for (let i = 0; i < send.length; i += UPLOAD_BATCH_SIZE) {
      const batch = send.slice(i, i + UPLOAD_BATCH_SIZE);
      if (this.stopped) {
        result.failedRows += batch.length;
        continue;
      }
      let outcome = await this.attempt(batch);
      if (outcome.error && !classify(outcome.error)) {
        // Once more after a pause: a blip should not cost a batch.
        await new Promise<void>((resolve) => setTimeout(resolve, this.retryDelayMs));
        outcome = await this.attempt(batch);
      }
      if (!outcome.error) {
        this.consecutiveFailures = 0;
        result.stored.push(...outcome.tracks);
        continue;
      }
      result.failedRows += batch.length;
      const reason = classify(outcome.error);
      if (reason) {
        this.stopped = reason;
      } else {
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= 2) this.stopped = 'failed';
      }
      if (this.stopped) {
        result.stop = this.stopped;
        result.message = describeUploadStop(this.stopped);
      }
    }
    return result;
  }

  private async attempt(batch: HeatmapTrackRow[]): Promise<{ tracks: StoredTrack[]; error: DbError | null }> {
    try {
      return await this.db.upsert(this.userId, batch);
    } catch (err) {
      return { tracks: [], error: { message: err instanceof Error ? err.message : 'Upload failed' } };
    }
  }
}

// --- Re-trim ----------------------------------------------------------------------------------------

export interface RetrimResult {
  tracks: StoredTrack[];
  changed: number;
  removed: number;
  failed: number;
}

/**
 * Applies new privacy zones to tracks that are already stored: each affected track is re-cut in
 * the browser and written back (or deleted when nothing is left). Shrinking or removing a zone
 * restores nothing, because what was cut was never uploaded.
 */
export async function retrimStoredTracks(
  db: HeatmapDb,
  tracks: readonly StoredTrack[],
  privacy: PrivacyOptions,
  onProgress?: (done: number, total: number) => void
): Promise<RetrimResult> {
  const result: RetrimResult = { tracks: [], changed: 0, removed: 0, failed: 0 };
  const toDelete: string[] = [];
  let done = 0;
  for (const track of tracks) {
    done += 1;
    const outcome = privacy.zones.length > 0 ? retrimEncoded(track.encoded, privacy) : null;
    if (!outcome) {
      result.tracks.push(track);
    } else if (!outcome.geometry) {
      toDelete.push(track.id);
    } else {
      const error = await db.updateGeometry(track.id, outcome.geometry).catch(
        (err: unknown): DbError => ({ message: err instanceof Error ? err.message : 'Update failed' })
      );
      if (error) {
        result.failed += 1;
        result.tracks.push(track);
      } else {
        result.changed += 1;
        result.tracks.push({
          ...track,
          encoded: outcome.geometry.encoded,
          distanceMeters: outcome.geometry.distanceMeters,
        });
      }
    }
    if (onProgress && (done % 25 === 0 || done === tracks.length)) onProgress(done, tracks.length);
  }
  for (let i = 0; i < toDelete.length; i += 200) {
    const ids = toDelete.slice(i, i + 200);
    const error = await db.deleteTracks(ids).catch((): DbError => ({ message: 'Delete failed' }));
    if (error) {
      result.failed += ids.length;
      const failedIds = new Set(ids);
      result.tracks.push(...tracks.filter((t) => failedIds.has(t.id)));
    } else {
      result.removed += ids.length;
    }
  }
  return result;
}
