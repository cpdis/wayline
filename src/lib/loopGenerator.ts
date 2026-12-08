/**
 * Smart Loop Generator geometry (plan Part B, Wave 3 item 10). Geometry only: the caller routes
 * each candidate's waypoints (Valhalla via the existing routing pipeline), then calls
 * {@link rescaleLoop} once if the routed distance misses the target by more than the tolerance.
 *
 * Sizing assumption (detour factor): road/trail networks are not straight lines, so the routed
 * length of a loop is roughly `detourFactor × straight-line polygon perimeter`. Published
 * circuity figures for urban street networks are about 1.2–1.4; we default to 1.3. The first
 * routed result gives the real factor for that area, which is what the one-shot rescale uses.
 */
import type { DistanceUnit } from '../types/route';
import { haversineMeters } from './geo';

export const DEFAULT_DETOUR_FACTOR = 1.3;
export const DEFAULT_LOOP_TOLERANCE = 0.08;

export type LoopShape = 'triangle' | 'teardrop';

export interface LngLat {
  lng: number;
  lat: number;
}

export interface LoopCandidate {
  /** Stable id derived from inputs, e.g. `loop-0-b090`. */
  id: string;
  /** Position in the generated set (0-based). */
  index: number;
  /** Heading of the loop from the start, degrees clockwise from north [0, 360). */
  bearingDegrees: number;
  shape: LoopShape;
  /** Distance from start to the loop's farthest waypoint, meters. */
  radiusMeters: number;
  /** Closed ordered waypoints: first and last are the start point. */
  waypoints: LngLat[];
  /** Straight-line perimeter of the waypoint polygon, meters. */
  polygonMeters: number;
  /** Detour factor used to size this candidate. */
  detourFactor: number;
  /** Expected routed length = polygonMeters × detourFactor. */
  estimatedRoutedMeters: number;
  targetDistanceMeters: number;
}

export interface LoopGeneratorInput {
  start: LngLat;
  targetDistanceMeters: number;
  /** Number of candidates, spread evenly around the compass. Default 3. */
  count?: number;
  /** Bearing of the first candidate in degrees. Default 0 (north). */
  seedBearing?: number;
  /** Default {@link DEFAULT_DETOUR_FACTOR}. */
  detourFactor?: number;
  /** Shapes cycled by candidate index. Default triangle, teardrop, triangle, … */
  shapes?: readonly LoopShape[];
}

/**
 * Shape templates: waypoint offsets as (bearing offset in degrees, distance as a fraction of
 * the radius), visited in order between leaving and returning to the start.
 * - triangle: equilateral, apex at the start (perimeter = 3r).
 * - teardrop: rounder far end, narrower neck at the start.
 */
const SHAPE_TEMPLATES: Record<LoopShape, ReadonlyArray<readonly [number, number]>> = {
  triangle: [
    [-30, 1],
    [30, 1],
  ],
  teardrop: [
    [-40, 0.8],
    [0, 1],
    [40, 0.8],
  ],
};

const normalizeBearing = (deg: number) => ((deg % 360) + 360) % 360;

/** Great-circle destination from `origin` after `distanceMeters` on `bearingDegrees`. */
export function destinationPoint(origin: LngLat, bearingDegrees: number, distanceMeters: number): LngLat {
  const R = 6371000;
  const toRad = Math.PI / 180;
  const delta = distanceMeters / R;
  const theta = bearingDegrees * toRad;
  const phi1 = origin.lat * toRad;
  const lambda1 = origin.lng * toRad;
  const phi2 = Math.asin(
    Math.sin(phi1) * Math.cos(delta) + Math.cos(phi1) * Math.sin(delta) * Math.cos(theta)
  );
  const lambda2 =
    lambda1 +
    Math.atan2(
      Math.sin(theta) * Math.sin(delta) * Math.cos(phi1),
      Math.cos(delta) - Math.sin(phi1) * Math.sin(phi2)
    );
  const lng = ((((lambda2 / toRad) + 540) % 360) + 360) % 360 - 180;
  return { lng, lat: phi2 / toRad };
}

function buildWaypoints(start: LngLat, bearing: number, shape: LoopShape, radius: number): LngLat[] {
  const pts: LngLat[] = [{ lng: start.lng, lat: start.lat }];
  for (const [offset, frac] of SHAPE_TEMPLATES[shape]) {
    pts.push(destinationPoint(start, normalizeBearing(bearing + offset), radius * frac));
  }
  pts.push({ lng: start.lng, lat: start.lat });
  return pts;
}

/** Sum of haversine legs along an ordered waypoint list. */
export function polylineLengthMeters(points: readonly LngLat[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1] as LngLat;
    const b = points[i] as LngLat;
    total += haversineMeters(a.lng, a.lat, b.lng, b.lat);
  }
  return total;
}

function makeCandidate(
  index: number,
  start: LngLat,
  bearing: number,
  shape: LoopShape,
  radius: number,
  detourFactor: number,
  target: number
): LoopCandidate {
  const waypoints = buildWaypoints(start, bearing, shape, radius);
  const polygonMeters = polylineLengthMeters(waypoints);
  return {
    id: `loop-${index}-b${Math.round(bearing).toString().padStart(3, '0')}`,
    index,
    bearingDegrees: bearing,
    shape,
    radiusMeters: radius,
    waypoints,
    polygonMeters,
    detourFactor,
    estimatedRoutedMeters: polygonMeters * detourFactor,
    targetDistanceMeters: target,
  };
}

/** Radius whose polygon perimeter equals `polygonTarget` (perimeter is ~linear in radius). */
function radiusForPerimeter(start: LngLat, bearing: number, shape: LoopShape, polygonTarget: number): number {
  const probe = 1000;
  const perProbe = polylineLengthMeters(buildWaypoints(start, bearing, shape, probe));
  let radius = perProbe > 0 ? (polygonTarget / perProbe) * probe : 0;
  // One refinement step removes the small curvature non-linearity on long loops.
  const actual = polylineLengthMeters(buildWaypoints(start, bearing, shape, radius));
  if (actual > 0) radius *= polygonTarget / actual;
  return radius;
}

/**
 * Generates `count` closed loop candidates at evenly spaced bearings, each sized so that
 * `polygon perimeter × detourFactor ≈ targetDistanceMeters`. Pure and deterministic.
 *
 * @throws RangeError for a non-positive/non-finite target or invalid start.
 */
export function generateLoopCandidates(input: LoopGeneratorInput): LoopCandidate[] {
  const { start, targetDistanceMeters: target } = input;
  if (!Number.isFinite(target) || target <= 0) {
    throw new RangeError('targetDistanceMeters must be a positive finite number');
  }
  if (!Number.isFinite(start.lng) || !Number.isFinite(start.lat) || Math.abs(start.lat) > 90) {
    throw new RangeError('start must be a valid lng/lat');
  }
  const count = Math.max(1, Math.floor(input.count ?? 3));
  const detour = input.detourFactor && input.detourFactor > 0 ? input.detourFactor : DEFAULT_DETOUR_FACTOR;
  const shapes = input.shapes && input.shapes.length > 0 ? input.shapes : (['triangle', 'teardrop'] as const);
  const seed = normalizeBearing(input.seedBearing ?? 0);

  const out: LoopCandidate[] = [];
  for (let i = 0; i < count; i++) {
    const bearing = normalizeBearing(seed + (i * 360) / count);
    const shape = shapes[i % shapes.length] as LoopShape;
    const radius = radiusForPerimeter(start, bearing, shape, target / detour);
    out.push(makeCandidate(i, start, bearing, shape, radius, detour, target));
  }
  return out;
}

export interface RescaleOptions {
  /** Clamp on the radius correction to avoid wild swings on a bad first route. Default [0.5, 2]. */
  minScale?: number;
  maxScale?: number;
}

/**
 * One-shot radius correction: assumes the routed length scales linearly with the radius
 * (i.e. the area's observed detour factor stays the same), so the new radius is
 * `radius × target / routed`. The returned candidate records the observed detour factor.
 */
export function rescaleLoop(
  candidate: LoopCandidate,
  routedDistanceMeters: number,
  targetDistanceMeters: number = candidate.targetDistanceMeters,
  options: RescaleOptions = {}
): LoopCandidate {
  if (!(routedDistanceMeters > 0) || !(targetDistanceMeters > 0)) return candidate;
  const minScale = options.minScale ?? 0.5;
  const maxScale = options.maxScale ?? 2;
  const scale = Math.min(maxScale, Math.max(minScale, targetDistanceMeters / routedDistanceMeters));
  const observedDetour =
    candidate.polygonMeters > 0 ? routedDistanceMeters / candidate.polygonMeters : candidate.detourFactor;
  const start = candidate.waypoints[0] as LngLat;
  return makeCandidate(
    candidate.index,
    start,
    candidate.bearingDegrees,
    candidate.shape,
    candidate.radiusMeters * scale,
    observedDetour,
    targetDistanceMeters
  );
}

/** True when `routed` is within ±`tolerance` (fraction, default 8%) of `target`. */
export function isWithinTolerance(
  routedDistanceMeters: number,
  targetDistanceMeters: number,
  tolerance: number = DEFAULT_LOOP_TOLERANCE
): boolean {
  if (!(targetDistanceMeters > 0) || !Number.isFinite(routedDistanceMeters)) return false;
  return Math.abs(routedDistanceMeters - targetDistanceMeters) <= tolerance * targetDistanceMeters;
}

const COMPASS_8 = ['North', 'Northeast', 'East', 'Southeast', 'South', 'Southwest', 'West', 'Northwest'];

/** 8-point compass word for a bearing. */
export function compassName(bearingDegrees: number): string {
  const idx = Math.round(normalizeBearing(bearingDegrees) / 45) % 8;
  return COMPASS_8[idx] as string;
}

export interface LoopNameInput {
  bearingDegrees: number;
  /** Routed distance once known, otherwise the target. */
  distanceMeters: number;
  unit?: DistanceUnit;
  /** Descriptor word, e.g. 'Trail' or 'Hills'. Default 'Loop'. */
  kind?: string;
}

/** Names like "North Loop 10.2 km" from bearing and distance. Never invents place names. */
export function suggestLoopName(input: LoopNameInput): string {
  const unit = input.unit ?? 'km';
  const value = input.distanceMeters / (unit === 'mi' ? 1609.344 : 1000);
  const kind = input.kind?.trim() || 'Loop';
  return `${compassName(input.bearingDegrees)} ${kind} ${value.toFixed(1)} ${unit}`;
}
