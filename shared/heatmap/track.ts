import { bboxOf, pathLengthMeters, simplifyMeters } from './geometry';
import { decodeParts, encodeParts, type LngLat } from './polyline';
import { applyPrivacy, touchesAnyZone, type PrivacyOptions } from './privacy';

/**
 * The one pipeline that turns raw positions into what `heatmap_tracks` stores: privacy trim, then
 * Douglas-Peucker at about 15 m, then polyline5. Shared by the browser import and the Worker's
 * Garmin sync. Nothing but geometry, sport and the activity's date survives it.
 */
export type HeatmapSport = 'run' | 'bike' | 'other';
export type HeatmapSource = 'garmin_webhook' | 'gpx_upload' | 'fit_upload' | 'zip_import';

export const SIMPLIFY_TOLERANCE_M = 15;
/** `heatmap_tracks.encoded_polyline` check constraint. */
export const MAX_ENCODED_LENGTH = 65_536;
/** `heatmap_tracks_enforce_plan` row cap. */
export const MAX_TRACKS_PER_USER = 5_000;
/** Tracks shorter than this after trimming are noise (a watch started indoors, a GPS blip). */
export const MIN_TRACK_METERS = 100;
const RETRIM_TOLERANCE_M = 2;
/**
 * Zones are cut this much wider than the radius the user chose. Simplifying afterwards can pull a
 * line up to the tolerance towards a zone it curves around, and polyline5 rounds each point by up
 * to about a metre; the margin keeps both the stored points and the lines drawn between them
 * outside the radius the user actually asked for.
 */
export const ZONE_CUT_MARGIN_M = SIMPLIFY_TOLERANCE_M + 5;

const widened = (privacy: PrivacyOptions): PrivacyOptions => ({
  ...privacy,
  zones: privacy.zones.map((zone) => ({ ...zone, radiusM: zone.radiusM + ZONE_CUT_MARGIN_M })),
});

export interface TrackGeometry {
  encoded: string;
  bbox: [number, number, number, number];
  distanceMeters: number;
  pointCount: number;
}

function finish(parts: LngLat[][], toleranceM: number): TrackGeometry | null {
  let tolerance = toleranceM;
  for (let attempt = 0; attempt < 8; attempt++) {
    const simplified = parts.map((part) => simplifyMeters(part, tolerance));
    const encoded = encodeParts(simplified);
    if (encoded.length <= MAX_ENCODED_LENGTH) {
      const bbox = bboxOf(simplified);
      if (!bbox || !encoded) return null;
      return {
        encoded,
        bbox,
        distanceMeters: Math.round(simplified.reduce((sum, part) => sum + pathLengthMeters(part), 0)),
        pointCount: simplified.reduce((sum, part) => sum + part.length, 0),
      };
    }
    // An ultra-distance track: coarsen until it fits the column.
    tolerance *= 2;
  }
  return null;
}

/** Null when nothing worth storing survives (all inside a zone, or too short). */
export function buildTrackGeometry(
  points: readonly LngLat[],
  privacy: PrivacyOptions,
  toleranceM: number = SIMPLIFY_TOLERANCE_M
): TrackGeometry | null {
  if (points.length < 2) return null;
  const parts = applyPrivacy(points, widened(privacy));
  if (parts.length === 0) return null;
  let geometry = finish(parts, toleranceM);
  if (geometry && privacy.zones.length > 0) {
    // Check what will actually be stored, after simplifying and rounding, against the zones as
    // chosen. The margin makes this a no-op except for a track so long that `finish` had to
    // coarsen it; then the stored form is cut again.
    const recut = retrimEncoded(geometry.encoded, privacy);
    if (recut) geometry = recut.geometry;
  }
  return geometry && geometry.distanceMeters >= MIN_TRACK_METERS ? geometry : null;
}

/**
 * Re-applies privacy settings to an already stored track (the user added or moved a zone).
 * Returns null when the track is unchanged, `{ geometry: null }` when nothing is left of it.
 */
export function retrimEncoded(
  encoded: string,
  privacy: PrivacyOptions
): { geometry: TrackGeometry | null } | null {
  const before = decodeParts(encoded);
  // Detection uses the radius as chosen, the cut uses the widened one: a track trimmed once is
  // then clear of the plain radius by the margin and is left alone by every later pass.
  if (!before.some((part) => touchesAnyZone(part, privacy.zones))) return null;
  const after: LngLat[][] = [];
  for (const part of before) {
    // Stored tracks are already trimmed at their ends; only zones apply to them.
    after.push(...applyPrivacy(part, { zones: widened(privacy).zones, splitGaps: false }));
  }
  if (after.length === 0) return { geometry: null };
  // applyPrivacy resampled the long segments; a small tolerance removes those extra points again.
  const geometry = finish(after, RETRIM_TOLERANCE_M);
  return { geometry: geometry && geometry.distanceMeters >= MIN_TRACK_METERS ? geometry : null };
}

const RUN_MAX_MPS = 4.5; // 16 km/h average
const BIKE_MAX_MPS = 17; // 61 km/h average

/**
 * `known` is what the file or Garmin said, when it was a run or a ride. Otherwise the average
 * speed decides, and with no timestamps the track is `other`.
 */
export function classifySport(
  known: 'run' | 'bike' | undefined,
  distanceM: number,
  durationSec: number | undefined
): HeatmapSport {
  if (known === 'run' || known === 'bike') return known;
  if (durationSec === undefined || !(durationSec > 60) || !(distanceM > 0)) return 'other';
  const speed = distanceM / durationSec;
  if (speed <= RUN_MAX_MPS) return 'run';
  return speed <= BIKE_MAX_MPS ? 'bike' : 'other';
}

/** The activity's UTC calendar day as an ISO timestamp at midnight: all the schema is given. */
export function activityDay(timeMs: number | undefined): string | null {
  if (timeMs === undefined || !Number.isFinite(timeMs)) return null;
  // Before 1990 or in the far future: a device with no clock.
  if (timeMs < 631_152_000_000 || timeMs > Date.now() + 2 * 86_400_000) return null;
  return `${new Date(timeMs).toISOString().slice(0, 10)}T00:00:00.000Z`;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Stable id for an activity read from a file, used with the table's unique key so re-importing
 * (the same file, the same activity in another format, or an export that overlaps an earlier
 * one) updates the row instead of adding a duplicate.
 *
 * - With a start time: a hash of the start second. One person cannot start two activities in the
 *   same second, and the id is the same for the GPX and the FIT of one activity.
 * - Without one (planned routes, stripped files): a hash of the whole raw geometry.
 *
 * Deliberately not derived from the start coordinates plus time: such an id could be reversed by
 * brute force into a start location, and the start is exactly what privacy zones hide.
 */
export async function fileActivityId(
  points: readonly LngLat[],
  startTimeMs: number | undefined
): Promise<string> {
  if (startTimeMs !== undefined && Number.isFinite(startTimeMs) && startTimeMs > 631_152_000_000) {
    return `t-${(await sha256Hex(`wayline-heatmap|t|${Math.floor(startTimeMs / 1000)}`)).slice(0, 32)}`;
  }
  const chunks: string[] = [];
  for (const p of points) chunks.push(`${Math.round(p[0] * 1e5)},${Math.round(p[1] * 1e5)}`);
  return `g-${(await sha256Hex(`wayline-heatmap|g|${chunks.join(';')}`)).slice(0, 32)}`;
}
