import { computeElevationGainLoss, haversineMeters } from '../geo';
import type { TrackPoint } from './types';

/**
 * Geometry helpers for turning an imported track into something Wayline can edit:
 * - `toRemixWaypoints`: ~15-30 keypoints to re-route through the normal engine.
 * - `toExactTrace`: a small set of anchors plus the exact geometry between them, ready
 *   to become `manual` RouteSegments (see ./appSegments.ts).
 * Everything here is pure and synchronous.
 */

const EARTH_RADIUS_M = 6371000;
const DEG = Math.PI / 180;

interface Prepared {
  pts: TrackPoint[];
  x: Float64Array;
  y: Float64Array;
  /** Cumulative along-track distance (haversine, metres), same metric as the app. */
  cum: Float64Array;
}

/** Drops non-finite points and consecutive duplicates, projects to local metres. */
function prepare(points: readonly TrackPoint[]): Prepared {
  const pts: TrackPoint[] = [];
  for (const p of points) {
    if (!p || !Number.isFinite(p.lng) || !Number.isFinite(p.lat)) continue;
    const prev = pts[pts.length - 1];
    if (prev && prev.lng === p.lng && prev.lat === p.lat) continue;
    pts.push(p);
  }
  const n = pts.length;
  let latSum = 0;
  for (const p of pts) latSum += p.lat;
  const cosLat0 = Math.cos((n > 0 ? latSum / n : 0) * DEG);
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  const cum = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p = pts[i] as TrackPoint;
    x[i] = p.lng * DEG * EARTH_RADIUS_M * cosLat0;
    y[i] = p.lat * DEG * EARTH_RADIUS_M;
    if (i > 0) {
      const q = pts[i - 1] as TrackPoint;
      cum[i] = (cum[i - 1] as number) + haversineMeters(q.lng, q.lat, p.lng, p.lat);
    }
  }
  return { pts, x, y, cum };
}

/** Distance from point i to the segment a-b in projected metres. */
function segDist(P: Prepared, i: number, a: number, b: number): number {
  const ax = P.x[a] as number;
  const ay = P.y[a] as number;
  const dx = (P.x[b] as number) - ax;
  const dy = (P.y[b] as number) - ay;
  const px = (P.x[i] as number) - ax;
  const py = (P.y[i] as number) - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? (px * dx + py * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const ex = px - t * dx;
  const ey = py - t * dy;
  return Math.sqrt(ex * ex + ey * ey);
}

/**
 * Heading change (radians, 0..π) at each point, measured between the chord from the
 * point `windowMeters` behind to here and the chord from here to `windowMeters` ahead.
 * Using along-track windows makes it robust to GPS jitter and uneven sampling.
 */
function turnAngles(P: Prepared, windowMeters: number): Float64Array {
  const n = P.pts.length;
  const out = new Float64Array(n);
  let back = 0;
  let fwd = 0;
  for (let i = 0; i < n; i++) {
    const ci = P.cum[i] as number;
    while (back < i && (P.cum[back + 1] as number) <= ci - windowMeters) back++;
    if (fwd < i) fwd = i;
    while (fwd < n - 1 && (P.cum[fwd] as number) < ci + windowMeters) fwd++;
    if (back === i || fwd === i) continue;
    const v1x = (P.x[i] as number) - (P.x[back] as number);
    const v1y = (P.y[i] as number) - (P.y[back] as number);
    const v2x = (P.x[fwd] as number) - (P.x[i] as number);
    const v2y = (P.y[fwd] as number) - (P.y[i] as number);
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 < 1e-6 || l2 < 1e-6) continue;
    const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
    out[i] = Math.acos(cos);
  }
  return out;
}

/**
 * Iterative Douglas-Peucker over a subset of point indices (`cand`, sorted); returns the
 * kept indices. Callers bound `cand.length` so the quadratic worst case stays cheap.
 */
function douglasPeucker(P: Prepared, cand: readonly number[], tolerance: number): number[] {
  const m = cand.length;
  if (m <= 2) return cand.slice();
  const keep = new Uint8Array(m);
  keep[0] = 1;
  keep[m - 1] = 1;
  const stack: [number, number][] = [[0, m - 1]];
  while (stack.length > 0) {
    const [s, e] = stack.pop() as [number, number];
    let best = -1;
    let bestD = tolerance;
    const a = cand[s] as number;
    const b = cand[e] as number;
    for (let k = s + 1; k < e; k++) {
      const d = segDist(P, cand[k] as number, a, b);
      if (d > bestD) {
        bestD = d;
        best = k;
      }
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push([s, best], [best, e]);
    }
  }
  const out: number[] = [];
  for (let k = 0; k < m; k++) if (keep[k]) out.push(cand[k] as number);
  return out;
}

function indexAtDistance(P: Prepared, a: number, b: number, target: number): number {
  let lo = a;
  let hi = b;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if ((P.cum[mid] as number) <= target) lo = mid;
    else hi = mid;
  }
  const dl = Math.abs(target - (P.cum[lo] as number));
  const dh = Math.abs((P.cum[hi] as number) - target);
  return dh < dl ? hi : lo;
}

// ---------------------------------------------------------------------------
// Remix
// ---------------------------------------------------------------------------

export interface RemixOptions {
  /** Fewest keypoints for a long track. Short tracks get fewer (about one per 100 m). Default 15. */
  minCount?: number;
  /** Hard maximum number of keypoints. Default 30. */
  maxCount?: number;
  /**
   * Maximum along-track gap between consecutive keypoints, so long straight stretches
   * still get anchors (stops the router taking a shortcut). Raised automatically when
   * `maxCount` keypoints cannot satisfy it. Default 2000 m.
   */
  maxGapMeters?: number;
  /** Extra keypoints beyond `minCount` are only added while some deviation exceeds this. Default 15 m. */
  toleranceMeters?: number;
  /** How strongly sharp turns are favoured over gentle bends. 0 = plain Douglas-Peucker. Default 1.5. */
  curvatureWeight?: number;
  /** Douglas-Peucker tolerance for the ghost overlay polyline. Default 4 m. */
  ghostToleranceMeters?: number;
  /** Upper bound on ghost overlay vertices (tolerance doubles until it fits). Default 4000. */
  ghostMaxPoints?: number;
}

export interface RemixResult {
  /** Keypoints to route through the normal engine, start and end included. */
  waypoints: { lng: number; lat: number }[];
  /** Simplified original geometry as GeoJSON-order [lng, lat] for a ghost overlay. */
  ghost: [number, number][];
  /** Along-track length of the original track in metres. */
  totalDistanceMeters: number;
}

export function toRemixWaypoints(
  points: readonly TrackPoint[],
  opts: RemixOptions = {}
): RemixResult {
  const P = prepare(points);
  const n = P.pts.length;
  if (n === 0) return { waypoints: [], ghost: [], totalDistanceMeters: 0 };
  const total = P.cum[n - 1] as number;
  const ghost = buildGhost(P, opts.ghostToleranceMeters ?? 4, opts.ghostMaxPoints ?? 4000);
  if (n === 1) {
    const p = P.pts[0] as TrackPoint;
    return { waypoints: [{ lng: p.lng, lat: p.lat }], ghost, totalDistanceMeters: 0 };
  }

  const maxK = Math.max(2, Math.min(n, Math.floor(opts.maxCount ?? 30)));
  const minK = Math.max(
    2,
    Math.min(maxK, Math.floor(opts.minCount ?? 15), Math.floor(total / 100) + 2)
  );
  const tolerance = opts.toleranceMeters ?? 15;
  const curvatureWeight = opts.curvatureWeight ?? 1.5;
  const maxGap = Math.max(opts.maxGapMeters ?? 2000, (2.2 * total) / (maxK - 1));
  const turn = turnAngles(P, 40);

  interface Span {
    a: number;
    b: number;
    /** Index to split at, or -1 when the span has no interior point. */
    split: number;
    score: number;
  }

  const evaluate = (a: number, b: number): Span => {
    if (b - a < 2) return { a, b, split: -1, score: -1 };
    let best = -1;
    let bestW = -1;
    let bestDev = 0;
    for (let i = a + 1; i < b; i++) {
      const dev = segDist(P, i, a, b);
      const w = dev * (1 + (curvatureWeight * (turn[i] as number)) / Math.PI);
      if (w > bestW) {
        bestW = w;
        best = i;
        bestDev = dev;
      }
    }
    const len = (P.cum[b] as number) - (P.cum[a] as number);
    const midIdx = () => {
      const m = indexAtDistance(P, a, b, (P.cum[a] as number) + len / 2);
      return Math.min(b - 1, Math.max(a + 1, m));
    };
    if (len > maxGap) {
      // Gap-driven split: prefer a real feature, otherwise the along-track midpoint
      return { a, b, split: bestDev > tolerance ? best : midIdx(), score: 1e12 + len };
    }
    return { a, b, split: bestDev > tolerance ? best : midIdx(), score: bestW };
  };

  const spans: Span[] = [evaluate(0, n - 1)];
  let count = 2;
  while (count < maxK) {
    let top = -1;
    let topScore = -Infinity;
    for (let s = 0; s < spans.length; s++) {
      const sc = (spans[s] as Span).score;
      if (sc > topScore) {
        topScore = sc;
        top = s;
      }
    }
    if (top < 0) break;
    const span = spans[top] as Span;
    if (span.split < 0) break;
    if (count >= minK && topScore <= tolerance) break;
    spans.splice(top, 1, evaluate(span.a, span.split), evaluate(span.split, span.b));
    count++;
  }

  const idx = new Set<number>([0, n - 1]);
  for (const s of spans) {
    idx.add(s.a);
    idx.add(s.b);
  }
  const sorted = [...idx].sort((p, q) => p - q);
  const waypoints = sorted.map((i) => {
    const p = P.pts[i] as TrackPoint;
    return { lng: p.lng, lat: p.lat };
  });
  return { waypoints, ghost, totalDistanceMeters: total };
}

const GHOST_DP_INPUT_CAP = 12000;

function buildGhost(P: Prepared, tolerance: number, maxPoints: number): [number, number][] {
  const n = P.pts.length;
  if (n === 0) return [];
  let tol = Math.max(0.1, tolerance);
  // Radial pre-pass (O(n)) drops points within `tol` of the last kept one, then a uniform
  // stride bounds the Douglas-Peucker input so a pathological file cannot stall the tab.
  let cand: number[] = [0];
  for (let i = 1; i < n - 1; i++) {
    const last = cand[cand.length - 1] as number;
    if (Math.hypot((P.x[i] as number) - (P.x[last] as number), (P.y[i] as number) - (P.y[last] as number)) >= tol) {
      cand.push(i);
    }
  }
  if (n > 1) cand.push(n - 1);
  if (cand.length > GHOST_DP_INPUT_CAP) {
    const step = (cand.length - 1) / (GHOST_DP_INPUT_CAP - 1);
    const thinned: number[] = [];
    for (let k = 0; k < GHOST_DP_INPUT_CAP; k++) thinned.push(cand[Math.round(k * step)] as number);
    cand = thinned;
  }
  let idx = douglasPeucker(P, cand, tol);
  for (let k = 0; k < 20 && idx.length > maxPoints; k++) {
    tol *= 2;
    idx = douglasPeucker(P, idx, tol);
  }
  return idx.map((i) => {
    const p = P.pts[i] as TrackPoint;
    return [p.lng, p.lat];
  });
}

// ---------------------------------------------------------------------------
// Exact trace
// ---------------------------------------------------------------------------

export interface ExactTraceOptions {
  /** Target along-track spacing between anchors. Default 1500 m. */
  spacingMeters?: number;
  /** Heading change (degrees) that counts as a sharp corner worth an anchor. Default 60. */
  cornerAngleDegrees?: number;
  /** No corner anchor closer than this to the previous anchor. Default 200 m. */
  minSpacingMeters?: number;
  /** Hard cap on anchors (legs = anchors - 1). Default 60. */
  maxAnchors?: number;
}

export interface ExactTraceLeg {
  /** Exact geometry from anchor k to anchor k+1 inclusive, as [lng, lat, elevation]. */
  coords: [number, number, number][];
  distanceMeters: number;
  ascentMeters: number;
  descentMeters: number;
}

export interface ExactTrace {
  /** Anchor waypoints; anchors[k] equals legs[k].coords[0] and legs[k-1].coords[last]. */
  anchors: { lng: number; lat: number }[];
  legs: ExactTraceLeg[];
  /** False when the file carried no elevation at all (coords then hold 0 elevations). */
  hasElevation: boolean;
  totalDistanceMeters: number;
  totalAscentMeters: number;
  totalDescentMeters: number;
}

/** Same rounding the app uses in routing.ts segment keys (`toFixed(5)`). */
function coordKey(p: TrackPoint): string {
  return `${p.lng.toFixed(5)},${p.lat.toFixed(5)}`;
}

function selectAnchors(
  P: Prepared,
  turn: Float64Array,
  spacing: number,
  minSpacing: number,
  cornerRad: number
): number[] {
  const n = P.pts.length;
  const out = [0];
  let lastIsCorner = false;
  let lastD = 0;
  for (let i = 1; i < n - 1; i++) {
    const d = (P.cum[i] as number) - lastD;
    const t = turn[i] as number;
    const isCorner =
      t >= cornerRad && t >= (turn[i - 1] as number) && t > (turn[i + 1] as number);
    if ((isCorner && d >= minSpacing) || d >= spacing) {
      out.push(i);
      lastD = P.cum[i] as number;
      lastIsCorner = isCorner && d < spacing;
    }
  }
  // Avoid a stub final leg: drop the last intermediate anchor when the remainder is short
  // (under half the spacing for a distance anchor, under half the minimum for a corner).
  const total = P.cum[n - 1] as number;
  const lastInner = out[out.length - 1] as number;
  const remainder = total - (P.cum[lastInner] as number);
  if (out.length > 1 && remainder < (lastIsCorner ? minSpacing : spacing) / 2) out.pop();
  out.push(n - 1);
  return out;
}

export function toExactTrace(
  points: readonly TrackPoint[],
  opts: ExactTraceOptions = {}
): ExactTrace {
  const P = prepare(points);
  const n = P.pts.length;
  const empty: ExactTrace = {
    anchors: [],
    legs: [],
    hasElevation: false,
    totalDistanceMeters: 0,
    totalAscentMeters: 0,
    totalDescentMeters: 0,
  };
  if (n < 2) {
    if (n === 1) {
      const p = P.pts[0] as TrackPoint;
      empty.anchors = [{ lng: p.lng, lat: p.lat }];
    }
    return empty;
  }

  const maxAnchors = Math.max(2, Math.floor(opts.maxAnchors ?? 60));
  let spacing = Math.max(50, opts.spacingMeters ?? 1500);
  let minSpacing = Math.max(10, opts.minSpacingMeters ?? 200);
  let cornerDeg = opts.cornerAngleDegrees ?? 60;
  const turn = turnAngles(P, 25);

  let anchors = selectAnchors(P, turn, spacing, minSpacing, cornerDeg * DEG);
  for (let iter = 0; anchors.length > maxAnchors && iter < 60; iter++) {
    spacing *= 1.2;
    minSpacing *= 1.2;
    cornerDeg = Math.min(181, cornerDeg + 10);
    anchors = selectAnchors(P, turn, spacing, minSpacing, cornerDeg * DEG);
  }
  if (anchors.length > maxAnchors) {
    // Fallback: uniform by distance (cannot normally be reached)
    const total = P.cum[n - 1] as number;
    const set = new Set<number>([0, n - 1]);
    for (let k = 1; k < maxAnchors - 1; k++) {
      set.add(indexAtDistance(P, 0, n - 1, (total * k) / (maxAnchors - 1)));
    }
    anchors = [...set].sort((a, b) => a - b);
  }

  // A loop shorter than the spacing would otherwise be one leg whose endpoints coincide.
  if (anchors.length === 2 && n >= 3) {
    const a = P.pts[0] as TrackPoint;
    const b = P.pts[n - 1] as TrackPoint;
    if (coordKey(a) === coordKey(b)) {
      anchors = [0, indexAtDistance(P, 1, n - 2, (P.cum[n - 1] as number) / 2), n - 1];
    }
  }

  anchors = dedupeLegKeys(P, anchors);

  // Elevation: fill gaps by distance interpolation between known samples.
  const { ele, hasElevation } = fillElevations(P);

  const legs: ExactTraceLeg[] = [];
  let totalAscent = 0;
  let totalDescent = 0;
  for (let k = 0; k < anchors.length - 1; k++) {
    const a = anchors[k] as number;
    const b = anchors[k + 1] as number;
    const coords: [number, number, number][] = [];
    for (let i = a; i <= b; i++) {
      const p = P.pts[i] as TrackPoint;
      coords.push([p.lng, p.lat, Math.round((ele[i] as number) * 10) / 10]);
    }
    const { ascent, descent } = computeElevationGainLoss(coords);
    totalAscent += ascent;
    totalDescent += descent;
    legs.push({
      coords,
      distanceMeters: (P.cum[b] as number) - (P.cum[a] as number),
      ascentMeters: ascent,
      descentMeters: descent,
    });
  }
  return {
    anchors: anchors.map((i) => {
      const p = P.pts[i] as TrackPoint;
      return { lng: p.lng, lat: p.lat };
    }),
    legs,
    hasElevation,
    totalDistanceMeters: P.cum[n - 1] as number,
    totalAscentMeters: totalAscent,
    totalDescentMeters: totalDescent,
  };
}

/**
 * Manual legs are cached by the rounded coordinates of their two endpoints, so two legs
 * with the same rounded (from, to) pair would share one cache entry (for example a
 * multi-lap course whose anchors land on the same spots each lap), and a leg whose
 * endpoints round to the same coordinate is degenerate. Nudge the later anchor forward
 * along the track until each pair is unique.
 */
function dedupeLegKeys(P: Prepared, anchors: number[]): number[] {
  const out = anchors.slice();
  const seen = new Set<string>();
  for (let k = 0; k < out.length - 1; k++) {
    const from = out[k] as number;
    let to = out[k + 1] as number;
    const limit = k + 2 < out.length ? (out[k + 2] as number) - 1 : to;
    const isLast = k + 1 === out.length - 1;
    const keyOf = (t: number) =>
      `${coordKey(P.pts[from] as TrackPoint)}->${coordKey(P.pts[t] as TrackPoint)}`;
    const bad = (t: number) =>
      seen.has(keyOf(t)) ||
      coordKey(P.pts[from] as TrackPoint) === coordKey(P.pts[t] as TrackPoint);
    if (!isLast) {
      let tries = 0;
      while (bad(to) && to < limit && tries < 50) {
        to++;
        tries++;
      }
      out[k + 1] = to;
    }
    seen.add(keyOf(to));
  }
  return out;
}

function fillElevations(P: Prepared): { ele: Float64Array; hasElevation: boolean } {
  const n = P.pts.length;
  const ele = new Float64Array(n);
  let prevKnown = -1;
  for (let i = 0; i < n; i++) {
    const e = (P.pts[i] as TrackPoint).ele;
    if (e === undefined || !Number.isFinite(e)) continue;
    ele[i] = e;
    if (prevKnown < 0) {
      for (let j = 0; j < i; j++) ele[j] = e;
    } else if (i - prevKnown > 1) {
      const e0 = ele[prevKnown] as number;
      const d0 = P.cum[prevKnown] as number;
      const span = (P.cum[i] as number) - d0;
      for (let j = prevKnown + 1; j < i; j++) {
        const t = span > 0 ? ((P.cum[j] as number) - d0) / span : 0;
        ele[j] = e0 + (e - e0) * t;
      }
    }
    prevKnown = i;
  }
  if (prevKnown < 0) return { ele, hasElevation: false };
  for (let j = prevKnown + 1; j < n; j++) ele[j] = ele[prevKnown] as number;
  return { ele, hasElevation: true };
}
