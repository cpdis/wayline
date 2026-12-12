import type { RouteSegment } from '../types/route';

/** Points kept in a saved route's thumbnail line. */
export const ROUTE_SHAPE_MAX_POINTS = 48;
/** Matches the database check (saved_routes_shape_len). */
export const ROUTE_SHAPE_MAX_LENGTH = 2000;
const PRECISION = 1e4;

type LngLat = [number, number];

function encodeValue(v: number): string {
  let n = v < 0 ? ~(v << 1) : v << 1;
  let out = '';
  while (n >= 0x20) {
    out += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
    n >>= 5;
  }
  return out + String.fromCharCode(n + 63);
}

/** Google encoded-polyline of [lng, lat] points (lat first, as the format expects). */
export function encodeShape(points: LngLat[]): string {
  let lastLat = 0;
  let lastLng = 0;
  let out = '';
  for (const [lng, lat] of points) {
    const la = Math.round(lat * PRECISION);
    const ln = Math.round(lng * PRECISION);
    out += encodeValue(la - lastLat) + encodeValue(ln - lastLng);
    lastLat = la;
    lastLng = ln;
  }
  return out;
}

/** Inverse of {@link encodeShape}; returns [] for anything malformed. */
export function decodeShape(text: string | null | undefined): LngLat[] {
  if (!text) return [];
  const pts: LngLat[] = [];
  let i = 0;
  let lat = 0;
  let lng = 0;
  const next = (): number | null => {
    let result = 0;
    let shift = 0;
    let b: number;
    do {
      if (i >= text.length) return null;
      b = text.charCodeAt(i++) - 63;
      if (b < 0 || b > 63) return null;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && shift < 35);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < text.length) {
    const dLat = next();
    const dLng = next();
    if (dLat === null || dLng === null) return [];
    lat += dLat;
    lng += dLng;
    pts.push([lng / PRECISION, lat / PRECISION]);
  }
  return pts;
}

/** Evenly samples the route's line down to a thumbnail; null when there is no line yet. */
export function routeShapeFromSegments(
  segments: readonly RouteSegment[],
  maxPoints = ROUTE_SHAPE_MAX_POINTS
): string | null {
  const all: LngLat[] = [];
  for (const s of segments) {
    for (const c of s.coords) {
      const lng = c[0];
      const lat = c[1];
      if (Number.isFinite(lng) && Number.isFinite(lat)) all.push([lng, lat]);
    }
  }
  if (all.length < 2) return null;
  const picked: LngLat[] = [];
  const n = Math.min(maxPoints, all.length);
  for (let k = 0; k < n; k++) picked.push(all[Math.round((k * (all.length - 1)) / (n - 1))]!);
  const text = encodeShape(picked);
  return text.length <= ROUTE_SHAPE_MAX_LENGTH ? text : null;
}

/** SVG path for a shape fitted into a size×size box with padding, keeping its proportions. */
export function shapeToSvgPath(text: string | null | undefined, size: number, pad = 4): string | null {
  const pts = decodeShape(text);
  if (pts.length < 2) return null;
  const midLat = pts.reduce((a, p) => a + p[1], 0) / pts.length;
  const kx = Math.cos((midLat * Math.PI) / 180);
  const xs = pts.map((p) => p[0] * kx);
  const ys = pts.map((p) => -p[1]);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const w = Math.max(...xs) - minX;
  const h = Math.max(...ys) - minY;
  const span = Math.max(w, h) || 1;
  const scale = (size - pad * 2) / span;
  const ox = pad + (size - pad * 2 - w * scale) / 2;
  const oy = pad + (size - pad * 2 - h * scale) / 2;
  return xs
    .map((x, k) => `${k ? 'L' : 'M'}${(ox + (x - minX) * scale).toFixed(1)} ${(oy + (ys[k]! - minY) * scale).toFixed(1)}`)
    .join('');
}
