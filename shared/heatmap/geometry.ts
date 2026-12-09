import type { LngLat } from './polyline';

const EARTH_RADIUS_M = 6_371_008.8;
const RAD = Math.PI / 180;

export function distanceMeters(a: LngLat, b: LngLat): number {
  const dLat = (b[1] - a[1]) * RAD;
  const dLng = (b[0] - a[0]) * RAD;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function pathLengthMeters(coords: readonly LngLat[]): number {
  let total = 0;
  for (let i = 1; i < coords.length; i++) total += distanceMeters(coords[i - 1]!, coords[i]!);
  return total;
}

/** Local flat-earth metres around `lat0`; accurate to well under 1% over a single activity. */
function projector(lat0: number): (c: LngLat) => [number, number] {
  const kx = Math.cos(lat0 * RAD) * EARTH_RADIUS_M * RAD;
  const ky = EARTH_RADIUS_M * RAD;
  return (c) => [c[0] * kx, c[1] * ky];
}

/** Shortest distance from `p` to the segment `a`-`b`, in metres. */
export function pointToSegmentMeters(p: LngLat, a: LngLat, b: LngLat): number {
  const project = projector(p[1]);
  const [px, py] = project(p);
  const [ax, ay] = project(a);
  const [bx, by] = project(b);
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/**
 * Douglas-Peucker with a tolerance in metres. Iterative (an explicit stack), so a 200,000-point
 * track cannot overflow the call stack. Always keeps the first and last point.
 */
export function simplifyMeters(coords: readonly LngLat[], toleranceM: number): LngLat[] {
  const n = coords.length;
  if (n <= 2 || !(toleranceM > 0)) return coords.slice();
  const project = projector(coords[Math.floor(n / 2)]![1]);
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const [x, y] = project(coords[i]!);
    xs[i] = x;
    ys[i] = y;
  }
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const tol2 = toleranceM * toleranceM;
  const stack: number[] = [0, n - 1];
  while (stack.length > 0) {
    const last = stack.pop()!;
    const first = stack.pop()!;
    if (last - first < 2) continue;
    const ax = xs[first]!;
    const ay = ys[first]!;
    const dx = xs[last]! - ax;
    const dy = ys[last]! - ay;
    const len2 = dx * dx + dy * dy;
    let worst = -1;
    let worstD2 = tol2;
    for (let i = first + 1; i < last; i++) {
      const qx = xs[i]! - ax;
      const qy = ys[i]! - ay;
      const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, (qx * dx + qy * dy) / len2));
      const ex = qx - t * dx;
      const ey = qy - t * dy;
      const d2 = ex * ex + ey * ey;
      if (d2 > worstD2) {
        worstD2 = d2;
        worst = i;
      }
    }
    if (worst >= 0) {
      keep[worst] = 1;
      stack.push(first, worst, worst, last);
    }
  }
  const out: LngLat[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(coords[i]!);
  return out;
}

/** [minLng, minLat, maxLng, maxLat] */
export function bboxOf(parts: readonly (readonly LngLat[])[]): [number, number, number, number] | null {
  let minLng = Infinity;
  let minLat = Infinity;
  let maxLng = -Infinity;
  let maxLat = -Infinity;
  for (const part of parts) {
    for (const c of part) {
      if (c[0] < minLng) minLng = c[0];
      if (c[0] > maxLng) maxLng = c[0];
      if (c[1] < minLat) minLat = c[1];
      if (c[1] > maxLat) maxLat = c[1];
    }
  }
  return Number.isFinite(minLng) ? [minLng, minLat, maxLng, maxLat] : null;
}
