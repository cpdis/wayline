import { describe, expect, it } from 'vitest';
import { distanceMeters, pointToSegmentMeters } from '../../../shared/heatmap/geometry';
import { decodeParts } from '../../../shared/heatmap/polyline';
import type { PrivacyZone } from '../../../shared/heatmap/privacy';
import {
  classifyName,
  runImport,
  type HeatmapTrackRow,
  type ImportEvent,
  type ImportOptions,
  type ImportSource,
} from './importPipeline';
import { buildZip, gzip, syntheticGpx } from './testKit';

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const blobOf = (b: Uint8Array | string): Blob =>
  new Blob([(typeof b === 'string' ? text(b) : b) as Uint8Array<ArrayBuffer>]);

const HOME = { lng: 115.86, lat: -31.95 };
const T0 = Date.UTC(2026, 2, 14, 22, 30, 0);

function gpx(i: number, extra: Partial<Parameters<typeof syntheticGpx>[0]> = {}): string {
  return syntheticGpx({ ...HOME, meters: 3000, startMs: T0 + i * 86_400_000, seed: i + 1, ...extra });
}

async function run(sources: ImportSource[], options: Partial<ImportOptions> = {}, signal?: AbortSignal) {
  const events: ImportEvent[] = [];
  await runImport(sources, { privacy: { zones: [] }, ...options }, (e) => events.push(e), signal);
  const rows: HeatmapTrackRow[] = events.flatMap((e) => (e.type === 'tracks' ? e.rows : []));
  const errors = events.flatMap((e) => (e.type === 'error' ? [e] : []));
  const done = events[events.length - 1];
  if (done?.type !== 'done') throw new Error('import did not end with done');
  return { events, rows, errors, done };
}

describe('classifyName', () => {
  it('recognises track files, gzip members and archives, and ignores the rest', () => {
    expect(classifyName('activities/123.gpx')).toBe('track');
    expect(classifyName('activities/123.FIT')).toBe('track');
    expect(classifyName('activities/123.fit.gz')).toBe('track-gz');
    expect(classifyName('a/b.TCX.GZ')).toBe('track-gz');
    expect(classifyName('DI_CONNECT/Uploaded.zip')).toBe('zip');
    expect(classifyName('activities.csv')).toBe('ignored');
    expect(classifyName('__MACOSX/activities/._123.gpx')).toBe('ignored');
    expect(classifyName('media/photo.jpg')).toBe('ignored');
    expect(classifyName('gpx')).toBe('ignored');
  });
});

describe('runImport', () => {
  it('imports loose files with only the fields the table stores', async () => {
    const { rows, done, errors } = await run([
      { name: 'run.gpx', blob: blobOf(gpx(0, { type: 'running' })) },
      { name: 'ride.gpx', blob: blobOf(gpx(1, { type: 'cycling', speed: 8, meters: 12_000 })) },
    ]);
    expect(errors).toEqual([]);
    expect(done.progress.tracks).toBe(2);
    expect(done.progress.bySport).toEqual({ run: 1, bike: 1, other: 0 });
    expect(rows.map((r) => r.sport)).toEqual(['run', 'bike']);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(
        ['bbox', 'distance_meters', 'encoded_polyline', 'external_activity_id', 'source', 'sport', 'started_at'].sort()
      );
      expect(row.source).toBe('gpx_upload');
      // Date only: midnight UTC of the activity's day, no time of day.
      expect(row.started_at).toMatch(/^2026-03-1[45]T00:00:00\.000Z$/);
      expect(row.encoded_polyline.length).toBeLessThan(2500);
      expect(row.external_activity_id).toMatch(/^t-[0-9a-f]{32}$/);
      expect(JSON.stringify(row)).not.toContain('151');
    }
    expect(rows[0]!.distance_meters).toBeGreaterThan(2500);
    expect(rows[0]!.distance_meters).toBeLessThan(3100);
  });

  it('reads an export archive: gzip members, nested archives, junk, indoor activities and duplicates', async () => {
    const inner = await buildZip([
      { name: 'user_1001.gpx', data: text(gpx(10)) },
      { name: 'user_1002.gpx', data: text(gpx(11)) },
    ]);
    const indoor =
      '<?xml version="1.0"?><gpx version="1.1" creator="x"><trk><name>Treadmill</name><trkseg></trkseg></trk></gpx>';
    const archive = await buildZip([
      { name: 'activities/', data: new Uint8Array(0), method: 0 },
      { name: 'activities/1.gpx', data: text(gpx(0)) },
      { name: 'activities/2.gpx.gz', data: await gzip(text(gpx(1))), method: 0 },
      { name: 'activities/3.gpx', data: text(gpx(2)), method: 0 },
      { name: 'activities/3-copy.gpx', data: text(gpx(2)) },
      { name: 'activities/treadmill.gpx', data: text(indoor) },
      { name: 'activities/broken.gpx', data: text('this was never a GPX file') },
      { name: 'activities/garbage.fit', data: new Uint8Array(400).fill(7) },
      { name: 'activities/bad.gpx.gz', data: text('this is not gzip'), method: 0 },
      { name: 'activities.csv', data: text('Activity ID,Activity Type\n1,Run\n') },
      { name: 'media/photo.jpg', data: new Uint8Array(100) },
      { name: 'DI_CONNECT/UploadedFiles_Part1.zip', data: inner, method: 0 },
    ]);
    const { rows, done, errors } = await run([{ name: 'export.zip', blob: blobOf(archive) }]);

    expect(rows).toHaveLength(5);
    expect(new Set(rows.map((r) => r.external_activity_id)).size).toBe(5);
    expect(rows.every((r) => r.source === 'zip_import')).toBe(true);
    expect(done.progress).toMatchObject({
      tracks: 5,
      duplicates: 1,
      skippedNoGps: 1,
      ignored: 2,
      errors: 3,
      filesTotal: 10,
      filesDone: 10,
    });
    expect(errors.map((e) => e.name).sort()).toEqual([
      'export.zip › activities/bad.gpx.gz',
      'export.zip › activities/broken.gpx',
      'export.zip › activities/garbage.fit',
    ]);
    expect(done.cancelled).toBe(false);
    expect(done.stopped).toBeNull();
  });

  it('gives the same ids on a second import, and the same id from a loose file and an archive', async () => {
    const archive = await buildZip([{ name: 'a/1.gpx', data: text(gpx(0)) }]);
    const first = await run([{ name: 'export.zip', blob: blobOf(archive) }]);
    const second = await run([{ name: 'export.zip', blob: blobOf(archive) }]);
    const loose = await run([{ name: 'renamed.gpx', blob: blobOf(gpx(0)) }]);
    expect(first.rows[0]!.external_activity_id).toBe(second.rows[0]!.external_activity_id);
    expect(first.rows[0]!.external_activity_id).toBe(loose.rows[0]!.external_activity_id);
    expect(first.rows[0]!.encoded_polyline).toBe(second.rows[0]!.encoded_polyline);
  });

  it('applies privacy zones before a row exists: nothing within the zone, nothing bridging it', async () => {
    const zone: PrivacyZone = { ...HOME, radiusM: 400 };
    // Out through the zone edge and back home: the classic "starts and ends at the front door".
    const outAndBack = syntheticGpx({ ...HOME, meters: 4000, startMs: T0, seed: 3, heading: 40 });
    const { rows, done } = await run(
      [
        { name: 'home.gpx', blob: blobOf(outAndBack) },
        { name: 'tiny.gpx', blob: blobOf(syntheticGpx({ ...HOME, meters: 250, startMs: T0 + 5000, seed: 4 })) },
      ],
      { privacy: { zones: [zone] } }
    );
    expect(done.progress.hidden).toBe(1);
    expect(rows).toHaveLength(1);
    const parts = decodeParts(rows[0]!.encoded_polyline);
    expect(parts.length).toBeGreaterThanOrEqual(1);
    const centre: [number, number] = [zone.lng, zone.lat];
    for (const part of parts) {
      for (let i = 0; i < part.length; i++) {
        expect(distanceMeters(part[i]!, centre)).toBeGreaterThan(400);
        if (i > 0) expect(pointToSegmentMeters(centre, part[i - 1]!, part[i]!)).toBeGreaterThan(399);
      }
    }
    const [minLng, minLat, maxLng, maxLat] = rows[0]!.bbox;
    // The bbox is of the trimmed line, so it cannot give the start away either.
    const startInsideBbox = HOME.lng > minLng && HOME.lng < maxLng && HOME.lat > minLat && HOME.lat < maxLat;
    const bboxCorner = distanceMeters([minLng, minLat], centre);
    expect(startInsideBbox && bboxCorner < 50).toBe(false);
  });

  it('stops at the track limit and says so', async () => {
    const sources = Array.from({ length: 6 }, (_, i) => ({ name: `${i}.gpx`, blob: blobOf(gpx(i)) }));
    const { rows, done } = await run(sources, { limits: { maxTracks: 4 } });
    expect(rows).toHaveLength(4);
    expect(done.stopped).toMatch(/up to 4 activities/);
  });

  it('stops at the total unpacked size limit', async () => {
    const sources = Array.from({ length: 5 }, (_, i) => ({ name: `${i}.gpx`, blob: blobOf(gpx(i)) }));
    const one = sources[0]!.blob.size;
    const { rows, done } = await run(sources, { limits: { maxTotalBytes: one * 2 + 10 } });
    expect(rows).toHaveLength(2);
    expect(done.stopped).toMatch(/smaller parts/);
  });

  it('rejects an oversized file and a zip bomb entry without stopping the import', async () => {
    const bomb = await buildZip([
      { name: 'bomb.gpx', data: new Uint8Array(8 * 1024 * 1024), declaredSize: 100 },
      { name: 'ok.gpx', data: text(gpx(0)) },
    ]);
    const { rows, errors } = await run(
      [
        { name: 'huge.gpx', blob: blobOf(new Uint8Array(3 * 1024 * 1024)) },
        { name: 'export.zip', blob: blobOf(bomb) },
      ],
      { limits: { maxFileBytes: 2 * 1024 * 1024 } }
    );
    expect(rows).toHaveLength(1);
    expect(errors.map((e) => e.name)).toEqual(['huge.gpx', 'export.zip › bomb.gpx']);
    expect(errors.every((e) => /Larger than 2 MB/.test(e.message))).toBe(true);
  });

  it('reports a corrupt archive as one error and carries on with the other sources', async () => {
    const archive = await buildZip([{ name: '1.gpx', data: text(gpx(0)) }]);
    const { rows, errors, done } = await run([
      { name: 'cut.zip', blob: blobOf(archive.subarray(0, archive.length - 9)) },
      { name: 'notes.txt', blob: blobOf('hello') },
      { name: 'ok.gpx', blob: blobOf(gpx(1)) },
    ]);
    expect(rows).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.name).toBe('cut.zip');
    expect(done.progress.ignored).toBe(1);
  });

  it('cancels between files and still ends with done', async () => {
    const controller = new AbortController();
    const sources = Array.from({ length: 30 }, (_, i) => ({ name: `${i}.gpx`, blob: blobOf(gpx(i)) }));
    const events: ImportEvent[] = [];
    await runImport(
      sources,
      { privacy: { zones: [] }, batchSize: 1, cooperative: true },
      (e) => {
        events.push(e);
        if (e.type === 'tracks' && events.filter((x) => x.type === 'tracks').length === 3) controller.abort();
      },
      controller.signal
    );
    const done = events[events.length - 1]!;
    expect(done.type === 'done' && done.cancelled).toBe(true);
    expect(events.filter((e) => e.type === 'tracks').length).toBeLessThan(6);
  });

  it('caps how many per-file errors are reported one by one', async () => {
    const sources = Array.from({ length: 12 }, (_, i) => ({ name: `${i}.fit`, blob: blobOf(new Uint8Array(50).fill(1)) }));
    const { errors, done } = await run(sources, { limits: { maxReportedErrors: 5 } });
    expect(errors).toHaveLength(5);
    expect(done.progress.errors).toBe(12);
  });
});
