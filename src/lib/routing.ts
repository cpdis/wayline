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

function fmtCoord(wp: Waypoint): string {
  return `${wp.lng.toFixed(5)},${wp.lat.toFixed(5)}`;
}

function formatPrefsSuffix(prefs?: RoutingPreferences): string {
  if (!prefs) return '';
  let suffix = '';
  if (prefs.preferLaneways) suffix += '|lane';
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
  const mode = to.modeFromPrev;

  if (mode === 'manual') {
    return `v5|${fmtCoord(from)}->${fmtCoord(to)}|manual|${sport}`;
  }

  // Only include prev/next neighbor coords when they belong to the same continuous non-manual run
  const prev =
    legIndex > 0 && from.modeFromPrev === mode ? fmtCoord(waypoints[legIndex - 1]) : '_';
  const next =
    legIndex + 2 < waypoints.length && waypoints[legIndex + 2].modeFromPrev === mode
      ? fmtCoord(waypoints[legIndex + 2])
      : '_';

  return `v5|${prev}|${fmtCoord(from)}->${fmtCoord(to)}|${next}|${mode}|${sport}${formatPrefsSuffix(prefs)}`;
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
  if (leg.coords.length < 2) return true;
  const startPt = leg.coords[0];
  const endPt = leg.coords[leg.coords.length - 1];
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
  // Walk back at least ~15m to get a stable exit heading rather than noisy 1m jitter
  for (let i = coords.length - 2; i >= 0; i--) {
    const pt = coords[i];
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

  if (clean.length === 1) {
    return coords.map(([lng, lat]) => [lng, lat, clean[0]]);
  }

  // Cumulative haversine distances along shape vertices
  const cumDists: number[] = new Array(coords.length);
  cumDists[0] = 0;
  for (let i = 1; i < coords.length; i++) {
    cumDists[i] =
      cumDists[i - 1] +
      haversineMeters(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
  }
  const shapeTotal = cumDists[coords.length - 1];
  const effectiveLen = legLengthMeters > 0 ? legLengthMeters : shapeTotal;
  const distScale = shapeTotal > 0 && effectiveLen > 0 ? effectiveLen / shapeTotal : 1;
  const step = Math.max(1, intervalMeters);
  const lastIdx = clean.length - 1;

  const out: [number, number, number][] = new Array(coords.length);
  for (let i = 0; i < coords.length; i++) {
    const d = Math.min(cumDists[i] * distScale, effectiveLen);
    const exactSample = d / step;
    const lo = Math.max(0, Math.min(lastIdx, Math.floor(exactSample)));
    const hi = Math.max(0, Math.min(lastIdx, lo + 1));

    if (lo === hi) {
      out[i] = [coords[i][0], coords[i][1], clean[lo]];
    } else {
      const d0 = Math.min(lo * step, effectiveLen);
      const d1 = Math.min(hi * step, effectiveLen);
      const span = d1 - d0;
      const t = span > 1e-6 ? Math.max(0, Math.min(1, (d - d0) / span)) : 0;
      out[i] = [coords[i][0], coords[i][1], clean[lo] + (clean[hi] - clean[lo]) * t];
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
    const loc: ValhallaLocation = {
      lon: wp.lng,
      lat: wp.lat,
      type: isEnd ? 'break' : 'break_through',
    };
    if (allowLowReachability) {
      loc.minimum_reachability = 0;
    }
    if (idx === 0 && typeof initialHeading === 'number') {
      loc.heading = initialHeading;
      loc.heading_tolerance = 60;
    }
    return loc;
  });

  const preferLaneways = Boolean(prefs?.preferLaneways);
  const preferHills = Boolean(prefs?.preferHills);

  if (sport === 'bike') {
    const isTrailPopular = mode === 'trail';
    return {
      locations,
      costing: 'bicycle',
      costing_options: {
        bicycle: {
          bicycle_type: isTrailPopular || preferLaneways ? 'Mountain' : 'Road',
          use_roads: preferLaneways ? 0.08 : isTrailPopular ? 0.14 : 0.78,
          use_tracks: preferLaneways ? 0.9 : isTrailPopular ? 0.7 : 0.15,
          use_hills: preferHills ? 1.0 : isTrailPopular ? 0.45 : 0.6,
          avoid_bad_surfaces: preferLaneways ? 0.1 : isTrailPopular ? 0.05 : 0.65,
          shortest: mode === 'direct' && !preferLaneways,
        },
      },
      elevation_interval: ELEVATION_INTERVAL_METERS,
      units: 'kilometers',
      directions_options: { units: 'kilometers' },
    };
  }

  const isTrailPopular = mode === 'trail';
  return {
    locations,
    costing: 'pedestrian',
    costing_options: {
      pedestrian: {
        walking_speed: 6.5,
        walkway_factor: preferLaneways ? 0.3 : isTrailPopular ? 0.5 : 1.0,
        sidewalk_factor: preferLaneways ? 1.35 : isTrailPopular ? 0.85 : 1.0,
        use_tracks: preferLaneways || isTrailPopular ? 1.0 : 0.4,
        max_hiking_difficulty: preferLaneways || isTrailPopular ? 6 : 3,
        step_penalty: 0,
        service_penalty: 0,
        service_factor: preferLaneways ? 0.45 : 1.0,
        driveway_factor: preferLaneways ? 0.8 : 1.0,
        alley_factor: preferLaneways ? 0.2 : 1.0,
        use_hills: preferHills ? 1.0 : 0.5,
        shortest: mode === 'direct' && !preferLaneways,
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
      if (proxyRes.status === 404 || proxyRes.status === 405) {
        serverProxyUnavailable = true;
      } else {
        const headerProv = proxyRes.headers.get('X-Wayline-Provider');
        const provider =
          headerProv === 'public-valhalla' ? 'public-valhalla' : 'stadia-valhalla';
        return { res: proxyRes, provider };
      }
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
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
    sampleIndices.push(i);
    samplePts.push(coords[i]);
  }
  if (sampleIndices[sampleIndices.length - 1] !== coords.length - 1) {
    sampleIndices.push(coords.length - 1);
    samplePts.push(coords[coords.length - 1]);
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
    out[idx] = [coords[idx][0], coords[idx][1], cleanSample[s]];
    if (s > 0) {
      const prevIdx = sampleIndices[s - 1];
      const span = idx - prevIdx;
      const h0 = cleanSample[s - 1];
      const h1 = cleanSample[s];
      for (let k = prevIdx + 1; k < idx; k++) {
        const t = (k - prevIdx) / span;
        out[k] = [coords[k][0], coords[k][1], h0 + (h1 - h0) * t];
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
    const maneuvers: RouteManeuver[] = (leg.maneuvers ?? [])
      .filter((m) => m.instruction && coords[m.begin_shape_index])
      .map((m) => {
        const pt = coords[m.begin_shape_index];
        return {
          lng: pt[0],
          lat: pt[1],
          instruction: m.instruction,
          type: m.type,
        };
      });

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
    if (coords.length < 2) throw new RoutingError('unroutable', 'Mapbox returned empty route');
    const maneuvers: RouteManeuver[] = (leg.steps ?? [])
      .filter((s) => s.maneuver?.instruction && s.maneuver.location)
      .map((s) => ({
        lng: s.maneuver!.location[0],
        lat: s.maneuver!.location[1],
        instruction: s.maneuver!.instruction,
        type: 1,
      }));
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
        coords.push(stepCoords[i]);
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
    if (!rawLegs[i].coordsWithEle) {
      needsEleIndices.push(i);
    }
  }

  // If every leg already has inline elevation from Valhalla (`elevation_interval`), skip /api/elevation!
  if (needsEleIndices.length === 0) {
    const displaySegments: RouteSegment[] = [];
    const syncSegments: RouteSegment[] = [];
    for (let i = 0; i < rawLegs.length; i++) {
      const leg = rawLegs[i];
      const { from, to } = fromToPairs[i];
      const seg = buildFinalSegment(
        from,
        to,
        contextKeys[i],
        modes[i],
        sport,
        leg.coordsWithEle!,
        leg.distanceMeters,
        leg.durationSeconds,
        provider,
        leg.maneuvers
      );
      signal?.throwIfAborted();
      const committed = commitLocalSegment(seg, endpointKeys[i], contextKeys[i]);
      displaySegments.push(committed.displaySegment);
      syncSegments.push(committed.syncSegment);
    }
    return { displaySegments, syncSegments };
  }

  // Phase 1c: Draw snapped geometry immediately with elevationPending while fallback elevation fetches
  if (onGeometryReady) {
    const pendingPreview = rawLegs.map((leg, i) => {
      const { from, to } = fromToPairs[i];
      if (leg.coordsWithEle) {
        return buildFinalSegment(
          from,
          to,
          contextKeys[i],
          modes[i],
          sport,
          leg.coordsWithEle,
          leg.distanceMeters,
          leg.durationSeconds,
          provider,
          leg.maneuvers
        );
      }
      return buildPendingSegment(
        from,
        to,
        contextKeys[i],
        modes[i],
        sport,
        leg.coords,
        leg.distanceMeters,
        leg.durationSeconds,
        provider,
        leg.maneuvers
      );
    });
    onGeometryReady(pendingPreview);
  }

  // Batch all legs that need fallback elevation into one /api/elevation call
  const combined: [number, number][] = [];
  const spans: Array<{ legIdx: number; start: number; count: number }> = [];
  for (const legIdx of needsEleIndices) {
    const leg = rawLegs[legIdx];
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
    const { from, to } = fromToPairs[i];
    const coordsWithEle = leg.coordsWithEle ?? eleByLegIdx.get(i)!;
    const seg = buildFinalSegment(
      from,
      to,
      contextKeys[i],
      modes[i],
      sport,
      coordsWithEle,
      leg.distanceMeters,
      leg.durationSeconds,
      provider,
      leg.maneuvers
    );
    signal?.throwIfAborted();
    const committed = commitLocalSegment(seg, endpointKeys[i], contextKeys[i]);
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
    onGeometryReady ? (segs) => onGeometryReady(segs[0]) : undefined
  );
  return {
    displaySegment: res.displaySegments[0],
    syncSegment: res.syncSegments[0],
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
      const res = await routeSingleLeg(
        runWaypoints[i],
        runWaypoints[i + 1],
        mode,
        sport,
        contextKeys[i],
        endpointKeys[i],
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
      if (isLegOverSnapped(runWaypoints[i], runWaypoints[i + 1], rawLegs[i])) {
        failingIndices.push(i);
      } else {
        passingIndices.push(i);
      }
    }

    const displayOut: (RouteSegment | null)[] = new Array(legCount).fill(null);
    const syncOut: (RouteSegment | null)[] = new Array(legCount).fill(null);

    if (passingIndices.length > 0) {
      const passResult = await finalizeRawLegs(
        passingIndices.map((idx) => rawLegs[idx]),
        passingIndices.map((idx) => ({ from: runWaypoints[idx], to: runWaypoints[idx + 1] })),
        passingIndices.map((idx) => contextKeys[idx]),
        passingIndices.map((idx) => endpointKeys[idx]),
        passingIndices.map(() => mode),
        sport,
        provider,
        keys,
        signal,
        onGeometryReady
          ? (pendingPass) => {
              const snapshot = [...displayOut];
              passingIndices.forEach((legIdx, p) => {
                snapshot[legIdx] = pendingPass[p];
              });
              onGeometryReady(snapshot);
            }
          : undefined
      );
      signal?.throwIfAborted();
      passingIndices.forEach((legIdx, p) => {
        displayOut[legIdx] = passResult.displaySegments[p];
        syncOut[legIdx] = passResult.syncSegments[p];
      });
      if (failingIndices.length > 0 && onGeometryReady) {
        onGeometryReady([...displayOut]);
      }
    }

    // Re-route only the over-snapped legs individually
    for (const idx of failingIndices) {
      const prevSeg = idx > 0 ? displayOut[idx - 1] : null;
      const heading = idx === 0 ? initialHeading : getExitBearing(prevSeg);
      const res = await routeSingleLeg(
        runWaypoints[idx],
        runWaypoints[idx + 1],
        mode,
        sport,
        contextKeys[idx],
        endpointKeys[idx],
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
    const res = await routeSingleLeg(
      runWaypoints[i],
      runWaypoints[i + 1],
      mode,
      sport,
      contextKeys[i],
      endpointKeys[i],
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
    out.push(buildPlaceholderSegment(from, to, sport, expectedKeys[i]));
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

    const mode = waypoints[i + 1].modeFromPrev;
    let end = i;
    while (
      end + 1 < legCount &&
      statuses[end + 1] !== 'fresh' &&
      waypoints[end + 2].modeFromPrev === mode &&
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
      resolved[i + k] = displaySegments[k];
      statuses[i + k] = 'fresh';
      newlyComputed.push(syncSegments[k]);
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
