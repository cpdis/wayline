import { distanceMeters, pointToSegmentMeters } from './geometry';
import type { LngLat } from './polyline';

/**
 * Home privacy trimming. The same code runs in the browser (before an import is uploaded) and in
 * the Worker (before a Garmin activity is inserted), so the two cannot drift apart.
 *
 * Rules:
 * - Every point inside a zone is dropped. A segment whose two ends are outside but which passes
 *   through a zone is dropped too.
 * - Nothing is ever drawn across a removed section: the track is split into separate parts.
 * - Each cut end is pulled back a little further by a per-track pseudo-random distance, so the
 *   ends of many tracks do not all sit exactly on the zone's circle (which would let anyone
 *   holding the tracks draw that circle and find its centre).
 * - Optionally the first and last `trimEndsM` metres of every track are dropped, zone or not.
 */
export interface PrivacyZone {
  lat: number;
  lng: number;
  radiusM: number;
}

export interface PrivacyOptions {
  zones: readonly PrivacyZone[];
  /** Drop this many metres from the start and end of every track. 0 or undefined: off. */
  trimEndsM?: number;
  /**
   * Split at jumps longer than MAX_SEGMENT_GAP_M (default true). Off when re-trimming stored
   * tracks, whose simplified segments along a straight road can legitimately be that long.
   */
  splitGaps?: boolean;
}

export const MIN_ZONE_RADIUS_M = 100;
export const MAX_ZONE_RADIUS_M = 2000;
export const DEFAULT_ZONE_RADIUS_M = 400;
export const MAX_PRIVACY_ZONES = 5;
export const MAX_TRIM_ENDS_M = 2000;
/** A jump this long between two fixes is a pause or lost signal, not movement: never bridge it. */
export const MAX_SEGMENT_GAP_M = 2000;
const MAX_EXTRA_TRIM_M = 150;
/** Long segments are cut into steps of this length before trimming, so a cut lands near the zone. */
const DENSIFY_STEP_M = 20;

/** Validates untrusted zone data (the settings row, a form); anything malformed is dropped. */
export function sanitizeZones(value: unknown): PrivacyZone[] {
  if (!Array.isArray(value)) return [];
  const zones: PrivacyZone[] = [];
  for (const raw of value) {
    if (zones.length >= MAX_PRIVACY_ZONES) break;
    if (typeof raw !== 'object' || raw === null) continue;
    const { lat, lng, radiusM } = raw as Record<string, unknown>;
    if (
      typeof lat !== 'number' ||
      typeof lng !== 'number' ||
      typeof radiusM !== 'number' ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      !Number.isFinite(radiusM) ||
      Math.abs(lat) > 90 ||
      Math.abs(lng) > 180
    ) {
      continue;
    }
    zones.push({
      lat: Math.round(lat * 1e5) / 1e5,
      lng: Math.round(lng * 1e5) / 1e5,
      radiusM: Math.round(Math.min(MAX_ZONE_RADIUS_M, Math.max(MIN_ZONE_RADIUS_M, radiusM))),
    });
  }
  return zones;
}

export function sanitizeTrimEnds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(Math.min(MAX_TRIM_ENDS_M, value));
}

function insideAnyZone(p: LngLat, zones: readonly PrivacyZone[]): PrivacyZone | null {
  for (const zone of zones) {
    if (distanceMeters(p, [zone.lng, zone.lat]) <= zone.radiusM) return zone;
  }
  return null;
}

function segmentCrossesZone(a: LngLat, b: LngLat, zones: readonly PrivacyZone[]): PrivacyZone | null {
  for (const zone of zones) {
    if (pointToSegmentMeters([zone.lng, zone.lat], a, b) <= zone.radiusM) return zone;
  }
  return null;
}

/** Deterministic 0..1 from a point, so re-importing a file trims it identically. */
function unitHash(p: LngLat, salt: number): number {
  let h = 2166136261 ^ salt;
  h = Math.imul(h ^ Math.round(p[0] * 1e5), 16777619);
  h = Math.imul(h ^ Math.round(p[1] * 1e5), 16777619);
  h ^= h >>> 13;
  h = Math.imul(h, 0x5bd1e995);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

/** Drops points from the start until at least `meters` of path have gone. */
function dropLeading(part: LngLat[], meters: number): LngLat[] {
  if (!(meters > 0)) return part;
  let travelled = 0;
  for (let i = 1; i < part.length; i++) {
    travelled += distanceMeters(part[i - 1]!, part[i]!);
    if (travelled >= meters) return part.slice(i);
  }
  return [];
}

function dropTrailing(part: LngLat[], meters: number): LngLat[] {
  if (!(meters > 0)) return part;
  return dropLeading(part.slice().reverse(), meters).reverse();
}

/**
 * Sparse tracks (planned routes, or stored tracks already simplified to a few long segments) are
 * resampled so that trimming removes the stretch near a zone, not a whole kilometre-long segment.
 * Only the segments where a cut can fall are resampled: those within reach of a zone (its radius
 * plus the extra pull-back) and, with end trimming on, those in the first and last `trimEnds`
 * metres. Everything else is left as it is, so a long sparse track costs nothing extra.
 */
function densify(track: LngLat[], zones: readonly PrivacyZone[], trimEnds: number, skipAboveM: number): LngLat[] {
  const lengths: number[] = [0];
  for (let i = 1; i < track.length; i++) lengths.push(distanceMeters(track[i - 1]!, track[i]!));
  let total = 0;
  if (trimEnds > 0) for (const d of lengths) total += d;

  const out: LngLat[] = [];
  let travelled = 0;
  for (let i = 0; i < track.length; i++) {
    const p = track[i]!;
    if (i > 0) {
      const prev = track[i - 1]!;
      const d = lengths[i]!;
      const nearEnd = trimEnds > 0 && (travelled < trimEnds || total - travelled - d < trimEnds);
      travelled += d;
      if (d > DENSIFY_STEP_M && d <= skipAboveM) {
        const nearZone =
          nearEnd ||
          zones.some(
            (zone) =>
              pointToSegmentMeters([zone.lng, zone.lat], prev, p) <= zone.radiusM + MAX_EXTRA_TRIM_M + DENSIFY_STEP_M
          );
        if (nearZone) {
          const steps = Math.ceil(d / DENSIFY_STEP_M);
          for (let k = 1; k < steps; k++) {
            const t = k / steps;
            out.push([prev[0] + (p[0] - prev[0]) * t, prev[1] + (p[1] - prev[1]) * t]);
          }
        }
      }
    }
    out.push(p);
  }
  return out;
}

/** True when any point or segment of the track comes within a zone. */
export function touchesAnyZone(points: readonly LngLat[], zones: readonly PrivacyZone[]): boolean {
  if (zones.length === 0) return false;
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    if (insideAnyZone(p, zones)) return true;
    if (i > 0 && segmentCrossesZone(points[i - 1]!, p, zones)) return true;
  }
  return false;
}

interface Run {
  points: LngLat[];
  /** The zone whose removal created this end, when the end is a privacy cut. */
  startCut: PrivacyZone | null;
  endCut: PrivacyZone | null;
}

/**
 * Applies the privacy rules to one track and returns its surviving parts (each at least two
 * points; possibly none). Also splits at signal gaps longer than MAX_SEGMENT_GAP_M unless told not to.
 */
export function applyPrivacy(points: readonly LngLat[], options: PrivacyOptions): LngLat[][] {
  const zones = options.zones;
  const trimEnds = sanitizeTrimEnds(options.trimEndsM);
  const splitGaps = options.splitGaps !== false;
  let track = points.slice();
  if (zones.length > 0 || trimEnds > 0) {
    track = densify(track, zones, trimEnds, splitGaps ? MAX_SEGMENT_GAP_M : Infinity);
  }
  if (trimEnds > 0) track = dropTrailing(dropLeading(track, trimEnds), trimEnds);

  const runs: Run[] = [];
  let current: Run | null = null;
  let pendingCut: PrivacyZone | null = null;
  const close = (cut: PrivacyZone | null) => {
    if (current) {
      current.endCut = cut;
      runs.push(current);
      current = null;
    }
  };

  for (const p of track) {
    const zone = zones.length > 0 ? insideAnyZone(p, zones) : null;
    if (zone) {
      close(zone);
      pendingCut = zone;
      continue;
    }
    if (current) {
      const prev: LngLat = current.points[current.points.length - 1]!;
      const crossed = zones.length > 0 ? segmentCrossesZone(prev, p, zones) : null;
      if (crossed) {
        close(crossed);
        pendingCut = crossed;
      } else if (splitGaps && distanceMeters(prev, p) > MAX_SEGMENT_GAP_M) {
        close(null);
      }
    }
    if (!current) {
      current = { points: [], startCut: pendingCut, endCut: null };
      pendingCut = null;
    }
    current.points.push(p);
  }
  close(null);

  const parts: LngLat[][] = [];
  for (const run of runs) {
    let part = run.points;
    if (run.startCut && part.length > 0) {
      const extra = unitHash(part[0]!, 1) * Math.min(MAX_EXTRA_TRIM_M, run.startCut.radiusM * 0.4);
      part = dropLeading(part, extra);
    }
    if (run.endCut && part.length > 0) {
      const extra =
        unitHash(part[part.length - 1]!, 2) * Math.min(MAX_EXTRA_TRIM_M, run.endCut.radiusM * 0.4);
      part = dropTrailing(part, extra);
    }
    if (part.length >= 2) parts.push(part);
  }
  return parts;
}
