import type { DistanceUnit, ElevationSample, FlatSpeeds, RouteSegment, Sport } from '../types/route';

const EARTH_RADIUS_M = 6371000;

export function haversineMeters(
  lng1: number,
  lat1: number,
  lng2: number,
  lat2: number
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Decodes Google/Valhalla encoded polylines.
 * Valhalla uses precision 6 (1e6); Mapbox/OSRM polyline5 uses precision 5 (1e5).
 */
export function decodePolyline(encoded: string, precision = 6): [number, number][] {
  const factor = 10 ** precision;
  let index = 0;
  let lat = 0;
  let lng = 0;
  const coordinates: [number, number][] = [];

  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte: number;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    const dLat = result & 1 ? ~(result >> 1) : result >> 1;
    lat += dLat;

    shift = 0;
    result = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    const dLng = result & 1 ? ~(result >> 1) : result >> 1;
    lng += dLng;

    coordinates.push([lng / factor, lat / factor]);
  }

  return coordinates;
}

/**
 * Encodes coordinates as polyline6 for Valhalla elevation queries.
 */
export function encodePolyline6(coords: [number, number][]): string {
  const factor = 1e6;
  let prevLat = 0;
  let prevLng = 0;
  let out = '';

  const encodeValue = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    while (n >= 0x20) {
      out += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>= 5;
    }
    out += String.fromCharCode(n + 63);
  };

  for (const [lng, lat] of coords) {
    const latInt = Math.round(lat * factor);
    const lngInt = Math.round(lng * factor);
    encodeValue(latInt - prevLat);
    encodeValue(lngInt - prevLng);
    prevLat = latInt;
    prevLng = lngInt;
  }
  return out;
}

/**
 * Encodes an array of elevations (in meters) using VLQ delta encoding at 0.1m resolution.
 * Keeps synced Liveblocks segment storage compact alongside polyline6 coordinates.
 */
export function encodeElevations(elevations: number[]): string {
  let prev = 0;
  let out = '';

  const encodeValue = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    while (n >= 0x20) {
      out += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>= 5;
    }
    out += String.fromCharCode(n + 63);
  };

  for (const ele of elevations) {
    const dm = Math.round((Number.isFinite(ele) ? ele : 0) * 10);
    encodeValue(dm - prev);
    prev = dm;
  }
  return out;
}

/**
 * Decodes VLQ delta-encoded elevations produced by encodeElevations (meters).
 */
export function decodeElevations(encoded: string): number[] {
  let index = 0;
  let dm = 0;
  const out: number[] = [];

  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte: number;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    const delta = result & 1 ? ~(result >> 1) : result >> 1;
    dm += delta;
    out.push(dm / 10);
  }

  return out;
}

/**
 * Computes initial compass bearing in degrees [0, 360) from [lng1, lat1] to [lng2, lat2].
 */
export function computeBearingDegrees(
  lng1: number,
  lat1: number,
  lng2: number,
  lat2: number
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLambda = toRad(lng2 - lng1);
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  const deg = (Math.atan2(y, x) * 180) / Math.PI;
  return (Math.round(deg) + 360) % 360;
}

export function computeElevationGainLoss(coords: [number, number, number][]): {
  ascent: number;
  descent: number;
} {
  const first = coords[0];
  if (coords.length < 2 || !first) return { ascent: 0, descent: 0 };

  // Light hysteresis filter (1.5m threshold) avoids noisy DEM jitter inflating climb
  let ascent = 0;
  let descent = 0;
  let anchorEle = first[2];

  for (let i = 1; i < coords.length; i++) {
    const pt = coords[i];
    if (!pt) continue;
    const ele = pt[2];
    const diff = ele - anchorEle;
    if (diff >= 1.5) {
      ascent += diff;
      anchorEle = ele;
    } else if (diff <= -1.5) {
      descent += Math.abs(diff);
      anchorEle = ele;
    }
  }

  return { ascent: Math.round(ascent), descent: Math.round(descent) };
}

export interface ElevationSampleWithGap extends ElevationSample {
  /** True when this sample belongs to a segment whose elevation is still fetching */
  pending?: boolean;
}

const segmentCumDistCache = new WeakMap<RouteSegment, Float64Array>();

function getSegmentCumDists(seg: RouteSegment): Float64Array {
  let cached = segmentCumDistCache.get(seg);
  if (cached) return cached;
  const pts = seg.coords;
  cached = new Float64Array(pts.length);
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];
    if (prev && cur) {
      total += haversineMeters(prev[0], prev[1], cur[0], cur[1]);
    }
    cached[i] = total;
  }
  segmentCumDistCache.set(seg, cached);
  return cached;
}

/**
 * Interpolates an exact `[lng, lat]` position at `targetDistMeters` along the full-resolution
 * route geometry using per-segment cached cumulative distances (`WeakMap`) and binary search.
 */
export function interpolatePointAtDistance(
  segments: RouteSegment[],
  targetDistMeters: number
): [number, number] | null {
  if (segments.length === 0) return null;

  let offset = 0;
  let lastCoord: [number, number] | null = null;

  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s];
    if (!seg) continue;
    const pts = seg.coords;
    if (pts.length === 0) continue;

    const cum = getSegmentCumDists(seg);
    const segLen = cum[pts.length - 1] ?? 0;

    if (targetDistMeters <= offset + segLen || s === segments.length - 1) {
      const localTarget = Math.max(0, Math.min(segLen, targetDistMeters - offset));
      // Binary search largest index lo with cum[lo] <= localTarget
      let lo = 0;
      let hi = pts.length - 1;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if ((cum[mid] ?? 0) <= localTarget) lo = mid;
        else hi = mid;
      }
      const d0 = cum[lo] ?? 0;
      const d1 = cum[hi] ?? d0;
      const span = d1 - d0;
      const t = span > 1e-6 ? Math.max(0, Math.min(1, (localTarget - d0) / span)) : 0;
      const p0 = pts[lo];
      const p1 = pts[hi];
      if (!p0 || !p1) continue;
      return [p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t];
    }

    offset += segLen;
    const segEnd = pts[pts.length - 1];
    if (segEnd) {
      lastCoord = [segEnd[0], segEnd[1]];
    }
  }

  return lastCoord;
}

export function buildElevationSamples(segments: RouteSegment[]): ElevationSampleWithGap[] {
  const raw: { dist: number; ele: number; lng: number; lat: number; pending: boolean }[] = [];
  let cumDist = 0;

  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s];
    if (!seg) continue;
    const pts = seg.coords;
    const isPending = Boolean(seg.elevationPending);
    for (let i = 0; i < pts.length; i++) {
      if (s > 0 && i === 0) continue; // skip duplicate junction point
      const pt = pts[i];
      if (!pt) continue;
      const [lng, lat, ele] = pt;
      const prev = raw[raw.length - 1];
      if (prev) {
        cumDist += haversineMeters(prev.lng, prev.lat, lng, lat);
      }
      raw.push({ dist: cumDist, ele, lng, lat, pending: isPending });
    }
  }

  if (raw.length === 0) return [];

  // Downsample to <= 220 points for crisp, fast SVG rendering (always preserving pending/resolved transitions)
  const maxPoints = 220;
  const step = Math.max(1, Math.floor(raw.length / maxPoints));
  const sampled: typeof raw = [];
  for (let i = 0; i < raw.length; i++) {
    const cur = raw[i];
    if (!cur) continue;
    const prevRaw = i > 0 ? raw[i - 1] : undefined;
    const isTransition = Boolean(prevRaw && cur.pending !== prevRaw.pending);
    if (i % step === 0 || isTransition || i === raw.length - 1) {
      if (sampled[sampled.length - 1] !== cur) {
        sampled.push(cur);
      }
    }
  }

  return sampled.map((pt, idx) => {
    const prev = sampled[Math.max(0, idx - 1)] ?? pt;
    const next = sampled[Math.min(sampled.length - 1, idx + 1)] ?? pt;
    const runDist = next.dist - prev.dist;
    const rise = next.ele - prev.ele;
    const grade =
      !pt.pending && !prev.pending && !next.pending && runDist > 4
        ? Math.max(-25, Math.min(25, (rise / runDist) * 100))
        : 0;
    return {
      distanceMeters: pt.dist,
      elevationMeters: pt.ele,
      gradePercent: grade,
      lng: pt.lng,
      lat: pt.lat,
      pending: pt.pending,
    };
  });
}

export function formatDistance(meters: number, unit: DistanceUnit): string {
  if (unit === 'mi') {
    const miles = meters / 1609.344;
    return miles < 10 ? `${miles.toFixed(2)} mi` : `${miles.toFixed(1)} mi`;
  }
  const km = meters / 1000;
  return km < 10 ? `${km.toFixed(2)} km` : `${km.toFixed(1)} km`;
}

export function formatElevation(meters: number, unit: DistanceUnit): string {
  if (unit === 'mi') {
    return `${Math.round(meters * 3.28084).toLocaleString()} ft`;
  }
  return `${Math.round(meters).toLocaleString()} m`;
}

export const DEFAULT_FLAT_SPEEDS: FlatSpeeds = { runSecondsPerKm: 300, rideKmh: 24 };

/**
 * Naismith-style moving time: flat time plus a climbing penalty. The penalty is 90 s per 100 m
 * (run) or 1 h per 600 m (ride) at the default speeds, and scales with the chosen speed so that
 * someone twice as fast on the flat also climbs twice as fast.
 */
export function estimateMovingTimeSeconds(
  distanceMeters: number,
  ascentMeters: number,
  sport: Sport,
  speeds: FlatSpeeds = DEFAULT_FLAT_SPEEDS
): number {
  if (distanceMeters <= 0) return 0;
  if (sport === 'bike') {
    const flatSec = (distanceMeters / 1000 / speeds.rideKmh) * 3600;
    const climbSec = (ascentMeters / 600) * 3600 * (DEFAULT_FLAT_SPEEDS.rideKmh / speeds.rideKmh);
    return Math.round(flatSec + climbSec);
  }
  const flatSec = (distanceMeters / 1000) * speeds.runSecondsPerKm;
  const climbSec =
    (ascentMeters / 100) * 90 * (speeds.runSecondsPerKm / DEFAULT_FLAT_SPEEDS.runSecondsPerKm);
  return Math.round(flatSec + climbSec);
}

export function formatDuration(seconds: number): string {
  if (seconds <= 0) return '0 min';
  const totalMin = Math.round(seconds / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m} min`;
  return `${h}h ${m.toString().padStart(2, '0')}m`;
}

/**
 * Finds which leg index is closest to a clicked/dragged [lng, lat] point on the route.
 * Used for Strava-style drag-on-line to insert an intermediate waypoint.
 */
export function findClosestSegmentIndex(
  lng: number,
  lat: number,
  segments: RouteSegment[]
): { segmentIndex: number; distanceMeters: number } | null {
  let bestIdx = -1;
  let bestDist = Infinity;

  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s];
    if (!seg) continue;
    const coords = seg.coords;
    for (let i = 0; i < coords.length; i++) {
      const pt = coords[i];
      if (!pt) continue;
      const d = haversineMeters(lng, lat, pt[0], pt[1]);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = s;
      }
    }
  }

  if (bestIdx === -1) return null;
  return { segmentIndex: bestIdx, distanceMeters: bestDist };
}

export const METERS_PER_MILE = 1609.344;

/** Length of one display unit (1 km or 1 mi) in metres. */
export function distanceUnitMeters(unit: DistanceUnit): number {
  return unit === 'mi' ? METERS_PER_MILE : 1000;
}

export interface DistanceMarker {
  lng: number;
  lat: number;
  /** Whole units from the start: 1 for the first kilometre (or mile), 2 for the second, ... */
  count: number;
}

/** Hard cap so a pathological route (e.g. thousands of km) cannot flood the map source. */
const MAX_DISTANCE_MARKERS = 5000;

/**
 * Positions of the 1, 2, 3 ... km (or mi) points along a route, interpolated along the routed
 * geometry with cumulative haversine distance across segments (the same measure as the elevation
 * drawer). A segment's first point repeating the previous segment's last point adds nothing. No
 * marker at 0; a marker exactly at the end is included.
 */
export function buildDistanceMarkers(
  segments: readonly { coords: readonly (readonly number[])[] }[],
  unit: DistanceUnit
): DistanceMarker[] {
  const step = distanceUnitMeters(unit);
  const out: DistanceMarker[] = [];
  let prevLng = 0;
  let prevLat = 0;
  let hasPrev = false;
  let travelled = 0;

  for (const seg of segments) {
    for (const pt of seg.coords) {
      const lng = pt[0];
      const lat = pt[1];
      if (lng === undefined || lat === undefined || !Number.isFinite(lng) || !Number.isFinite(lat)) {
        continue;
      }
      if (!hasPrev) {
        prevLng = lng;
        prevLat = lat;
        hasPrev = true;
        continue;
      }
      const d = haversineMeters(prevLng, prevLat, lng, lat);
      if (d > 0) {
        // Targets are count * step (not a running sum), so positions do not drift on long routes.
        // 1 µm of slack so a marker exactly at a vertex (or the route's end) is not lost to rounding.
        const reach = travelled + d + 1e-6;
        for (let nextAt = (out.length + 1) * step; nextAt <= reach; nextAt = (out.length + 1) * step) {
          if (out.length >= MAX_DISTANCE_MARKERS) break;
          const t = Math.min(1, (nextAt - travelled) / d);
          out.push({
            lng: prevLng + (lng - prevLng) * t,
            lat: prevLat + (lat - prevLat) * t,
            count: out.length + 1,
          });
        }
        travelled += d;
      }
      prevLng = lng;
      prevLat = lat;
    }
  }
  return out;
}
