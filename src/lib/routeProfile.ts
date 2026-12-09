/**
 * Shared, pure route-profile utilities used by the pace calculator and gradient colouring.
 *
 * Everything here works on the ordered `[lng, lat, elevationMeters]` coordinate list of the
 * active route. Distances use the same haversine metric as `geo.ts`, so along-route distances
 * line up with `buildElevationSamples` / `interpolatePointAtDistance`.
 */
import type { RouteSegment } from '../types/route';
import { haversineMeters } from './geo';

/** `[lng, lat, elevationMeters]`. Elevation may be missing or non-finite (treated as unknown). */
export type RouteCoordInput = readonly [number, number, number?];

export interface FlattenOptions {
  /**
   * When true, coordinates from segments flagged `elevationPending` get `NaN` elevation so they
   * are interpolated from neighbouring known elevations instead of using placeholder values.
   * Default true.
   */
  pendingElevationAsMissing?: boolean;
}

/**
 * Concatenates routed legs into the ordered coordinate list of the full route, skipping the
 * duplicated junction point at the start of every leg after the first. This is the same
 * convention used inline by `geo.buildElevationSamples`, `gpx.ts`, `garminCourse.ts` and
 * `routePreview.ts`.
 */
export function flattenSegmentCoords(
  segments: readonly RouteSegment[],
  options: FlattenOptions = {}
): [number, number, number][] {
  const pendingAsMissing = options.pendingElevationAsMissing ?? true;
  const out: [number, number, number][] = [];
  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s];
    if (!seg) continue;
    const pending = pendingAsMissing && Boolean(seg.elevationPending);
    for (let i = 0; i < seg.coords.length; i++) {
      if (s > 0 && i === 0) continue;
      const pt = seg.coords[i];
      if (!pt) continue;
      out.push([pt[0], pt[1], pending ? Number.NaN : pt[2]]);
    }
  }
  return out;
}

/** Route polyline with cumulative distance and gap-filled elevation. */
export interface RoutePath {
  lng: Float64Array;
  lat: Float64Array;
  /** Elevation with missing values linearly interpolated by distance (0 when none known). */
  ele: Float64Array;
  /** Cumulative along-route distance in meters at each vertex. */
  cum: Float64Array;
  totalMeters: number;
  /** False when no vertex had a finite elevation. */
  hasElevation: boolean;
}

/**
 * Builds a {@link RoutePath}. Vertices with non-finite lng/lat are dropped; duplicate and
 * zero-length vertices are kept (they simply add no distance).
 */
export function buildRoutePath(coords: readonly RouteCoordInput[]): RoutePath {
  const valid = coords.filter(
    (c): c is RouteCoordInput => Boolean(c) && Number.isFinite(c[0]) && Number.isFinite(c[1])
  );
  const n = valid.length;
  const lng = new Float64Array(n);
  const lat = new Float64Array(n);
  const ele = new Float64Array(n);
  const cum = new Float64Array(n);
  const known: boolean[] = new Array<boolean>(n);

  let total = 0;
  for (let i = 0; i < n; i++) {
    const c = valid[i] as RouteCoordInput;
    lng[i] = c[0];
    lat[i] = c[1];
    const e = c[2];
    known[i] = typeof e === 'number' && Number.isFinite(e);
    ele[i] = known[i] ? (e as number) : Number.NaN;
    if (i > 0) total += haversineMeters(lng[i - 1] as number, lat[i - 1] as number, c[0], c[1]);
    cum[i] = total;
  }

  const hasElevation = known.some(Boolean);
  if (!hasElevation) {
    ele.fill(0);
  } else {
    // Fill gaps: linear by distance between known neighbours, hold the nearest at the ends.
    let prevKnown = -1;
    for (let i = 0; i < n; i++) {
      if (!known[i]) continue;
      if (prevKnown === -1) {
        for (let j = 0; j < i; j++) ele[j] = ele[i] as number;
      } else if (i - prevKnown > 1) {
        const d0 = cum[prevKnown] as number;
        const span = (cum[i] as number) - d0;
        const e0 = ele[prevKnown] as number;
        const e1 = ele[i] as number;
        for (let j = prevKnown + 1; j < i; j++) {
          const t = span > 1e-9 ? ((cum[j] as number) - d0) / span : 0;
          ele[j] = e0 + (e1 - e0) * t;
        }
      }
      prevKnown = i;
    }
    for (let j = prevKnown + 1; j < n; j++) ele[j] = ele[prevKnown] as number;
  }

  return { lng, lat, ele, cum, totalMeters: total, hasElevation };
}

/** Largest index `i` with `arr[i] <= x` (0 when x is below the first value). */
export function lowerIndex(arr: Float64Array, x: number): number {
  let lo = 0;
  let hi = arr.length - 1;
  if (hi <= 0 || x >= (arr[hi] as number)) return Math.max(0, hi);
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if ((arr[mid] as number) <= x) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** Linearly interpolates `values` (sampled at strictly non-decreasing `xs`) at `x`, clamped. */
export function interpolateSeries(xs: Float64Array, values: Float64Array, x: number): number {
  const n = xs.length;
  if (n === 0) return 0;
  if (n === 1 || x <= (xs[0] as number)) return values[0] as number;
  if (x >= (xs[n - 1] as number)) return values[n - 1] as number;
  const i = lowerIndex(xs, x);
  const x0 = xs[i] as number;
  const x1 = xs[i + 1] as number;
  const v0 = values[i] as number;
  const v1 = values[i + 1] as number;
  const span = x1 - x0;
  return span > 1e-12 ? v0 + ((v1 - v0) * (x - x0)) / span : v1;
}

/** Elevation profile resampled on a regular distance grid and smoothed. */
export interface GradeProfile {
  /** Grid node distances: 0, r, 2r, …, total (last cell may be shorter). Length = cells + 1. */
  dist: Float64Array;
  /** Smoothed elevation at each node. Endpoints equal the raw endpoints. */
  ele: Float64Array;
  /** Grade of each cell as a fraction (rise / run) from the smoothed elevation. */
  grade: Float64Array;
  totalMeters: number;
  resolutionMeters: number;
  windowMeters: number;
}

export interface GradeProfileOptions {
  /** Grid spacing in meters. Default 5. */
  resolutionMeters?: number;
  /**
   * Smoothing window in meters (total span of the centred moving average). Default 50.
   * 0 disables smoothing.
   */
  windowMeters?: number;
}

/**
 * Centred moving average that shrinks symmetrically near the ends, so the first and last
 * values (and therefore the net elevation change) are preserved exactly.
 */
export function smoothSymmetric(values: Float64Array, halfWidth: number): Float64Array {
  const n = values.length;
  const out = new Float64Array(n);
  if (halfWidth <= 0 || n < 3) {
    out.set(values);
    return out;
  }
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = (prefix[i] as number) + (values[i] as number);
  for (let i = 0; i < n; i++) {
    const k = Math.min(halfWidth, i, n - 1 - i);
    out[i] = ((prefix[i + k + 1] as number) - (prefix[i - k] as number)) / (2 * k + 1);
  }
  return out;
}

/**
 * Resamples the path elevation onto a regular grid, smooths it over `windowMeters`
 * (centred moving average), and derives a per-cell grade.
 *
 * Unlike the ElevationDrawer (which differentiates its ~220 display samples over their
 * neighbours and clamps to ±25% for display), this uses a fixed-length metric window so the
 * result does not depend on route length or vertex density. No display clamp is applied here;
 * callers clamp as appropriate for their model.
 */
export function buildGradeProfile(path: RoutePath, options: GradeProfileOptions = {}): GradeProfile {
  const resolution = Math.max(0.5, options.resolutionMeters ?? 5);
  const window = Math.max(0, options.windowMeters ?? 50);
  const total = path.totalMeters;

  const cells = total > 0 ? Math.ceil(total / resolution - 1e-9) : 0;
  const dist = new Float64Array(cells + 1);
  for (let i = 0; i < cells; i++) dist[i] = i * resolution;
  dist[cells] = total;

  const raw = new Float64Array(cells + 1);
  for (let i = 0; i <= cells; i++) raw[i] = interpolateSeries(path.cum, path.ele, dist[i] as number);

  const halfWidth = Math.round(window / (2 * resolution));
  const ele = smoothSymmetric(raw, halfWidth);

  const grade = new Float64Array(cells);
  for (let i = 0; i < cells; i++) {
    const run = (dist[i + 1] as number) - (dist[i] as number);
    grade[i] = run > 1e-9 ? ((ele[i + 1] as number) - (ele[i] as number)) / run : 0;
  }

  return { dist, ele, grade, totalMeters: total, resolutionMeters: resolution, windowMeters: window };
}

export interface PathProjection {
  /** Along-route distance of the snapped position, in meters. */
  alongMeters: number;
  /** Distance from the query point to the snapped position, in meters. */
  offRouteMeters: number;
  lng: number;
  lat: number;
}

const DEG_TO_M = (Math.PI / 180) * 6371000;

/**
 * Snaps a point to the nearest position on the path. When the route overlaps itself
 * (out-and-back, lollipop), every position within `overlapToleranceMeters` of the nearest
 * one counts as a tie and the earliest along the route wins, so the first pass is returned.
 */
export function projectOntoPath(
  path: RoutePath,
  lng: number,
  lat: number,
  overlapToleranceMeters = 15
): PathProjection | null {
  const n = path.lng.length;
  if (n === 0 || !Number.isFinite(lng) || !Number.isFinite(lat)) return null;

  const candidates: PathProjection[] = [];
  let best = Number.POSITIVE_INFINITY;
  const cosLat = Math.cos((lat * Math.PI) / 180);

  const consider = (c: PathProjection) => {
    candidates.push(c);
    if (c.offRouteMeters < best) best = c.offRouteMeters;
  };

  if (n === 1) {
    const d = haversineMeters(lng, lat, path.lng[0] as number, path.lat[0] as number);
    return { alongMeters: 0, offRouteMeters: d, lng: path.lng[0] as number, lat: path.lat[0] as number };
  }

  for (let i = 0; i < n - 1; i++) {
    const aLng = path.lng[i] as number;
    const aLat = path.lat[i] as number;
    const bLng = path.lng[i + 1] as number;
    const bLat = path.lat[i + 1] as number;
    // Local equirectangular frame (meters) centred on the query point.
    const ax = (aLng - lng) * cosLat * DEG_TO_M;
    const ay = (aLat - lat) * DEG_TO_M;
    const bx = (bLng - lng) * cosLat * DEG_TO_M;
    const by = (bLat - lat) * DEG_TO_M;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 1e-12 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    const pLng = aLng + (bLng - aLng) * t;
    const pLat = aLat + (bLat - aLat) * t;
    const segLen = (path.cum[i + 1] as number) - (path.cum[i] as number);
    consider({
      alongMeters: (path.cum[i] as number) + segLen * t,
      offRouteMeters: haversineMeters(lng, lat, pLng, pLat),
      lng: pLng,
      lat: pLat,
    });
  }

  // Only local minima (in segment order) are "passes"; this keeps the snap exact on a single
  // pass while still letting an earlier overlapping pass win the tie.
  let chosen: PathProjection | null = null;
  const limit = best + Math.max(0, overlapToleranceMeters);
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i] as PathProjection;
    if (c.offRouteMeters > limit) continue;
    const prev = candidates[i - 1];
    const next = candidates[i + 1];
    const isLocalMin =
      (!prev || c.offRouteMeters <= prev.offRouteMeters) &&
      (!next || c.offRouteMeters <= next.offRouteMeters);
    if (!isLocalMin) continue;
    if (!chosen || c.alongMeters < chosen.alongMeters) chosen = c;
  }
  return chosen;
}
