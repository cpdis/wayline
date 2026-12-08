import { pathLengthMeters } from '../../../shared/heatmap/geometry';
import type { LngLat } from '../../../shared/heatmap/polyline';
import type { PrivacyOptions } from '../../../shared/heatmap/privacy';
import {
  activityDay,
  buildTrackGeometry,
  classifySport,
  fileActivityId,
  MAX_TRACKS_PER_USER,
  type HeatmapSource,
  type HeatmapSport,
} from '../../../shared/heatmap/track';
import { parseTrack } from '../routeImport/parse';
import { gunzip, openZip, readZipEntry, readZipEntryBlob, type ZipEntry } from './zip';

/**
 * Heatmap import: files, folders and export archives in, privacy-trimmed simplified tracks out.
 * Runs in a Web Worker (heatmapImport.worker.ts) or, where workers are unavailable, in the
 * calling thread, yielding between files.
 *
 * Everything happens in the browser. What leaves this module is only what `heatmap_tracks`
 * stores: a simplified line with the privacy zones already cut out, the sport, the activity's
 * calendar day, a distance and an opaque id. Heart rate, pace, per-point times, device details
 * and the files themselves are read and dropped here.
 *
 * Memory: one file is held at a time. Archive entries are inflated one by one from Blob slices.
 */

export interface ImportSource {
  /** File name, with its folder path when it came from a dropped folder. */
  name: string;
  blob: Blob;
}

export interface ImportLimits {
  /** One track file, unpacked. */
  maxFileBytes: number;
  /** Everything unpacked in one import. */
  maxTotalBytes: number;
  /** An archive inside an archive (Garmin exports), unpacked. */
  maxNestedArchiveBytes: number;
  /** Entries per archive. */
  maxArchiveEntries: number;
  /** Tracks produced by one import. */
  maxTracks: number;
  /** Points kept per file before simplification (longer files are thinned evenly). */
  maxPointsPerFile: number;
  /** Per-file problems reported individually; beyond this only the count grows. */
  maxReportedErrors: number;
}

export const DEFAULT_IMPORT_LIMITS: ImportLimits = {
  maxFileBytes: 40 * 1024 * 1024,
  maxTotalBytes: 6 * 1024 * 1024 * 1024,
  maxNestedArchiveBytes: 1024 * 1024 * 1024,
  maxArchiveEntries: 100_000,
  maxTracks: MAX_TRACKS_PER_USER,
  maxPointsPerFile: 100_000,
  maxReportedErrors: 200,
};

/** One row for `public.heatmap_tracks`, minus `user_id`. */
export interface HeatmapTrackRow {
  source: HeatmapSource;
  external_activity_id: string;
  sport: HeatmapSport;
  started_at: string | null;
  encoded_polyline: string;
  bbox: [number, number, number, number];
  distance_meters: number;
}

export interface ImportProgress {
  /** Track files found so far (grows as archives are opened). */
  filesTotal: number;
  filesDone: number;
  tracks: number;
  bySport: Record<HeatmapSport, number>;
  /** Files with no GPS positions (treadmill, pool, strength...). */
  skippedNoGps: number;
  /** The same activity seen twice in this import. */
  duplicates: number;
  /** Nothing left after privacy trimming, or too short to draw. */
  hidden: number;
  /** Files that are not GPX, TCX, FIT or an archive. */
  ignored: number;
  errors: number;
  current: string;
}

export type ImportEvent =
  | { type: 'progress'; progress: ImportProgress }
  | { type: 'tracks'; rows: HeatmapTrackRow[] }
  | { type: 'error'; name: string; message: string }
  | { type: 'done'; progress: ImportProgress; cancelled: boolean; stopped: string | null };

export interface ImportOptions {
  privacy: PrivacyOptions;
  limits?: Partial<ImportLimits>;
  /** Rows per `tracks` event. */
  batchSize?: number;
  /** Yield to the event loop between files (in-thread fallback). */
  cooperative?: boolean;
}

const TRACK_RE = /\.(gpx|tcx|fit)(\.gz)?$/i;
const ZIP_RE = /\.zip$/i;
const PROGRESS_INTERVAL_MS = 120;
const MAX_ARCHIVE_DEPTH = 2;

type Kind = 'track' | 'track-gz' | 'zip' | 'ignored';

export function classifyName(name: string): Kind {
  const base = name.slice(name.lastIndexOf('/') + 1);
  // macOS resource forks and metadata folders that ride along in archives.
  if (base.startsWith('._') || name.includes('__MACOSX/')) return 'ignored';
  const match = TRACK_RE.exec(base);
  if (match) return match[2] ? 'track-gz' : 'track';
  return ZIP_RE.test(base) ? 'zip' : 'ignored';
}

function emptyProgress(): ImportProgress {
  return {
    filesTotal: 0,
    filesDone: 0,
    tracks: 0,
    bySport: { run: 0, bike: 0, other: 0 },
    skippedNoGps: 0,
    duplicates: 0,
    hidden: 0,
    ignored: 0,
    errors: 0,
    current: '',
  };
}

const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * Runs an import to completion, reporting through `emit`. Never rejects: every failure is an
 * `error` event for one file, and the run always ends with `done`.
 */
export async function runImport(
  sources: readonly ImportSource[],
  options: ImportOptions,
  emit: (event: ImportEvent) => void,
  signal?: AbortSignal
): Promise<void> {
  const limits: ImportLimits = { ...DEFAULT_IMPORT_LIMITS, ...options.limits };
  const batchSize = Math.max(1, options.batchSize ?? 50);
  const progress = emptyProgress();
  const seenIds = new Set<string>();
  let batch: HeatmapTrackRow[] = [];
  let totalBytes = 0;
  let stopped: string | null = null;
  let lastProgressAt = 0;
  let lastYieldAt = nowMs();

  const aborted = (): boolean => signal?.aborted === true;
  const halted = (): boolean => aborted() || stopped !== null;

  const report = (force = false): void => {
    const t = nowMs();
    if (!force && t - lastProgressAt < PROGRESS_INTERVAL_MS) return;
    lastProgressAt = t;
    emit({ type: 'progress', progress: { ...progress, bySport: { ...progress.bySport } } });
  };
  const flush = (): void => {
    if (batch.length === 0) return;
    emit({ type: 'tracks', rows: batch });
    batch = [];
  };
  const fail = (name: string, message: string): void => {
    progress.errors += 1;
    if (progress.errors <= limits.maxReportedErrors) emit({ type: 'error', name, message });
  };
  const pause = async (): Promise<void> => {
    if (!options.cooperative) return;
    if (nowMs() - lastYieldAt < 12) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    lastYieldAt = nowMs();
  };

  const handleTrackBytes = async (
    bytes: Uint8Array,
    name: string,
    fromArchive: boolean,
    label: string = name
  ): Promise<void> => {
    totalBytes += bytes.byteLength;
    if (totalBytes > limits.maxTotalBytes) {
      stopped = 'This import is larger than Wayline can unpack in one go. Import it in smaller parts.';
      return;
    }
    const parsed = parseTrack(bytes, name.replace(/\.gz$/i, ''), {
      maxBytes: limits.maxFileBytes,
      maxPoints: limits.maxPointsPerFile,
    });
    if (!parsed.ok) {
      if (parsed.error.code === 'no_points' || parsed.error.code === 'empty') progress.skippedNoGps += 1;
      else fail(label, parsed.error.message);
      return;
    }
    const points = parsed.track.points;
    const coords: LngLat[] = new Array<LngLat>(points.length);
    let startTime: number | undefined;
    let endTime: number | undefined;
    for (let i = 0; i < points.length; i++) {
      const p = points[i]!;
      coords[i] = [p.lng, p.lat];
      if (p.time !== undefined) {
        if (startTime === undefined) startTime = p.time;
        endTime = p.time;
      }
    }
    if (coords.length < 2) {
      progress.skippedNoGps += 1;
      return;
    }
    const id = await fileActivityId(coords, startTime);
    if (seenIds.has(id)) {
      progress.duplicates += 1;
      return;
    }
    seenIds.add(id);
    const geometry = buildTrackGeometry(coords, options.privacy);
    if (!geometry) {
      progress.hidden += 1;
      return;
    }
    const duration =
      startTime !== undefined && endTime !== undefined ? (endTime - startTime) / 1000 : undefined;
    const sport = classifySport(parsed.track.sport, pathLengthMeters(coords), duration);
    batch.push({
      source: fromArchive ? 'zip_import' : parsed.format === 'fit' ? 'fit_upload' : 'gpx_upload',
      external_activity_id: id,
      sport,
      started_at: activityDay(startTime),
      encoded_polyline: geometry.encoded,
      bbox: geometry.bbox,
      distance_meters: geometry.distanceMeters,
    });
    progress.tracks += 1;
    progress.bySport[sport] += 1;
    if (batch.length >= batchSize) flush();
    if (progress.tracks >= limits.maxTracks) {
      stopped = `Heatmaps hold up to ${limits.maxTracks.toLocaleString('en-US')} activities; the rest of this import was left out.`;
    }
  };

  const handleArchive = async (blob: Blob, archiveName: string, depth: number): Promise<void> => {
    const opened = await openZip(blob, {
      maxEntries: limits.maxArchiveEntries,
      maxDirectoryBytes: 64 * 1024 * 1024,
    });
    if (!opened.ok) {
      fail(archiveName, opened.error);
      return;
    }
    const work: Array<{ entry: ZipEntry; kind: Exclude<Kind, 'ignored'> }> = [];
    for (const entry of opened.entries) {
      if (entry.isDirectory) continue;
      const kind = classifyName(entry.name);
      if (kind === 'ignored') progress.ignored += 1;
      else work.push({ entry, kind });
    }
    progress.filesTotal += work.filter((w) => w.kind !== 'zip').length;
    report(true);

    for (const { entry, kind } of work) {
      if (halted()) return;
      const label = `${archiveName} › ${entry.name}`;
      progress.current = entry.name;
      if (kind === 'zip') {
        if (depth + 1 >= MAX_ARCHIVE_DEPTH) {
          fail(label, 'Archives nested this deeply are not read.');
          continue;
        }
        const inner = await readZipEntryBlob(blob, entry, limits.maxNestedArchiveBytes);
        if (!inner.ok) fail(label, inner.error);
        else await handleArchive(inner.blob, entry.name, depth + 1);
        continue;
      }
      // A gzip member is bounded twice: packed here, unpacked in gunzip.
      const raw = await readZipEntry(blob, entry, limits.maxFileBytes);
      if (!raw.ok) {
        fail(label, raw.error);
      } else if (kind === 'track-gz') {
        const unpacked = await gunzip(raw.bytes, limits.maxFileBytes);
        if (!unpacked.ok) fail(label, unpacked.error);
        else await handleTrackBytes(unpacked.bytes, entry.name, true, label);
      } else {
        await handleTrackBytes(raw.bytes, entry.name, true, label);
      }
      progress.filesDone += 1;
      report();
      await pause();
    }
  };

  try {
    const plain = sources.filter((s) => {
      const kind = classifyName(s.name);
      return kind === 'track' || kind === 'track-gz';
    });
    progress.filesTotal = plain.length;
    report(true);

    for (const source of sources) {
      if (halted()) break;
      const kind = classifyName(source.name);
      progress.current = source.name;
      if (kind === 'ignored') {
        progress.ignored += 1;
        continue;
      }
      if (kind === 'zip') {
        await handleArchive(source.blob, source.name, 0);
        continue;
      }
      try {
        if (source.blob.size > limits.maxFileBytes) {
          fail(source.name, `Larger than ${Math.round(limits.maxFileBytes / (1024 * 1024))} MB.`);
        } else if (kind === 'track-gz') {
          const unpacked = await gunzip(source.blob, limits.maxFileBytes);
          if (!unpacked.ok) fail(source.name, unpacked.error);
          else await handleTrackBytes(unpacked.bytes, source.name, false);
        } else {
          await handleTrackBytes(new Uint8Array(await source.blob.arrayBuffer()), source.name, false);
        }
      } catch (err) {
        fail(source.name, `Could not read the file (${err instanceof Error ? err.message : 'unknown error'}).`);
      }
      progress.filesDone += 1;
      report();
      await pause();
    }
  } catch (err) {
    // Belt and braces: nothing above should throw, but an import must always end with `done`.
    fail('import', err instanceof Error ? err.message : 'Unexpected error.');
  }

  flush();
  progress.current = '';
  emit({
    type: 'done',
    progress: { ...progress, bySport: { ...progress.bySport } },
    cancelled: aborted(),
    stopped,
  });
}
