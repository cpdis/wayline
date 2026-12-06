import type { DistanceUnit, ElevationSample, RouteSegment, Sport } from '../types/route';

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
  if (coords.length < 2) return { ascent: 0, descent: 0 };

  // Light hysteresis filter (1.5m threshold) avoids noisy DEM jitter inflating climb
  let ascent = 0;
  let descent = 0;
  let anchorEle = coords[0][2];

  for (let i = 1; i < coords.length; i++) {
    const ele = coords[i][2];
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

export function buildElevationSamples(segments: RouteSegment[]): ElevationSample[] {
  const raw: { dist: number; ele: number; lng: number; lat: number }[] = [];
  let cumDist = 0;

  for (let s = 0; s < segments.length; s++) {
    const pts = segments[s].coords;
    for (let i = 0; i < pts.length; i++) {
      if (s > 0 && i === 0) continue; // skip duplicate junction point
      const [lng, lat, ele] = pts[i];
      if (raw.length > 0) {
        const prev = raw[raw.length - 1];
        cumDist += haversineMeters(prev.lng, prev.lat, lng, lat);
      }
      raw.push({ dist: cumDist, ele, lng, lat });
    }
  }

  if (raw.length === 0) return [];

  // Downsample to <= 220 points for crisp, fast SVG rendering
  const maxPoints = 220;
  const step = Math.max(1, Math.floor(raw.length / maxPoints));
  const sampled: typeof raw = [];
  for (let i = 0; i < raw.length; i += step) {
    sampled.push(raw[i]);
  }
  if (sampled[sampled.length - 1] !== raw[raw.length - 1]) {
    sampled.push(raw[raw.length - 1]);
  }

  return sampled.map((pt, idx) => {
    const prev = sampled[Math.max(0, idx - 1)];
    const next = sampled[Math.min(sampled.length - 1, idx + 1)];
    const runDist = next.dist - prev.dist;
    const rise = next.ele - prev.ele;
    const grade = runDist > 4 ? Math.max(-25, Math.min(25, (rise / runDist) * 100)) : 0;
    return {
      distanceMeters: pt.dist,
      elevationMeters: pt.ele,
      gradePercent: grade,
      lng: pt.lng,
      lat: pt.lat,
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

export function estimateMovingTimeSeconds(
  distanceMeters: number,
  ascentMeters: number,
  sport: Sport
): number {
  if (distanceMeters <= 0) return 0;
  if (sport === 'bike') {
    // ~24 km/h flat + climbing penalty (Naismith-style for cycling)
    const flatSec = (distanceMeters / 1000 / 24) * 3600;
    const climbSec = (ascentMeters / 600) * 3600;
    return Math.round(flatSec + climbSec);
  }
  // Running: ~5:30/km flat + climbing penalty
  const flatSec = (distanceMeters / 1000) * 330;
  const climbSec = (ascentMeters / 100) * 90;
  return Math.round(flatSec + climbSec);
}

export function formatDuration(seconds: number): string {
  if (seconds <= 0) return '0m';
  const totalMin = Math.round(seconds / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m}m`;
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
    const coords = segments[s].coords;
    for (let i = 0; i < coords.length; i++) {
      const d = haversineMeters(lng, lat, coords[i][0], coords[i][1]);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = s;
      }
    }
  }

  if (bestIdx === -1) return null;
  return { segmentIndex: bestIdx, distanceMeters: bestDist };
}
