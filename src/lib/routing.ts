import { buildSignatureIndex, findBySignature } from '../../shared/segmentCachePolicy';
import type {
  ApiKeysConfig,
  RouteManeuver,
  RouteSegment,
  RoutingMode,
  RoutingPreferences,
  Sport,
  SyncedRouteSegment,
  Waypoint,
} from '../types/route';
import {
  computeBearingDegrees,
  computeElevationGainLoss,
  decodeElevations,
  decodePolyline,
  encodeElevations,
  encodePolyline6,
  estimateMovingTimeSeconds,
  haversineMeters,
} from './geo';

export type RoutingErrorKind = 'unroutable' | 'transient';

export class RoutingError extends Error {
  readonly kind: RoutingErrorKind;
  readonly status?: number;

  constructor(kind: RoutingErrorKind, message: string, status?: number) {
    super(message);
    this.name = 'RoutingError';
    this.kind = kind;
    this.status = status;
  }
}

export function isAbortError(err: unknown): boolean {
  if (!err) return false;
  if (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError') {
    return true;
  }
  return err instanceof Error && err.name === 'AbortError';
}

export function isTransientRoutingError(err: unknown): boolean {
  return err instanceof RoutingError && err.kind === 'transient';
}

export function isUnroutableError(err: unknown): boolean {
  return err instanceof RoutingError && err.kind === 'unroutable';
}

const MAX_LOCAL_CACHE_ENTRIES = 400;
const contextCache = new Map<string, RouteSegment>();
const endpointCache = new Map<string, RouteSegment>();

const MAX_VALHALLA_LEGS_PER_RUN = 18;
const MAX_MAPBOX_LEGS_PER_RUN = 20;
const MAX_SNAP_DRIFT_METERS = 75;
const ELEVATION_INTERVAL_METERS = 30;

function lruGet(cache: Map<string, RouteSegment>, key: string): RouteSegment | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  // Refresh recency
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function lruSet(cache: Map<string, RouteSegment>, key: string, seg: RouteSegment): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_LOCAL_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, seg);
}

/**
 * Clears local in-memory segment caches (used in unit tests).
 */
export function clearLocalSegmentCaches(): void {
  contextCache.clear();
  endpointCache.clear();
  serverProxyUnavailable = false;
}

export function serializeSegment(seg: RouteSegment): SyncedRouteSegment {
  const path2d: [number, number][] = seg.coords.map(([lng, lat]) => [lng, lat]);
  const elevations = seg.coords.map(([, , ele]) => ele);
  return {
    key: seg.key,
    fromId: seg.fromId,
    toId: seg.toId,
    mode: seg.mode,
    sport: seg.sport,
    encodedPath: encodePolyline6(path2d),
    encodedElevations: encodeElevations(elevations),
    distanceMeters: seg.distanceMeters,
    ascentMeters: seg.ascentMeters,
    descentMeters: seg.descentMeters,
    durationSeconds: seg.durationSeconds,
    provider: seg.provider,
    maneuvers: seg.maneuvers,
  };
}

export function deserializeSegment(raw: SyncedRouteSegment): RouteSegment {
  const path2d = decodePolyline(raw.encodedPath, 6);
  const elevations = raw.encodedElevations ? decodeElevations(raw.encodedElevations) : [];
  const coords: [number, number, number][] = path2d.map(([lng, lat], idx) => [
    lng,
    lat,
    elevations[idx] ?? 0,
  ]);
  return {
    key: raw.key,
    fromId: raw.fromId,
    toId: raw.toId,
    mode: raw.mode,
    sport: raw.sport,
    coords,
    distanceMeters: raw.distanceMeters,
    ascentMeters: raw.ascentMeters,
    descentMeters: raw.descentMeters,
    durationSeconds: raw.durationSeconds,
    provider: raw.provider,
    maneuvers: raw.maneuvers ?? [],
  };
}

/** Smallest angle between two bearings, 0-180. */
function bearingGap(a: number, b: number): number {
  const d = Math.abs((((a - b) % 360) + 360) % 360);
  return d > 180 ? 360 - d : d;
}

/** A sharper turn than this at a point is read as "turn around here" (an out-and-back's far end). */
const TURNAROUND_DEGREES = 150;

/**
 * True when the route doubles back at `at`: the next point lies (almost) the way it came in.
 * Runners turn on the spot, so routing must allow a U-turn there instead of looping round a block.
 */
export function isTurnaround(prev: Waypoint | undefined, at: Waypoint, next: Waypoint | undefined): boolean {
  if (!prev || !next) return false;
  if (haversineMeters(prev.lng, prev.lat, at.lng, at.lat) < 1) return false;
  if (haversineMeters(at.lng, at.lat, next.lng, next.lat) < 1) return false;
  const inBearing = computeBearingDegrees(prev.lng, prev.lat, at.lng, at.lat);
  const outBearing = computeBearingDegrees(at.lng, at.lat, next.lng, next.lat);
  return bearingGap(inBearing, outBearing) >= TURNAROUND_DEGREES;
}

function fmtCoord(wp: Waypoint): string {
  return `${wp.lng.toFixed(5)},${wp.lat.toFixed(5)}`;
}

function formatPrefsSuffix(prefs?: RoutingPreferences): string {
  if (!prefs) return '';
  let suffix = '';
  if (prefs.preferLaneways) suffix += '|lane';
  if (prefs.preferRoads) suffix += '|road';
  if (prefs.preferHills) suffix += '|hills';
  return suffix;
}

/**
 * Provider-agnostic canonical context key for a leg so all peers in a room share
 * the exact same cached segment regardless of individual API keys.
 * Bumped to v5 so any legacy rooms holding aborted/failed straight lines re-route cleanly.
 */
export function buildLegKey(
  waypoints: Waypoint[],
  legIndex: number,
  sport: Sport,
  prefs?: RoutingPreferences
): string {
  const from = waypoints[legIndex];
  const to = waypoints[legIndex + 1];
  if (!from || !to) return `v5|invalid|${legIndex}|${sport}`;
  const mode = to.modeFromPrev;

  if (mode === 'manual') {
    return `v5|${fmtCoord(from)}->${fmtCoord(to)}|manual|${sport}`;
  }

  // Only include prev/next neighbor coords when they belong to the same continuous non-manual run
  const prevWp = legIndex > 0 ? waypoints[legIndex - 1] : undefined;
  const prev = prevWp && from.modeFromPrev === mode ? fmtCoord(prevWp) : '_';
  const nextWp = waypoints[legIndex + 2];
  const next = nextWp && nextWp.modeFromPrev === mode ? fmtCoord(nextWp) : '_';

  // Legs touching a turnaround get their own key: they used to be routed without a U-turn, and
  // the shared cache never replaces an entry, so the old looping geometry would stick.
  const uturn =
    isTurnaround(prevWp, from, to) || isTurnaround(from, to, nextWp) ? '|ut' : '';

  return `v5|${prev}|${fmtCoord(from)}->${fmtCoord(to)}|${next}|${mode}|${sport}${formatPrefsSuffix(prefs)}${uturn}`;
}

/**
 * Endpoint-only key (independent of adjacent break_through neighbors) used for stale-while-revalidate
 * display so appending a waypoint never flickers already-snapped legs back to dashed placeholders.
 */
export function buildSegmentKey(
  from: Waypoint,
  to: Waypoint,
  mode: RoutingMode,
  sport: Sport,
  prefs?: RoutingPreferences
): string {
  return `v5|_|${fmtCoord(from)}->${fmtCoord(to)}|_|${mode}|${sport}${mode === 'manual' ? '' : formatPrefsSuffix(prefs)}`;
}

function encodeSegmentPath2d(seg: RouteSegment): string {
  return encodePolyline6(seg.coords.map(([lng, lat]) => [lng, lat]));
}

/**
 * Commits a completed segment to both local LRU caches.
 * If an existing endpoint-cached segment already has the identical 2D geometry, mode, and sport,
 * returns that existing reference (while also indexing it under contextKey) so downstream MapLibre
 * sources and React memo trees see zero identity churn on unchanged legs.
 */
export function commitLocalSegment(
  segment: RouteSegment,
  endpointKey: string,
  contextKey?: string
): { displaySegment: RouteSegment; syncSegment: RouteSegment } {
  if (segment.elevationPending) {
    return { displaySegment: segment, syncSegment: segment };
  }

  const existingEndpoint = lruGet(endpointCache, endpointKey);
  let displaySegment = segment;
  if (
    existingEndpoint &&
    !existingEndpoint.elevationPending &&
    existingEndpoint.mode === segment.mode &&
    existingEndpoint.sport === segment.sport &&
    existingEndpoint.coords.length === segment.coords.length &&
    encodeSegmentPath2d(existingEndpoint) === encodeSegmentPath2d(segment)
  ) {
    displaySegment = existingEndpoint;
  } else {
    lruSet(endpointCache, endpointKey, segment);
  }

  const targetContextKey = contextKey ?? segment.key;
  lruSet(contextCache, targetContextKey, displaySegment);

  const syncSegment =
    displaySegment.key === targetContextKey
      ? displaySegment
      : { ...displaySegment, key: targetContextKey };

  return { displaySegment, syncSegment };
}

function isLegOverSnapped(from: Waypoint, to: Waypoint, leg: RawRoutedLeg): boolean {
  const startPt = leg.coords[0];
  const endPt = leg.coords[leg.coords.length - 1];
  if (leg.coords.length < 2 || !startPt || !endPt) return true;
  const startDrift = haversineMeters(from.lng, from.lat, startPt[0], startPt[1]);
  const endDrift = haversineMeters(to.lng, to.lat, endPt[0], endPt[1]);
  if (startDrift > MAX_SNAP_DRIFT_METERS || endDrift > MAX_SNAP_DRIFT_METERS) {
    return true;
  }
  const clickedSpan = haversineMeters(from.lng, from.lat, to.lng, to.lat);
  if (clickedSpan > 40 && leg.distanceMeters < 10) {
    return true;
  }
  return false;
}

function interpolateLine(
  from: [number, number],
  to: [number, number],
  stepMeters = 40
): [number, number][] {
  const dist = haversineMeters(from[0], from[1], to[0], to[1]);
  const count = Math.max(2, Math.min(80, Math.ceil(dist / stepMeters) + 1));
  const pts: [number, number][] = [];
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    pts.push([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t]);
  }
  return pts;
}

export function getExitBearing(segment?: RouteSegment | null): number | undefined {
  if (!segment || segment.coords.length < 2) return undefined;
  const coords = segment.coords;
  const end = coords[coords.length - 1];
  if (!end) return undefined;
  // Walk back at least ~15m to get a stable exit heading rather than noisy 1m jitter
  for (let i = coords.length - 2; i >= 0; i--) {
    const pt = coords[i];
    if (!pt) continue;
    if (haversineMeters(pt[0], pt[1], end[0], end[1]) >= 15 || i === 0) {
      return computeBearingDegrees(pt[0], pt[1], end[0], end[1]);
    }
  }
  return undefined;
}

/**
 * Maps Valhalla's inline per-leg `elevation` array (sampled every `intervalMeters` along the leg,
 * with sample i at min(i * intervalMeters, legLengthMeters)) onto each shape vertex by cumulative distance.
 */
export function mapInlineElevations(
  coords: [number, number][],
  elevation: (number | null)[],
  intervalMeters: number,
  legLengthMeters: number
): [number, number, number][] {
  if (coords.length === 0) return [];

  // Fill any null samples with nearest valid elevation
  const clean: number[] = new Array(elevation.length);
  let lastValid = elevation.find((v): v is number => typeof v === 'number' && Number.isFinite(v)) ?? 0;
  for (let i = 0; i < elevation.length; i++) {
    const val = elevation[i];
    if (typeof val === 'number' && Number.isFinite(val)) {
      lastValid = val;
    }
    clean[i] = lastValid;
  }

  if (clean.length === 0) {
    return coords.map(([lng, lat]) => [lng, lat, 0]);
  }

  if (clean.length === 1) {
    const ele0 = clean[0] ?? 0;
    return coords.map(([lng, lat]) => [lng, lat, ele0]);
  }

  // Cumulative haversine distances along shape vertices
  const cumDists: number[] = new Array(coords.length);
  cumDists[0] = 0;
  for (let i = 1; i < coords.length; i++) {
    const prev = coords[i - 1];
    const cur = coords[i];
    cumDists[i] =
      (cumDists[i - 1] ?? 0) +
      (prev && cur ? haversineMeters(prev[0], prev[1], cur[0], cur[1]) : 0);
  }
  const shapeTotal = cumDists[coords.length - 1] ?? 0;
  const effectiveLen = legLengthMeters > 0 ? legLengthMeters : shapeTotal;
  const distScale = shapeTotal > 0 && effectiveLen > 0 ? effectiveLen / shapeTotal : 1;
  const step = Math.max(1, intervalMeters);
  const lastIdx = clean.length - 1;

  const out: [number, number, number][] = [];
  for (let i = 0; i < coords.length; i++) {
    const pt = coords[i];
    if (!pt) continue;
    const d = Math.min((cumDists[i] ?? 0) * distScale, effectiveLen);
    const exactSample = d / step;
    const lo = Math.max(0, Math.min(lastIdx, Math.floor(exactSample)));
    const hi = Math.max(0, Math.min(lastIdx, lo + 1));
    const eLo = clean[lo] ?? 0;
    const eHi = clean[hi] ?? eLo;

    if (lo === hi) {
      out.push([pt[0], pt[1], eLo]);
    } else {
      const d0 = Math.min(lo * step, effectiveLen);
      const d1 = Math.min(hi * step, effectiveLen);
      const span = d1 - d0;
      const t = span > 1e-6 ? Math.max(0, Math.min(1, (d - d0) / span)) : 0;
      out.push([pt[0], pt[1], eLo + (eHi - eLo) * t]);
    }
  }
  return out;
}

type ValhallaLocation = {
  lon: number;
  lat: number;
  type: 'break' | 'break_through';
  heading?: number;
  heading_tolerance?: number;
  minimum_reachability?: number;
};

function buildValhallaRunPayload(
  runWaypoints: Waypoint[],
  mode: RoutingMode,
  sport: Sport,
  initialHeading?: number,
  allowLowReachability = false,
  prefs?: RoutingPreferences
) {
  const locations: ValhallaLocation[] = runWaypoints.map((wp, idx) => {
    const isEnd = idx === 0 || idx === runWaypoints.length - 1;
    // break_through forbids U-turns; a point where the route doubles back must allow one.
    const uturn = !isEnd && isTurnaround(runWaypoints[idx - 1], wp, runWaypoints[idx + 1]);
    const loc: ValhallaLocation = {
      lon: wp.lng,
      lat: wp.lat,
      type: isEnd || uturn ? 'break' : 'break_through',
    };
    if (allowLowReachability) {
      loc.minimum_reachability = 0;
    }
    // The carried-over heading keeps a run flowing on from the previous leg, but when the next
    // point is back the way we came (turning around), it would force a loop to face the other way.
    const next = runWaypoints[1];
    const headingAllowed =
      typeof initialHeading === 'number' &&
      !(next && bearingGap(initialHeading, computeBearingDegrees(wp.lng, wp.lat, next.lng, next.lat)) >= TURNAROUND_DEGREES);
    if (idx === 0 && headingAllowed && typeof initialHeading === 'number') {
      loc.heading = initialHeading;
      loc.heading_tolerance = 60;
    }
    return loc;
  });

  const preferLaneways = Boolean(prefs?.preferLaneways);
  const preferRoads = Boolean(prefs?.preferRoads) && !preferLaneways;
  const preferHills = Boolean(prefs?.preferHills);

  if (sport === 'bike') {
    const isTrailPopular = mode === 'trail' && !preferRoads;
    return {
      locations,
      costing: 'bicycle',
      costing_options: {
        bicycle: {
          bicycle_type: preferRoads ? 'Road' : isTrailPopular || preferLaneways ? 'Mountain' : 'Road',
          use_roads: preferRoads ? 0.95 : preferLaneways ? 0.08 : isTrailPopular ? 0.14 : 0.85,
          use_tracks: preferRoads ? 0.05 : preferLaneways ? 0.9 : isTrailPopular ? 0.7 : 0.1,
          use_hills: preferHills ? 1.0 : isTrailPopular ? 0.45 : 0.6,
          avoid_bad_surfaces: preferRoads ? 0.85 : preferLaneways ? 0.1 : isTrailPopular ? 0.05 : 0.7,
          shortest: mode === 'direct' && !preferLaneways,
        },
      },
      elevation_interval: ELEVATION_INTERVAL_METERS,
      units: 'kilometers',
      directions_options: { units: 'kilometers' },
    };
  }

  const isTrailPopular = mode === 'trail' && !preferRoads;
  const stayOnRoads = preferRoads || (mode === 'direct' && !preferLaneways);
  return {
    locations,
    costing: 'pedestrian',
    costing_options: {
      pedestrian: {
        walking_speed: 6.5,
        // High sidewalk_factor & walkway_factor prevent Valhalla from zigzagging across CBD crosswalks
        // onto separately-mapped parallel sidewalks, while keeping park trails accessible in Trail mode.
        walkway_factor: preferLaneways ? 0.3 : stayOnRoads ? 3.0 : isTrailPopular ? 0.95 : 2.5,
        sidewalk_factor: preferLaneways ? 1.6 : stayOnRoads ? 4.0 : 3.0,
        use_tracks: preferRoads ? 0.1 : preferLaneways || isTrailPopular ? 1.0 : 0.2,
        max_hiking_difficulty: preferLaneways || isTrailPopular ? 6 : 3,
        step_penalty: stayOnRoads ? 30 : 0,
        service_penalty: 0,
        service_factor: preferLaneways ? 0.45 : stayOnRoads ? 1.5 : 1.0,
        driveway_factor: preferLaneways ? 0.8 : stayOnRoads ? 2.0 : 1.2,
        alley_factor: preferLaneways ? 0.2 : stayOnRoads ? 2.0 : 1.0,
        use_hills: preferHills ? 1.0 : 0.5,
        shortest: mode === 'direct' && !preferLaneways && !preferRoads,
      },
    },
    elevation_interval: ELEVATION_INTERVAL_METERS,
    units: 'kilometers',
    directions_options: { units: 'kilometers' },
  };
}

let serverProxyUnavailable = false;

async function postValhallaJson(
  proxyPath: '/api/route' | '/api/elevation',
  directStadiaUrl: string,
  directPublicUrl: string,
  body: unknown,
  keys: ApiKeysConfig,
  useDirectStadia: boolean,
  signal?: AbortSignal
): Promise<{ res: Response; provider: 'stadia-valhalla' | 'public-valhalla' }> {
  signal?.throwIfAborted();
  const payload = JSON.stringify(body);

  // Prefer server-side Vercel Function proxy so STADIA_API_KEY never touches the browser
  if (!serverProxyUnavailable) {
    try {
      const proxyRes = await fetch(proxyPath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        signal,
      });
      signal?.throwIfAborted();
      if (import.meta.env.DEV && (proxyRes.status === 404 || proxyRes.status === 405)) {
        serverProxyUnavailable = true;
      } else {
        const headerProv = proxyRes.headers.get('X-Wayline-Provider');
        const provider =
          headerProv === 'public-valhalla' ? 'public-valhalla' : 'stadia-valhalla';
        return { res: proxyRes, provider };
      }
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
      // Live pages never call the shared public router themselves: only the server can keep the
      // whole site to the rate it allows. The engine retries this instead.
      if (!import.meta.env.DEV) {
        throw new RoutingError(
          'transient',
          err instanceof Error ? err.message : 'Network error contacting the routing proxy'
        );
      }
      // Network error against local proxy — fall through to direct endpoint
    }
  }

  const useStadia = useDirectStadia && Boolean(keys.stadiaApiKey);
  const endpoint = useStadia
    ? `${directStadiaUrl}?api_key=${encodeURIComponent(keys.stadiaApiKey)}`
    : directPublicUrl;

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      signal,
    });
    signal?.throwIfAborted();
    return { res, provider: useStadia ? 'stadia-valhalla' : 'public-valhalla' };
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) throw err;
    throw new RoutingError(
      'transient',
      err instanceof Error ? err.message : 'Network error contacting routing upstream'
    );
  }
}

export async function fetchElevations(
  coords: [number, number][],
  keys: ApiKeysConfig,
  signal?: AbortSignal
): Promise<[number, number, number][]> {
  signal?.throwIfAborted();
  if (coords.length === 0) return [];

  const maxSample = 180;
  const stride = Math.max(1, Math.ceil(coords.length / maxSample));
  const sampleIndices: number[] = [];
  const samplePts: [number, number][] = [];
  for (let i = 0; i < coords.length; i += stride) {
    const pt = coords[i];
    if (!pt) continue;
    sampleIndices.push(i);
    samplePts.push(pt);
  }
  const lastCoord = coords[coords.length - 1];
  if (lastCoord && sampleIndices[sampleIndices.length - 1] !== coords.length - 1) {
    sampleIndices.push(coords.length - 1);
    samplePts.push(lastCoord);
  }

  const encoded = encodePolyline6(samplePts);

  const { res } = await postValhallaJson(
    '/api/elevation',
    'https://api.stadiamaps.com/elevation/v1',
    'https://valhalla1.openstreetmap.de/height',
    {
      encoded_polyline: encoded,
      shape_format: 'polyline6',
      range: false,
    },
    keys,
    Boolean(keys.stadiaApiKey),
    signal
  );
  signal?.throwIfAborted();

  if (!res.ok) {
    throw new RoutingError('transient', `Elevation HTTP ${res.status}`, res.status);
  }

  let data: { height?: (number | null)[] };
  try {
    data = (await res.json()) as { height?: (number | null)[] };
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) throw err;
    throw new RoutingError('transient', 'Malformed elevation response');
  }
  signal?.throwIfAborted();

  const heights = data.height;
  if (!Array.isArray(heights) || heights.length !== samplePts.length) {
    throw new RoutingError('transient', 'Unexpected elevation payload length');
  }

  const firstValid = heights.find((v): v is number => typeof v === 'number' && Number.isFinite(v)) ?? 0;
  let prevValid = firstValid;
  const cleanSample: number[] = heights.map((h) => {
    if (typeof h === 'number' && Number.isFinite(h)) {
      prevValid = h;
      return h;
    }
    return prevValid;
  });

  const out: [number, number, number][] = new Array(coords.length);
  for (let s = 0; s < sampleIndices.length; s++) {
    const idx = sampleIndices[s];
    if (idx === undefined) continue;
    const coord = coords[idx];
    const h1 = cleanSample[s] ?? 0;
    if (coord) {
      out[idx] = [coord[0], coord[1], h1];
    }
    if (s > 0) {
      const prevIdx = sampleIndices[s - 1];
      if (prevIdx === undefined) continue;
      const span = idx - prevIdx;
      const h0 = cleanSample[s - 1] ?? h1;
      for (let k = prevIdx + 1; k < idx; k++) {
        const ck = coords[k];
        if (!ck) continue;
        const t = span > 0 ? (k - prevIdx) / span : 0;
        out[k] = [ck[0], ck[1], h0 + (h1 - h0) * t];
      }
    }
  }
  return out;
}

interface RawRoutedLeg {
  coords: [number, number][];
  /** Present when Valhalla returned inline elevation via `elevation_interval` */
  coordsWithEle?: [number, number, number][];
  distanceMeters: number;
  durationSeconds: number;
  maneuvers: RouteManeuver[];
}

async function routeRunWithValhalla(
  runWaypoints: Waypoint[],
  mode: RoutingMode,
  sport: Sport,
  keys: ApiKeysConfig,
  useStadia: boolean,
  initialHeading?: number,
  signal?: AbortSignal,
  allowLowReachability = false,
  prefs?: RoutingPreferences
): Promise<{ legs: RawRoutedLeg[]; provider: 'stadia-valhalla' | 'public-valhalla' }> {
  const { res, provider } = await postValhallaJson(
    '/api/route',
    'https://api.stadiamaps.com/route/v1',
    'https://valhalla1.openstreetmap.de/route',
    buildValhallaRunPayload(runWaypoints, mode, sport, initialHeading, allowLowReachability, prefs),
    keys,
    useStadia,
    signal
  );
  signal?.throwIfAborted();

  if (!res.ok) {
    if (res.status === 400) {
      throw new RoutingError('unroutable', `Valhalla HTTP 400`, 400);
    }
    throw new RoutingError('transient', `Valhalla HTTP ${res.status}`, res.status);
  }

  let data: {
    trip?: {
      legs?: Array<{
        shape: string;
        summary: { length: number; time: number };
        elevation?: (number | null)[];
        elevation_interval?: number;
        maneuvers?: Array<{
          instruction: string;
          type: number;
          begin_shape_index: number;
        }>;
      }>;
    };
  };
  try {
    data = (await res.json()) as typeof data;
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) throw err;
    throw new RoutingError('transient', 'Malformed Valhalla JSON');
  }
  signal?.throwIfAborted();

  const legs = data.trip?.legs;
  const expectedLegs = runWaypoints.length - 1;
  if (!legs || legs.length !== expectedLegs) {
    throw new RoutingError(
      'transient',
      `Valhalla returned ${legs?.length ?? 0} legs, expected ${expectedLegs}`
    );
  }

  const parsedLegs: RawRoutedLeg[] = legs.map((leg) => {
    if (!leg.shape) {
      throw new RoutingError('unroutable', 'Valhalla returned empty leg');
    }
    const coords = decodePolyline(leg.shape, 6);
    const distanceMeters = Math.round((leg.summary?.length ?? 0) * 1000);
    const durationSeconds = Math.round(leg.summary?.time ?? 0);
    const maneuvers: RouteManeuver[] = [];
    for (const m of leg.maneuvers ?? []) {
      const pt = coords[m.begin_shape_index];
      if (!m.instruction || !pt) continue;
      maneuvers.push({
        lng: pt[0],
        lat: pt[1],
        instruction: m.instruction,
        type: m.type,
      });
    }

    let coordsWithEle: [number, number, number][] | undefined;
    if (Array.isArray(leg.elevation) && leg.elevation.length > 0) {
      const interval =
        typeof leg.elevation_interval === 'number' && leg.elevation_interval > 0
          ? leg.elevation_interval
          : ELEVATION_INTERVAL_METERS;
      coordsWithEle = mapInlineElevations(coords, leg.elevation, interval, distanceMeters);
    }

    return {
      coords,
      coordsWithEle,
      distanceMeters,
      durationSeconds,
      maneuvers,
    };
  });

  return { legs: parsedLegs, provider };
}

async function routeRunWithMapbox(
  runWaypoints: Waypoint[],
  sport: Sport,
  mapboxToken: string,
  signal?: AbortSignal
): Promise<RawRoutedLeg[]> {
  signal?.throwIfAborted();
  const profile = sport === 'bike' ? 'cycling' : 'walking';
  const coordStr = runWaypoints.map((w) => `${w.lng},${w.lat}`).join(';');
  const url =
    `https://api.mapbox.com/directions/v5/mapbox/${profile}/${coordStr}` +
    `?geometries=geojson&overview=full&steps=true&continue_straight=true&access_token=${encodeURIComponent(mapboxToken)}`;

  let res: Response;
  try {
    res = await fetch(url, { signal });
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) throw err;
    throw new RoutingError(
      'transient',
      err instanceof Error ? err.message : 'Network error contacting Mapbox Directions'
    );
  }
  signal?.throwIfAborted();

  if (!res.ok) {
    if (res.status === 400 || res.status === 422) {
      throw new RoutingError('unroutable', `Mapbox Directions HTTP ${res.status}`, res.status);
    }
    throw new RoutingError('transient', `Mapbox Directions HTTP ${res.status}`, res.status);
  }

  let data: {
    routes?: Array<{
      distance: number;
      duration: number;
      geometry: { coordinates: [number, number][] };
      legs?: Array<{
        distance: number;
        duration: number;
        steps?: Array<{
          geometry?: { coordinates: [number, number][] };
          maneuver?: { location: [number, number]; instruction: string };
        }>;
      }>;
    }>;
  };
  try {
    data = (await res.json()) as typeof data;
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) throw err;
    throw new RoutingError('transient', 'Malformed Mapbox Directions JSON');
  }
  signal?.throwIfAborted();

  const route = data.routes?.[0];
  const expectedLegs = runWaypoints.length - 1;
  if (!route?.legs || route.legs.length !== expectedLegs) {
    throw new RoutingError('unroutable', 'Mapbox returned unexpected leg count');
  }

  if (expectedLegs === 1) {
    const leg = route.legs[0];
    const coords = route.geometry?.coordinates ?? [];
    if (!leg || coords.length < 2) throw new RoutingError('unroutable', 'Mapbox returned empty route');
    const maneuvers: RouteManeuver[] = [];
    for (const s of leg.steps ?? []) {
      if (s.maneuver?.instruction && s.maneuver.location) {
        maneuvers.push({
          lng: s.maneuver.location[0],
          lat: s.maneuver.location[1],
          instruction: s.maneuver.instruction,
          type: 1,
        });
      }
    }
    return [
      {
        coords,
        distanceMeters: Math.round(leg.distance ?? route.distance),
        durationSeconds: Math.round(leg.duration ?? route.duration),
        maneuvers,
      },
    ];
  }

  return route.legs.map((leg) => {
    const coords: [number, number][] = [];
    const maneuvers: RouteManeuver[] = [];
    for (const step of leg.steps ?? []) {
      const stepCoords = step.geometry?.coordinates ?? [];
      for (let i = 0; i < stepCoords.length; i++) {
        if (coords.length > 0 && i === 0) continue;
        const pt = stepCoords[i];
        if (pt) coords.push(pt);
      }
      if (step.maneuver?.instruction && step.maneuver.location) {
        maneuvers.push({
          lng: step.maneuver.location[0],
          lat: step.maneuver.location[1],
          instruction: step.maneuver.instruction,
          type: 1,
        });
      }
    }
    if (coords.length < 2) throw new RoutingError('unroutable', 'Mapbox leg returned empty geometry');
    return {
      coords,
      distanceMeters: Math.round(leg.distance ?? 0),
      durationSeconds: Math.round(leg.duration ?? 0),
      maneuvers,
    };
  });
}

function buildPendingSegment(
  from: Waypoint,
  to: Waypoint,
  contextKey: string,
  mode: RoutingMode,
  sport: Sport,
  rawCoords: [number, number][],
  distanceMeters: number,
  durationSeconds: number,
  provider: RouteSegment['provider'],
  maneuvers: RouteManeuver[]
): RouteSegment {
  return {
    key: contextKey,
    fromId: from.id,
    toId: to.id,
    mode,
    sport,
    coords: rawCoords.map(([lng, lat]) => [lng, lat, 0]),
    distanceMeters,
    ascentMeters: 0,
    descentMeters: 0,
    durationSeconds:
      durationSeconds > 0 ? durationSeconds : estimateMovingTimeSeconds(distanceMeters, 0, sport),
    provider,
    maneuvers,
    elevationPending: true,
  };
}

function buildFinalSegment(
  from: Waypoint,
  to: Waypoint,
  contextKey: string,
  mode: RoutingMode,
  sport: Sport,
  coordsWithEle: [number, number, number][],
  distanceMeters: number,
  durationSeconds: number,
  provider: RouteSegment['provider'],
  maneuvers: RouteManeuver[]
): RouteSegment {
  const { ascent, descent } = computeElevationGainLoss(coordsWithEle);
  return {
    key: contextKey,
    fromId: from.id,
    toId: to.id,
    mode,
    sport,
    coords: coordsWithEle,
    distanceMeters,
    ascentMeters: ascent,
    descentMeters: descent,
    durationSeconds:
      durationSeconds > 0
        ? durationSeconds
        : estimateMovingTimeSeconds(distanceMeters, ascent, sport),
    provider,
    maneuvers,
  };
}

async function finalizeRawLegs(
  rawLegs: RawRoutedLeg[],
  fromToPairs: Array<{ from: Waypoint; to: Waypoint }>,
  contextKeys: string[],
  endpointKeys: string[],
  modes: RoutingMode[],
  sport: Sport,
  provider: RouteSegment['provider'],
  keys: ApiKeysConfig,
  signal?: AbortSignal,
  onGeometryReady?: (segments: RouteSegment[]) => void
): Promise<{ displaySegments: RouteSegment[]; syncSegments: RouteSegment[] }> {
  signal?.throwIfAborted();

  const needsEleIndices: number[] = [];
  for (let i = 0; i < rawLegs.length; i++) {
    const leg = rawLegs[i];
    if (leg && !leg.coordsWithEle) {
      needsEleIndices.push(i);
    }
  }

  // If every leg already has inline elevation from Valhalla (`elevation_interval`), skip /api/elevation!
  if (needsEleIndices.length === 0) {
    const displaySegments: RouteSegment[] = [];
    const syncSegments: RouteSegment[] = [];
    for (let i = 0; i < rawLegs.length; i++) {
      const leg = rawLegs[i];
      const pair = fromToPairs[i];
      const ctxKey = contextKeys[i];
      const epKey = endpointKeys[i];
      const legMode = modes[i];
      if (!leg || !pair || !ctxKey || !epKey || !legMode || !leg.coordsWithEle) continue;
      const seg = buildFinalSegment(
        pair.from,
        pair.to,
        ctxKey,
        legMode,
        sport,
        leg.coordsWithEle,
        leg.distanceMeters,
        leg.durationSeconds,
        provider,
        leg.maneuvers
      );
      signal?.throwIfAborted();
      const committed = commitLocalSegment(seg, epKey, ctxKey);
      displaySegments.push(committed.displaySegment);
      syncSegments.push(committed.syncSegment);
    }
    return { displaySegments, syncSegments };
  }

  // Phase 1c: Draw snapped geometry immediately with elevationPending while fallback elevation fetches
  if (onGeometryReady) {
    const pendingPreview: RouteSegment[] = [];
    for (let i = 0; i < rawLegs.length; i++) {
      const leg = rawLegs[i];
      const pair = fromToPairs[i];
      const ctxKey = contextKeys[i];
      const legMode = modes[i];
      if (!leg || !pair || !ctxKey || !legMode) continue;
      if (leg.coordsWithEle) {
        pendingPreview.push(
          buildFinalSegment(
            pair.from,
            pair.to,
            ctxKey,
            legMode,
            sport,
            leg.coordsWithEle,
            leg.distanceMeters,
            leg.durationSeconds,
            provider,
            leg.maneuvers
          )
        );
      } else {
        pendingPreview.push(
          buildPendingSegment(
            pair.from,
            pair.to,
            ctxKey,
            legMode,
            sport,
            leg.coords,
            leg.distanceMeters,
            leg.durationSeconds,
            provider,
            leg.maneuvers
          )
        );
      }
    }
    onGeometryReady(pendingPreview);
  }

  // Batch all legs that need fallback elevation into one /api/elevation call
  const combined: [number, number][] = [];
  const spans: Array<{ legIdx: number; start: number; count: number }> = [];
  for (const legIdx of needsEleIndices) {
    const leg = rawLegs[legIdx];
    if (!leg) continue;
    const start = combined.length;
    for (const pt of leg.coords) combined.push(pt);
    spans.push({ legIdx, start, count: leg.coords.length });
  }

  const elevatedAll = await fetchElevations(combined, keys, signal);
  signal?.throwIfAborted();

  const eleByLegIdx = new Map<number, [number, number, number][]>();
  for (const span of spans) {
    eleByLegIdx.set(span.legIdx, elevatedAll.slice(span.start, span.start + span.count));
  }

  const displaySegments: RouteSegment[] = [];
  const syncSegments: RouteSegment[] = [];
  for (let i = 0; i < rawLegs.length; i++) {
    const leg = rawLegs[i];
    const pair = fromToPairs[i];
    const ctxKey = contextKeys[i];
    const epKey = endpointKeys[i];
    const legMode = modes[i];
    const coordsWithEle = leg?.coordsWithEle ?? eleByLegIdx.get(i);
    if (!leg || !pair || !ctxKey || !epKey || !legMode || !coordsWithEle) continue;
    const seg = buildFinalSegment(
      pair.from,
      pair.to,
      ctxKey,
      legMode,
      sport,
      coordsWithEle,
      leg.distanceMeters,
      leg.durationSeconds,
      provider,
      leg.maneuvers
    );
    signal?.throwIfAborted();
    const committed = commitLocalSegment(seg, epKey, ctxKey);
    displaySegments.push(committed.displaySegment);
    syncSegments.push(committed.syncSegment);
  }

  return { displaySegments, syncSegments };
}

async function routeSingleLeg(
  from: Waypoint,
  to: Waypoint,
  mode: RoutingMode,
  sport: Sport,
  contextKey: string,
  endpointKey: string,
  keys: ApiKeysConfig,
  initialHeading?: number,
  signal?: AbortSignal,
  prefs?: RoutingPreferences,
  onGeometryReady?: (segment: RouteSegment) => void
): Promise<{ displaySegment: RouteSegment; syncSegment: RouteSegment }> {
  signal?.throwIfAborted();

  const cached = lruGet(contextCache, contextKey);
  if (cached && !cached.elevationPending) {
    const syncSegment = cached.key === contextKey ? cached : { ...cached, key: contextKey };
    return { displaySegment: cached, syncSegment };
  }

  let matchedLeg: RawRoutedLeg | null = null;
  let provider: RouteSegment['provider'] = 'manual';
  let effectiveMode: RoutingMode = mode;

  const tryAccept = (
    leg: RawRoutedLeg | undefined,
    prov: RouteSegment['provider']
  ): boolean => {
    if (!leg || isLegOverSnapped(from, to, leg)) return false;
    matchedLeg = leg;
    provider = prov;
    return true;
  };

  const tryValhallaLeg = async (useStadia: boolean): Promise<boolean> => {
    try {
      const first = await routeRunWithValhalla(
        [from, to],
        mode,
        sport,
        keys,
        useStadia,
        initialHeading,
        signal,
        false,
        prefs
      );
      signal?.throwIfAborted();
      if (tryAccept(first.legs[0], first.provider)) return true;
    } catch (err) {
      if (isAbortError(err) || signal?.aborted || isTransientRoutingError(err)) throw err;
      // Unroutable: try island retry below
    }

    // Retry with minimum_reachability=0 so small park/singletrack trail islands can still snap
    try {
      const island = await routeRunWithValhalla(
        [from, to],
        mode,
        sport,
        keys,
        useStadia,
        undefined,
        signal,
        true,
        prefs
      );
      signal?.throwIfAborted();
      return tryAccept(island.legs[0], island.provider);
    } catch (err) {
      if (isAbortError(err) || signal?.aborted || isTransientRoutingError(err)) throw err;
      return false;
    }
  };

  if (mode === 'manual') {
    const rawCoords = interpolateLine([from.lng, from.lat], [to.lng, to.lat]);
    matchedLeg = {
      coords: rawCoords,
      distanceMeters: Math.round(haversineMeters(from.lng, from.lat, to.lng, to.lat)),
      durationSeconds: 0,
      maneuvers: [],
    };
    provider = 'manual';
  } else {
    let ok = await tryValhallaLeg(true);
    if (!ok && serverProxyUnavailable && keys.stadiaApiKey) {
      ok = await tryValhallaLeg(false);
    }
    if (!ok && keys.mapboxToken) {
      try {
        const mb = await routeRunWithMapbox([from, to], sport, keys.mapboxToken, signal);
        signal?.throwIfAborted();
        ok = tryAccept(mb[0], 'mapbox');
      } catch (err) {
        if (isAbortError(err) || signal?.aborted || isTransientRoutingError(err)) throw err;
      }
    }
    if (!ok) {
      // Only reached on confirmed unroutable (HTTP 400) or over-snapped (>75m) click
      effectiveMode = 'manual';
      provider = 'manual';
      const rawCoords = interpolateLine([from.lng, from.lat], [to.lng, to.lat]);
      matchedLeg = {
        coords: rawCoords,
        distanceMeters: Math.round(haversineMeters(from.lng, from.lat, to.lng, to.lat)),
        durationSeconds: 0,
        maneuvers: [],
      };
    }
  }

  const finalLeg = matchedLeg!;
  const res = await finalizeRawLegs(
    [finalLeg],
    [{ from, to }],
    [contextKey],
    [endpointKey],
    [effectiveMode],
    sport,
    provider,
    keys,
    signal,
    onGeometryReady
      ? (segs) => {
          const firstSeg = segs[0];
          if (firstSeg) onGeometryReady(firstSeg);
        }
      : undefined
  );
  const displaySegment = res.displaySegments[0];
  const syncSegment = res.syncSegments[0];
  if (!displaySegment || !syncSegment) {
    throw new RoutingError('transient', 'Failed to finalize single leg');
  }
  return {
    displaySegment,
    syncSegment,
  };
}

export async function routeContiguousRun(
  runWaypoints: Waypoint[],
  contextKeys: string[],
  endpointKeys: string[],
  mode: RoutingMode,
  sport: Sport,
  keys: ApiKeysConfig,
  initialHeading?: number,
  signal?: AbortSignal,
  prefs?: RoutingPreferences,
  onGeometryReady?: (segments: (RouteSegment | null)[]) => void
): Promise<{ displaySegments: RouteSegment[]; syncSegments: RouteSegment[] }> {
  signal?.throwIfAborted();
  const legCount = runWaypoints.length - 1;

  if (legCount === 1 || mode === 'manual') {
    const displaySegments: RouteSegment[] = [];
    const syncSegments: RouteSegment[] = [];
    const preview: (RouteSegment | null)[] = new Array(legCount).fill(null);

    for (let i = 0; i < legCount; i++) {
      const fromWp = runWaypoints[i];
      const toWp = runWaypoints[i + 1];
      const ctxKey = contextKeys[i];
      const epKey = endpointKeys[i];
      if (!fromWp || !toWp || !ctxKey || !epKey) continue;
      const res = await routeSingleLeg(
        fromWp,
        toWp,
        mode,
        sport,
        ctxKey,
        epKey,
        keys,
        i === 0 ? initialHeading : undefined,
        signal,
        prefs,
        onGeometryReady
          ? (pendingSeg) => {
              preview[i] = pendingSeg;
              onGeometryReady([...preview]);
            }
          : undefined
      );
      signal?.throwIfAborted();
      preview[i] = res.displaySegment;
      displaySegments.push(res.displaySegment);
      syncSegments.push(res.syncSegment);
    }
    return { displaySegments, syncSegments };
  }

  // Helper to accept passing legs from a multi-leg response and re-route ONLY the over-snapped ones (Phase 0 step 8)
  const resolveMultiLegResponse = async (
    rawLegs: RawRoutedLeg[],
    provider: RouteSegment['provider']
  ): Promise<{ displaySegments: RouteSegment[]; syncSegments: RouteSegment[] }> => {
    const passingIndices: number[] = [];
    const failingIndices: number[] = [];
    for (let i = 0; i < legCount; i++) {
      const fromWp = runWaypoints[i];
      const toWp = runWaypoints[i + 1];
      const rawLeg = rawLegs[i];
      if (!fromWp || !toWp || !rawLeg || isLegOverSnapped(fromWp, toWp, rawLeg)) {
        failingIndices.push(i);
      } else {
        passingIndices.push(i);
      }
    }

    const displayOut: (RouteSegment | null)[] = new Array(legCount).fill(null);
    const syncOut: (RouteSegment | null)[] = new Array(legCount).fill(null);

    if (passingIndices.length > 0) {
      const passLegs: RawRoutedLeg[] = [];
      const passPairs: Array<{ from: Waypoint; to: Waypoint }> = [];
      const passCtx: string[] = [];
      const passEp: string[] = [];
      const passModes: RoutingMode[] = [];
      const validPassIndices: number[] = [];
      for (const idx of passingIndices) {
        const rawLeg = rawLegs[idx];
        const fromWp = runWaypoints[idx];
        const toWp = runWaypoints[idx + 1];
        const ctxKey = contextKeys[idx];
        const epKey = endpointKeys[idx];
        if (!rawLeg || !fromWp || !toWp || !ctxKey || !epKey) continue;
        validPassIndices.push(idx);
        passLegs.push(rawLeg);
        passPairs.push({ from: fromWp, to: toWp });
        passCtx.push(ctxKey);
        passEp.push(epKey);
        passModes.push(mode);
      }

      const passResult = await finalizeRawLegs(
        passLegs,
        passPairs,
        passCtx,
        passEp,
        passModes,
        sport,
        provider,
        keys,
        signal,
        onGeometryReady
          ? (pendingPass) => {
              const snapshot = [...displayOut];
              validPassIndices.forEach((legIdx, p) => {
                snapshot[legIdx] = pendingPass[p] ?? null;
              });
              onGeometryReady(snapshot);
            }
          : undefined
      );
      signal?.throwIfAborted();
      validPassIndices.forEach((legIdx, p) => {
        displayOut[legIdx] = passResult.displaySegments[p] ?? null;
        syncOut[legIdx] = passResult.syncSegments[p] ?? null;
      });
      if (failingIndices.length > 0 && onGeometryReady) {
        onGeometryReady([...displayOut]);
      }
    }

    // Re-route only the over-snapped legs individually
    for (const idx of failingIndices) {
      const fromWp = runWaypoints[idx];
      const toWp = runWaypoints[idx + 1];
      const ctxKey = contextKeys[idx];
      const epKey = endpointKeys[idx];
      if (!fromWp || !toWp || !ctxKey || !epKey) continue;
      const prevSeg = idx > 0 ? displayOut[idx - 1] : null;
      const heading = idx === 0 ? initialHeading : getExitBearing(prevSeg);
      const res = await routeSingleLeg(
        fromWp,
        toWp,
        mode,
        sport,
        ctxKey,
        epKey,
        keys,
        heading,
        signal,
        prefs,
        onGeometryReady
          ? (pendingSeg) => {
              const snapshot = [...displayOut];
              snapshot[idx] = pendingSeg;
              onGeometryReady(snapshot);
            }
          : undefined
      );
      signal?.throwIfAborted();
      displayOut[idx] = res.displaySegment;
      syncOut[idx] = res.syncSegment;
    }

    return {
      displaySegments: displayOut as RouteSegment[],
      syncSegments: syncOut as RouteSegment[],
    };
  };

  // Try Valhalla multi-leg (re-throwing aborts & transient errors; catching only unroutable)
  const tryValhallaMulti = async (
    useStadia: boolean
  ): Promise<{ displaySegments: RouteSegment[]; syncSegments: RouteSegment[] } | null> => {
    try {
      const { legs: rawLegs, provider } = await routeRunWithValhalla(
        runWaypoints,
        mode,
        sport,
        keys,
        useStadia,
        initialHeading,
        signal,
        false,
        prefs
      );
      signal?.throwIfAborted();
      return await resolveMultiLegResponse(rawLegs, provider);
    } catch (err) {
      if (isAbortError(err) || signal?.aborted || isTransientRoutingError(err)) throw err;
      return null;
    }
  };

  const primary =
    (await tryValhallaMulti(true)) ??
    (serverProxyUnavailable && keys.stadiaApiKey ? await tryValhallaMulti(false) : null);
  if (primary) return primary;

  if (keys.mapboxToken) {
    try {
      const rawLegs = await routeRunWithMapbox(runWaypoints, sport, keys.mapboxToken, signal);
      signal?.throwIfAborted();
      return await resolveMultiLegResponse(rawLegs, 'mapbox');
    } catch (err) {
      if (isAbortError(err) || signal?.aborted || isTransientRoutingError(err)) throw err;
    }
  }

  // Graceful per-leg fallback ONLY when a confirmed unroutable point prevented multi-leg snapping
  const displaySegments: RouteSegment[] = [];
  const syncSegments: RouteSegment[] = [];
  const preview: (RouteSegment | null)[] = new Array(legCount).fill(null);
  let prevHeading = initialHeading;

  for (let i = 0; i < legCount; i++) {
    const fromWp = runWaypoints[i];
    const toWp = runWaypoints[i + 1];
    const ctxKey = contextKeys[i];
    const epKey = endpointKeys[i];
    if (!fromWp || !toWp || !ctxKey || !epKey) continue;
    const res = await routeSingleLeg(
      fromWp,
      toWp,
      mode,
      sport,
      ctxKey,
      epKey,
      keys,
      prevHeading,
      signal,
      prefs,
      onGeometryReady
        ? (pendingSeg) => {
            preview[i] = pendingSeg;
            onGeometryReady([...preview]);
          }
        : undefined
    );
    signal?.throwIfAborted();
    preview[i] = res.displaySegment;
    displaySegments.push(res.displaySegment);
    syncSegments.push(res.syncSegment);
    prevHeading = getExitBearing(res.displaySegment);
  }
  return { displaySegments, syncSegments };
}

export type LegCacheStatus = 'fresh' | 'stale' | 'missing';

export interface ImmediateSegmentsResult {
  segments: (RouteSegment | null)[];
  statuses: LegCacheStatus[];
  allCached: boolean;
  expectedKeys: string[];
  endpointKeys: string[];
}

/**
 * Inspects shared Liveblocks cache + local two-level LRU caches synchronously.
 * - `fresh`: exact context key hit (nothing to fetch)
 * - `stale`: endpoint key hit only (display known snapped geometry while re-fetching for break_through continuity)
 * - `missing`: neither hit (display temporary dashed placeholder while fetching)
 */
const signatureIndexes = new WeakMap<object, Map<string, string>>();
/** Built once per shared-cache object (a new object arrives whenever the cache changes). */
function signatureIndexFor(cache: Record<string, RouteSegment>): Map<string, string> {
  let index = signatureIndexes.get(cache);
  if (!index) {
    index = buildSignatureIndex(Object.keys(cache));
    signatureIndexes.set(cache, index);
  }
  return index;
}

export function getImmediateSegments(
  waypoints: Waypoint[],
  sport: Sport,
  sharedCache?: Record<string, RouteSegment>,
  prefs?: RoutingPreferences
): ImmediateSegmentsResult {
  const legCount = Math.max(0, waypoints.length - 1);
  const segments: (RouteSegment | null)[] = new Array(legCount);
  const statuses: LegCacheStatus[] = new Array(legCount);
  const expectedKeys: string[] = new Array(legCount);
  const endpointKeys: string[] = new Array(legCount);
  let allCached = true;

  for (let i = 0; i < legCount; i++) {
    const from = waypoints[i];
    const to = waypoints[i + 1];
    if (!from || !to) {
      segments[i] = null;
      statuses[i] = 'missing';
      expectedKeys[i] = '';
      endpointKeys[i] = '';
      allCached = false;
      continue;
    }
    const contextKey = buildLegKey(waypoints, i, sport, prefs);
    const endpointKey = buildSegmentKey(from, to, to.modeFromPrev, sport, prefs);
    expectedKeys[i] = contextKey;
    endpointKeys[i] = endpointKey;

    const localHit = lruGet(contextCache, contextKey);
    if (localHit && !localHit.elevationPending) {
      segments[i] = localHit;
      statuses[i] = 'fresh';
      continue;
    }

    const sharedHit = sharedCache?.[contextKey];
    if (sharedHit && !sharedHit.elevationPending) {
      const committed = commitLocalSegment(sharedHit, endpointKey, contextKey);
      segments[i] = committed.displaySegment;
      statuses[i] = 'fresh';
      continue;
    }

    // Same leg cached under an older neighbour context (a neighbour moved, or the cache was
    // written before this key existed): keep that geometry instead of re-routing the leg.
    if (sharedCache) {
      const sameLeg = findBySignature(sharedCache, contextKey, signatureIndexFor(sharedCache));
      if (sameLeg && !sameLeg.elevationPending) {
        const committed = commitLocalSegment(sameLeg, endpointKey, contextKey);
        segments[i] = committed.displaySegment;
        statuses[i] = 'fresh';
        continue;
      }
    }

    const staleHit = lruGet(endpointCache, endpointKey);
    if (staleHit && !staleHit.elevationPending) {
      segments[i] = staleHit;
      statuses[i] = 'stale';
      allCached = false;
      continue;
    }

    segments[i] = null;
    statuses[i] = 'missing';
    allCached = false;
  }

  return { segments, statuses, allCached, expectedKeys, endpointKeys };
}

export function buildPlaceholderSegment(
  from: Waypoint,
  to: Waypoint,
  sport: Sport,
  contextKey: string
): RouteSegment {
  const dist = haversineMeters(from.lng, from.lat, to.lng, to.lat);
  return {
    key: `pending:${contextKey}`,
    fromId: from.id,
    toId: to.id,
    mode: 'manual',
    sport,
    coords: [
      [from.lng, from.lat, 0],
      [to.lng, to.lat, 0],
    ],
    distanceMeters: dist,
    ascentMeters: 0,
    descentMeters: 0,
    durationSeconds: estimateMovingTimeSeconds(dist, 0, sport),
    provider: 'manual',
    maneuvers: [],
    elevationPending: true,
  };
}

/**
 * Builds an instant zero-latency preview list preserving all fresh and stale snapped legs
 * and bridging only truly missing legs with temporary dashed placeholders.
 */
export function buildOptimisticSegments(
  waypoints: Waypoint[],
  sport: Sport,
  immediate: (RouteSegment | null)[],
  expectedKeys: string[]
): RouteSegment[] {
  const out: RouteSegment[] = [];
  for (let i = 0; i < immediate.length; i++) {
    const cached = immediate[i];
    if (cached) {
      out.push(cached);
      continue;
    }
    const from = waypoints[i];
    const to = waypoints[i + 1];
    if (!from || !to) continue;
    out.push(buildPlaceholderSegment(from, to, sport, expectedKeys[i] ?? ''));
  }
  return out;
}

export function getMaxChunkSize(keys: ApiKeysConfig): number {
  return !keys.stadiaApiKey && keys.mapboxToken
    ? MAX_MAPBOX_LEGS_PER_RUN
    : MAX_VALHALLA_LEGS_PER_RUN;
}

export interface RouteWaypointsResult {
  segments: RouteSegment[];
  newlyComputed: RouteSegment[];
  expectedKeys: string[];
}

export async function routeWaypoints(
  waypoints: Waypoint[],
  sport: Sport,
  keys: ApiKeysConfig,
  options?: {
    sharedCache?: Record<string, RouteSegment>;
    signal?: AbortSignal;
    prefs?: RoutingPreferences;
  }
): Promise<RouteWaypointsResult> {
  const { segments: resolved, statuses, allCached, expectedKeys, endpointKeys } =
    getImmediateSegments(waypoints, sport, options?.sharedCache, options?.prefs);

  if (allCached) {
    return {
      segments: resolved as RouteSegment[],
      newlyComputed: [],
      expectedKeys,
    };
  }

  const legCount = waypoints.length - 1;
  const newlyComputed: RouteSegment[] = [];
  const maxChunk = getMaxChunkSize(keys);

  let i = 0;
  while (i < legCount) {
    if (statuses[i] === 'fresh') {
      i++;
      continue;
    }

    const toWp = waypoints[i + 1];
    if (!toWp) {
      i++;
      continue;
    }
    const mode = toWp.modeFromPrev;
    let end = i;
    while (
      end + 1 < legCount &&
      statuses[end + 1] !== 'fresh' &&
      waypoints[end + 2]?.modeFromPrev === mode &&
      end + 1 - i + 1 <= maxChunk
    ) {
      end++;
    }

    const runWaypoints = waypoints.slice(i, end + 2);
    const runContextKeys = expectedKeys.slice(i, end + 1);
    const runEndpointKeys = endpointKeys.slice(i, end + 1);

    const prevLeg = i > 0 && statuses[i - 1] === 'fresh' ? resolved[i - 1] : null;
    const initialHeading =
      mode !== 'manual' && prevLeg && prevLeg.mode === mode ? getExitBearing(prevLeg) : undefined;

    const { displaySegments, syncSegments } = await routeContiguousRun(
      runWaypoints,
      runContextKeys,
      runEndpointKeys,
      mode,
      sport,
      keys,
      initialHeading,
      options?.signal,
      options?.prefs
    );

    for (let k = 0; k < displaySegments.length; k++) {
      const dSeg = displaySegments[k];
      const sSeg = syncSegments[k];
      if (!dSeg || !sSeg) continue;
      resolved[i + k] = dSeg;
      statuses[i + k] = 'fresh';
      newlyComputed.push(sSeg);
    }

    i = end + 1;
  }

  return {
    segments: resolved as RouteSegment[],
    newlyComputed,
    expectedKeys,
  };
}

export async function routeSegment(
  from: Waypoint,
  to: Waypoint,
  mode: RoutingMode,
  sport: Sport,
  keys: ApiKeysConfig,
  signal?: AbortSignal,
  prefs?: RoutingPreferences
): Promise<RouteSegment> {
  const contextKey = buildSegmentKey(from, to, mode, sport, prefs);
  const res = await routeSingleLeg(
    from,
    to,
    mode,
    sport,
    contextKey,
    contextKey,
    keys,
    undefined,
    signal,
    prefs
  );
  return res.displaySegment;
}

export function getCachedSegment(
  from: Waypoint,
  to: Waypoint,
  mode: RoutingMode,
  sport: Sport,
  prefs?: RoutingPreferences
): RouteSegment | undefined {
  const key = buildSegmentKey(from, to, mode, sport, prefs);
  return lruGet(endpointCache, key) ?? lruGet(contextCache, key);
}

/**
 * Lean routing for generated loops (Smart Loop Generator): exactly ONE Valhalla request for the
 * whole run (through `/api/route` when it exists), plus at most one `/api/elevation` request when
 * the response carries no inline elevation. Unlike {@link routeWaypoints} there is no per-leg
 * fallback cascade and no straight-line fallback: a leg that is unroutable or snaps more than
 * 75 m away throws `RoutingError('unroutable')`, so the caller can move the loop instead.
 *
 * Results are committed to the local caches under the same context keys the route engine uses,
 * so a variant created from these waypoints (same coordinates, mode, sport and prefs) shows the
 * cached legs without routing again.
 */
export async function routeLoopWaypoints(
  waypoints: Waypoint[],
  sport: Sport,
  keys: ApiKeysConfig,
  options: { signal?: AbortSignal; prefs?: RoutingPreferences } = {}
): Promise<RouteWaypointsResult> {
  const { signal, prefs } = options;
  signal?.throwIfAborted();
  const legCount = waypoints.length - 1;
  if (legCount < 1 || legCount > MAX_VALHALLA_LEGS_PER_RUN) {
    throw new RoutingError('unroutable', `Loop needs 1–${MAX_VALHALLA_LEGS_PER_RUN} legs`);
  }
  const mode = waypoints[1]?.modeFromPrev ?? 'trail';
  if (mode === 'manual' || waypoints.slice(1).some((wp) => wp.modeFromPrev !== mode)) {
    throw new RoutingError('unroutable', 'Loop legs must share one routed mode');
  }

  const expectedKeys: string[] = [];
  const endpointKeys: string[] = [];
  const pairs: Array<{ from: Waypoint; to: Waypoint }> = [];
  for (let i = 0; i < legCount; i++) {
    const from = waypoints[i] as Waypoint;
    const to = waypoints[i + 1] as Waypoint;
    expectedKeys.push(buildLegKey(waypoints, i, sport, prefs));
    endpointKeys.push(buildSegmentKey(from, to, mode, sport, prefs));
    pairs.push({ from, to });
  }

  const { legs, provider } = await routeRunWithValhalla(
    waypoints,
    mode,
    sport,
    keys,
    true,
    undefined,
    signal,
    false,
    prefs
  );
  signal?.throwIfAborted();
  legs.forEach((leg, i) => {
    const pair = pairs[i];
    if (!pair || isLegOverSnapped(pair.from, pair.to, leg)) {
      throw new RoutingError('unroutable', `Loop leg ${i + 1} could not be snapped to a path`);
    }
  });

  const { syncSegments } = await finalizeRawLegs(
    legs,
    pairs,
    expectedKeys,
    endpointKeys,
    new Array<RoutingMode>(legCount).fill(mode),
    sport,
    provider,
    keys,
    signal
  );
  if (syncSegments.length !== legCount) {
    throw new RoutingError('transient', 'Loop routing returned incomplete legs');
  }
  return { segments: syncSegments, newlyComputed: syncSegments, expectedKeys };
}
