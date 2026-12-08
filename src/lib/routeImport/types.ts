import type { Sport } from '../../types/route';

export type TrackFormat = 'gpx' | 'tcx' | 'fit';

/** One position from an imported file. `time` is Unix epoch milliseconds. */
export interface TrackPoint {
  lng: number;
  lat: number;
  ele?: number;
  time?: number;
}

export interface ParsedTrack {
  name?: string;
  sport?: Sport;
  points: TrackPoint[];
}

export type RouteImportErrorCode =
  | 'empty'
  | 'too_large'
  | 'unknown_format'
  | 'malformed'
  | 'no_points';

export interface RouteImportError {
  code: RouteImportErrorCode;
  message: string;
}

export interface ParseStats {
  /** Valid points found in the file before any downsampling. */
  sourcePointCount: number;
  /** True when the point list was thinned to stay under `maxPoints`. */
  downsampled: boolean;
  /** For GPX: which element kind the points came from. */
  sourceKind?: 'track' | 'route' | 'waypoints';
}

export type ParseTrackResult =
  | {
      ok: true;
      format: TrackFormat;
      track: ParsedTrack;
      stats: ParseStats;
      /** Non-fatal problems (bad CRC, truncated file, skipped points...). */
      warnings: string[];
    }
  | {
      ok: false;
      format: TrackFormat | null;
      error: RouteImportError;
      warnings: string[];
    };

export interface ParseTrackOptions {
  /** Reject inputs larger than this many bytes. Default 40 MiB. */
  maxBytes?: number;
  /** Downsample (uniformly, keeping first and last) above this many points. Default 200 000. */
  maxPoints?: number;
}

export const DEFAULT_MAX_BYTES = 40 * 1024 * 1024;
export const DEFAULT_MAX_POINTS = 200_000;
