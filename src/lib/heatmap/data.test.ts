import { describe, expect, it } from 'vitest';
import { decodeParts, type LngLat } from '../../../shared/heatmap/polyline';
import { buildTrackGeometry, MAX_TRACKS_PER_USER } from '../../../shared/heatmap/track';
import {
  fetchAllTracks,
  retrimStoredTracks,
  TrackUploader,
  UPLOAD_BATCH_SIZE,
  type DbError,
  type HeatmapDb,
  type StoredTrack,
} from './data';
import type { HeatmapTrackRow } from './importPipeline';

const USER = '00000000-0000-4000-8000-00000000a001';

function row(i: number, source: HeatmapTrackRow['source'] = 'zip_import'): HeatmapTrackRow {
  return {
    source,
    external_activity_id: `t-${String(i).padStart(32, '0')}`,
    sport: 'run',
    started_at: '2026-03-14T00:00:00.000Z',
    encoded_polyline: '_p~iF~ps|U_ulLnnqC',
    bbox: [1, 2, 3, 4],
    distance_meters: 1000 + i,
  };
}

/** An in-memory heatmap_tracks with the table's unique key and scripted failures. */
class FakeDb implements HeatmapDb {
  rows = new Map<string, StoredTrack>();
  upsertCalls: HeatmapTrackRow[][] = [];
  /** Errors to return from the next upsert calls, in order (null = succeed). */
  script: Array<DbError | null | 'throw'> = [];
  deleted: string[] = [];
  updates = new Map<string, string>();
  failUpdates = new Set<string>();
  private seq = 0;

  seed(n: number, source: HeatmapTrackRow['source'] = 'zip_import'): StoredTrack[] {
    for (let i = 0; i < n; i++) this.put(row(i, source));
    return [...this.rows.values()];
  }

  private put(r: HeatmapTrackRow): StoredTrack {
    const key = `${r.source}|${r.external_activity_id}`;
    const stored: StoredTrack = {
      id: this.rows.get(key)?.id ?? `id-${++this.seq}`,
      source: r.source,
      externalId: r.external_activity_id,
      sport: r.sport,
      day: r.started_at?.slice(0, 10) ?? null,
      encoded: r.encoded_polyline,
      distanceMeters: r.distance_meters,
    };
    this.rows.set(key, stored);
    return stored;
  }

  async marker() {
    return `${this.rows.size}:x`;
  }
  async fetchPage(_userId: string, from: number, to: number) {
    return [...this.rows.values()].slice(from, to + 1);
  }
  async upsert(_userId: string, rows: HeatmapTrackRow[]) {
    this.upsertCalls.push(rows);
    const next = this.script.shift() ?? null;
    if (next === 'throw') throw new TypeError('Failed to fetch');
    if (next) return { tracks: [], error: next };
    return { tracks: rows.map((r) => this.put(r)), error: null };
  }
  async updateGeometry(id: string, geometry: { encoded: string }) {
    if (this.failUpdates.has(id)) return { message: 'nope' };
    this.updates.set(id, geometry.encoded);
    return null;
  }
  async deleteTracks(ids: string[]) {
    this.deleted.push(...ids);
    return null;
  }
  async deleteEverything() {
    this.rows.clear();
    return null;
  }
  async getSettings() {
    return { zones: [], trimEndsM: 0 };
  }
  async saveSettings() {
    return null;
  }
  async isSharing() {
    return false;
  }
  async setSharing() {
    return null;
  }
}

const rows = (n: number, from = 0) => Array.from({ length: n }, (_, i) => row(from + i));

describe('fetchAllTracks', () => {
  it('pages through the whole set', async () => {
    const db = new FakeDb();
    db.seed(2350);
    const all = await fetchAllTracks(db, USER);
    expect(all).toHaveLength(2350);
    expect(new Set(all.map((t) => t.id)).size).toBe(2350);
  });

  it('stops after an exact final page and on an empty set', async () => {
    const db = new FakeDb();
    expect(await fetchAllTracks(db, USER)).toEqual([]);
    db.seed(2000);
    expect(await fetchAllTracks(db, USER)).toHaveLength(2000);
  });
});

describe('TrackUploader', () => {
  it('uploads in batches and returns the stored rows', async () => {
    const db = new FakeDb();
    const uploader = new TrackUploader(db, USER, [], 0);
    const result = await uploader.upload(rows(250));
    expect(db.upsertCalls.map((c) => c.length)).toEqual([UPLOAD_BATCH_SIZE, UPLOAD_BATCH_SIZE, 50]);
    expect(result).toMatchObject({ failedRows: 0, overLimit: 0, stop: null, message: null });
    expect(result.stored).toHaveLength(250);
  });

  it('stops for good when Postgres says the account is not Pro', async () => {
    const db = new FakeDb();
    db.script = [{ message: 'pro_required', code: 'P0001' }];
    const uploader = new TrackUploader(db, USER, [], 0);
    const first = await uploader.upload(rows(250));
    expect(first.stop).toBe('pro_required');
    expect(first.message).toMatch(/needs Wayline Pro/);
    expect(first.failedRows).toBe(250);
    expect(first.stored).toEqual([]);
    // Not retried, and no further batch is attempted.
    expect(db.upsertCalls).toHaveLength(1);
    const second = await uploader.upload(rows(10, 500));
    expect(second.failedRows).toBe(10);
    expect(db.upsertCalls).toHaveLength(1);
    expect(uploader.stop).toBe('pro_required');
  });

  it('reports the server-side row cap', async () => {
    const db = new FakeDb();
    db.script = [null, { message: 'heatmap_track_limit_reached', code: 'P0001' }];
    const uploader = new TrackUploader(db, USER, [], 0);
    const result = await uploader.upload(rows(250));
    expect(result.stop).toBe('limit');
    expect(result.stored).toHaveLength(100);
    expect(result.failedRows).toBe(150);
    expect(result.message).toMatch(/full/);
    expect(db.upsertCalls).toHaveLength(2);
  });

  it('never sends rows beyond the cap, but still updates activities it already holds', async () => {
    const db = new FakeDb();
    const existing = db.seed(MAX_TRACKS_PER_USER - 2);
    const uploader = new TrackUploader(db, USER, existing, 0);
    const incoming = [row(0), row(1), ...rows(5, MAX_TRACKS_PER_USER)];
    const result = await uploader.upload(incoming);
    expect(result.overLimit).toBe(3);
    expect(result.stop).toBe('limit');
    expect(db.upsertCalls.flat().map((r) => r.external_activity_id)).toEqual(
      [row(0), row(1), row(MAX_TRACKS_PER_USER), row(MAX_TRACKS_PER_USER + 1)].map((r) => r.external_activity_id)
    );
    expect(db.rows.size).toBe(MAX_TRACKS_PER_USER);
  });

  it('retries a failed batch once, then carries on', async () => {
    const db = new FakeDb();
    db.script = ['throw', null, null];
    const uploader = new TrackUploader(db, USER, [], 0);
    const result = await uploader.upload(rows(150));
    expect(result).toMatchObject({ failedRows: 0, stop: null });
    expect(result.stored).toHaveLength(150);
    expect(db.upsertCalls).toHaveLength(3);
  });

  it('gives up after two batches fail twice each, keeping what was stored', async () => {
    const db = new FakeDb();
    db.script = [null, { message: 'JWT expired' }, { message: 'JWT expired' }, 'throw', 'throw', null];
    const uploader = new TrackUploader(db, USER, [], 0);
    const result = await uploader.upload(rows(400));
    expect(result.stop).toBe('failed');
    expect(result.stored).toHaveLength(100);
    expect(result.failedRows).toBe(300);
    expect(result.message).toMatch(/Tracks saved so far are kept/);
    // Batch 1 ok, batch 2 twice, batch 3 twice, batch 4 never sent.
    expect(db.upsertCalls).toHaveLength(5);
  });

  it('a single failed batch between good ones does not stop the import', async () => {
    const db = new FakeDb();
    db.script = [null, { message: 'timeout' }, { message: 'timeout' }, null];
    const uploader = new TrackUploader(db, USER, [], 0);
    const result = await uploader.upload(rows(300));
    expect(result.stop).toBeNull();
    expect(result.stored).toHaveLength(200);
    expect(result.failedRows).toBe(100);
  });

  it('updates the existing row when the same activity arrives under another source', async () => {
    const db = new FakeDb();
    const existing = db.seed(3, 'gpx_upload');
    const uploader = new TrackUploader(db, USER, existing, 0);
    await uploader.upload([row(1, 'zip_import'), row(7, 'zip_import')]);
    expect(db.upsertCalls[0]!.map((r) => r.source)).toEqual(['gpx_upload', 'zip_import']);
    expect(db.rows.size).toBe(4);
    // And within one import: first source wins.
    await uploader.upload([row(7, 'fit_upload')]);
    expect(db.rows.size).toBe(4);
  });
});

describe('retrimStoredTracks', () => {
  const M_LNG = 1 / (111_195 * Math.cos((-31.95 * Math.PI) / 180));
  const line = (fromX: number, toX: number): LngLat[] => {
    const out: LngLat[] = [];
    for (let x = fromX; x <= toX; x += 10) out.push([115.86 + x * M_LNG, -31.95]);
    return out;
  };
  const stored = (id: string, coords: LngLat[]): StoredTrack => ({
    id,
    source: 'zip_import',
    externalId: id,
    sport: 'run',
    day: null,
    encoded: buildTrackGeometry(coords, { zones: [] })!.encoded,
    distanceMeters: 0,
  });

  it('rewrites tracks a new zone touches, deletes ones it swallows, leaves the rest alone', async () => {
    const db = new FakeDb();
    const tracks = [stored('through', line(0, 4000)), stored('inside', line(1800, 2200)), stored('far', line(8000, 9000))];
    const zone = { lng: 115.86 + 2000 * M_LNG, lat: -31.95, radiusM: 400 };
    const progress: number[] = [];
    const result = await retrimStoredTracks(db, tracks, { zones: [zone] }, (done) => progress.push(done));
    expect(result).toMatchObject({ changed: 1, removed: 1, failed: 0 });
    expect(db.deleted).toEqual(['inside']);
    expect([...db.updates.keys()]).toEqual(['through']);
    expect(result.tracks.map((t) => t.id)).toEqual(['through', 'far']);
    expect(decodeParts(result.tracks[0]!.encoded)).toHaveLength(2);
    expect(result.tracks[1]).toBe(tracks[2]);
    expect(progress).toEqual([3]);
  });

  it('keeps the old track in the list when the write fails, and says so', async () => {
    const db = new FakeDb();
    db.failUpdates.add('through');
    const tracks = [stored('through', line(0, 4000))];
    const result = await retrimStoredTracks(db, tracks, { zones: [{ lng: 115.86 + 2000 * M_LNG, lat: -31.95, radiusM: 400 }] });
    expect(result).toMatchObject({ changed: 0, failed: 1 });
    expect(result.tracks).toEqual(tracks);
  });

  it('does nothing without zones', async () => {
    const db = new FakeDb();
    const tracks = [stored('a', line(0, 4000))];
    const result = await retrimStoredTracks(db, tracks, { zones: [] });
    expect(result).toMatchObject({ changed: 0, removed: 0, failed: 0 });
    expect(db.updates.size).toBe(0);
  });
});
