import { hasFitSignature, parseFitBytes } from './fit';
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_POINTS,
  type ParseStats,
  type ParsedTrack,
  type ParseTrackOptions,
  type ParseTrackResult,
  type TrackFormat,
} from './types';
import { decodeXmlBytes } from './xml';
import { parseGpxText, parseTcxText } from './xmlTracks';

function toBytes(input: ArrayBuffer | Uint8Array): Uint8Array {
  return input instanceof Uint8Array ? input : new Uint8Array(input);
}

function extensionFormat(filename?: string): TrackFormat | null {
  const m = /\.(gpx|tcx|fit)$/i.exec(filename?.trim() ?? '');
  return m && m[1] ? (m[1].toLowerCase() as TrackFormat) : null;
}

/**
 * Sniffs the content (FIT signature, or the XML root element) and falls back to the
 * file extension only when the content is inconclusive.
 */
export function detectFormat(
  input: ArrayBuffer | Uint8Array,
  filename?: string
): TrackFormat | null {
  const bytes = toBytes(input);
  if (hasFitSignature(bytes)) return 'fit';
  if (bytes.length > 0) {
    const head = decodeXmlBytes(bytes.subarray(0, Math.min(bytes.length, 8192)));
    const root = /<(?:[A-Za-z_][\w.-]*:)?(gpx|TrainingCenterDatabase)[\s>/]/i.exec(head);
    if (root && root[1]) return root[1].toLowerCase() === 'gpx' ? 'gpx' : 'tcx';
  }
  return extensionFormat(filename);
}

/**
 * Parses a GPX, TCX or FIT file into a flat point list. Never throws: malformed,
 * oversized or empty input yields `{ ok: false, error }`.
 */
export function parseTrack(
  input: ArrayBuffer | Uint8Array,
  filename?: string,
  options: ParseTrackOptions = {}
): ParseTrackResult {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxPoints = Math.max(2, options.maxPoints ?? DEFAULT_MAX_POINTS);
  let format: TrackFormat | null = null;
  try {
    const bytes = toBytes(input);
    if (bytes.length === 0) {
      return { ok: false, format: null, error: { code: 'empty', message: 'The file is empty.' }, warnings: [] };
    }
    if (bytes.length > maxBytes) {
      return {
        ok: false,
        format: extensionFormat(filename),
        error: {
          code: 'too_large',
          message: `The file is larger than ${Math.round(maxBytes / (1024 * 1024))} MB.`,
        },
        warnings: [],
      };
    }
    format = detectFormat(bytes, filename);
    if (!format) {
      return {
        ok: false,
        format: null,
        error: { code: 'unknown_format', message: 'Unrecognised file type. Use GPX, TCX or FIT.' },
        warnings: [],
      };
    }

    let outcome: { track: ParsedTrack; stats: ParseStats; warnings: string[] };
    if (format === 'fit') {
      const r = parseFitBytes(bytes, maxPoints);
      if (!r.ok) return { ok: false, format, error: r.error, warnings: r.warnings };
      outcome = r.value;
    } else {
      const text = decodeXmlBytes(bytes);
      const r = format === 'gpx' ? parseGpxText(text, maxPoints) : parseTcxText(text, maxPoints);
      if (r.elementCount === 0) {
        return {
          ok: false,
          format,
          error: { code: 'malformed', message: `Could not read this ${format.toUpperCase()} file.` },
          warnings: r.warnings,
        };
      }
      outcome = r;
    }

    if (outcome.track.points.length === 0) {
      return {
        ok: false,
        format,
        error: { code: 'no_points', message: 'The file contains no usable positions.' },
        warnings: outcome.warnings,
      };
    }
    const warnings = outcome.warnings.slice();
    if (outcome.stats.downsampled) {
      warnings.push(
        `Large file: ${outcome.stats.sourcePointCount} points were thinned to ${outcome.track.points.length}.`
      );
    }
    return { ok: true, format, track: outcome.track, stats: outcome.stats, warnings };
  } catch (err) {
    return {
      ok: false,
      format,
      error: {
        code: 'malformed',
        message: `Could not read the file: ${err instanceof Error ? err.message : String(err)}`,
      },
      warnings: [],
    };
  }
}
