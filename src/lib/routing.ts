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

const segmentCache = new Map<string, RouteSegment>();
const inFlightRequests = new Map<string, Promise<RouteSegment>>();

const MAX_VALHALLA_LEGS_PER_RUN = 18;
const MAX_MAPBOX_LEGS_PER_RUN = 20;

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
 * Provider-agnostic canonical key for a leg so all peers in a room share
 * the exact same cached segment regardless of individual API keys.
 * Includes adjacent continuity neighbors for non-manual legs so moving an
 * adjacent waypoint cleanly invalidates break_through heading transitions.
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
    return `v4|${fmtCoord(from)}->${fmtCoord(to)}|manual|${sport}`;
  }

  // Only include prev/next neighbor coords when they belong to the same continuous non-manual run
  const prev =
    legIndex > 0 && from.modeFromPrev === mode ? fmtCoord(waypoints[legIndex - 1]) : '_';
  const next =
    legIndex + 2 < waypoints.length && waypoints[legIndex + 2].modeFromPrev === mode
      ? fmtCoord(waypoints[legIndex + 2])
      : '_';

  return `v4|${prev}|${fmtCoord(from)}->${fmtCoord(to)}|${next}|${mode}|${sport}${formatPrefsSuffix(prefs)}`;
}

export function buildSegmentKey(
  from: Waypoint,
  to: Waypoint,
  mode: RoutingMode,
  sport: Sport,
  prefs?: RoutingPreferences
): string {
  return `v4|_|${fmtCoord(from)}->${fmtCoord(to)}|_|${mode}|${sport}${mode === 'manual' ? '' : formatPrefsSuffix(prefs)}`;
}

const MAX_SNAP_DRIFT_METERS = 75;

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

function getExitBearing(segment?: RouteSegment): number | undefined {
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
      // break_through preserves travel direction across intermediate waypoints
      // (eliminating mid-trail U-turns) while still emitting distinct trip.legs[].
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
      units: 'kilometers',
      directions_options: { units: 'kilometers' },
    };
  }

  // Running / Pedestrian — enable full hiking/singletrack difficulty so mountain & park trails snap.
  // When preferLaneways is enabled, heavily reward alleys, PAWs, cut-through footpaths, and service lanes
  // while mildly penalizing ordinary roadside sidewalks so Valhalla ducks through neighborhood passages.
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
      if (proxyRes.status === 404 || proxyRes.status === 405) {
        // Local vite dev without Vercel Functions
        serverProxyUnavailable = true;
      } else {
        const headerProv = proxyRes.headers.get('X-Wayline-Provider');
        const provider =
          headerProv === 'public-valhalla' ? 'public-valhalla' : 'stadia-valhalla';
        return { res: proxyRes, provider };
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      // Network/dev fallback
    }
  }

  const useStadia = useDirectStadia && Boolean(keys.stadiaApiKey);
  const endpoint = useStadia
    ? `${directStadiaUrl}?api_key=${encodeURIComponent(keys.stadiaApiKey)}`
    : directPublicUrl;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
    signal,
  });
  return { res, provider: useStadia ? 'stadia-valhalla' : 'public-valhalla' };
}

export async function fetchElevations(
  coords: [number, number][],
  keys: ApiKeysConfig,
  signal?: AbortSignal
): Promise<[number, number, number][]> {
  if (coords.length === 0) return [];

  // Sample down if path is very dense, then linearly interpolate back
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

  try {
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

    if (!res.ok) throw new Error(`Elevation HTTP ${res.status}`);
    const data = (await res.json()) as { height?: (number | null)[] };
    const heights = data.height;
    if (!Array.isArray(heights) || heights.length !== samplePts.length) {
      throw new Error('Unexpected elevation payload');
    }

    // Fill nulls and interpolate back to full coordinate array
    const cleanSample: number[] = heights.map((h, i) => {
      if (typeof h === 'number' && Number.isFinite(h)) return h;
      const prev = heights.slice(0, i).reverse().find((v) => typeof v === 'number');
      return typeof prev === 'number' ? prev : 0;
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
  } catch {
    return coords.map(([lng, lat]) => [lng, lat, 0]);
  }
}

interface RawRoutedLeg {
  coords: [number, number][];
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

  if (!res.ok) {
    throw new Error(`Valhalla HTTP ${res.status}`);
  }

  const data = (await res.json()) as {
    trip?: {
      legs?: Array<{
        shape: string;
        summary: { length: number; time: number };
        maneuvers?: Array<{
          instruction: string;
          type: number;
          begin_shape_index: number;
        }>;
      }>;
    };
  };

  const legs = data.trip?.legs;
  const expectedLegs = runWaypoints.length - 1;
  if (!legs || legs.length !== expectedLegs) {
    throw new Error(`Valhalla returned ${legs?.length ?? 0} legs, expected ${expectedLegs}`);
  }

  const parsedLegs = legs.map((leg) => {
    if (!leg.shape) throw new Error('Valhalla returned empty leg');
    const coords = decodePolyline(leg.shape, 6);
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
    return {
      coords,
      distanceMeters: Math.round((leg.summary?.length ?? 0) * 1000),
      durationSeconds: Math.round(leg.summary?.time ?? 0),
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
  const profile = sport === 'bike' ? 'cycling' : 'walking';
  const coordStr = runWaypoints.map((w) => `${w.lng},${w.lat}`).join(';');
  const url =
    `https://api.mapbox.com/directions/v5/mapbox/${profile}/${coordStr}` +
    `?geometries=geojson&overview=full&steps=true&continue_straight=true&access_token=${encodeURIComponent(mapboxToken)}`;

  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Mapbox Directions HTTP ${res.status}`);

  const data = (await res.json()) as {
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

  const route = data.routes?.[0];
  const expectedLegs = runWaypoints.length - 1;
  if (!route?.legs || route.legs.length !== expectedLegs) {
    throw new Error('Mapbox returned unexpected leg count');
  }

  // Single-leg shortcut uses full overview geometry directly
  if (expectedLegs === 1) {
    const leg = route.legs[0];
    const coords = route.geometry?.coordinates ?? [];
    if (coords.length < 2) throw new Error('Mapbox returned empty route');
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
    for (const step of leg.steps ?? []) {
      const stepCoords = step.geometry?.coordinates ?? [];
      for (let i = 0; i < stepCoords.length; i++) {
        if (coords.length > 0 && i === 0) {
          const last = coords[coords.length - 1];
          if (last[0] === stepCoords[0][0] && last[1] === stepCoords[0][1]) continue;
        }
        coords.push(stepCoords[i]);
      }
    }
    if (coords.length < 2) throw new Error('Mapbox returned empty leg geometry');
    const maneuvers: RouteManeuver[] = (leg.steps ?? [])
      .filter((s) => s.maneuver?.instruction && s.maneuver.location)
      .map((s) => ({
        lng: s.maneuver!.location[0],
        lat: s.maneuver!.location[1],
        instruction: s.maneuver!.instruction,
        type: 1,
      }));
    return {
      coords,
      distanceMeters: Math.round(leg.distance),
      durationSeconds: Math.round(leg.duration),
      maneuvers,
    };
  });
}

function storeLocalSegment(segment: RouteSegment): void {
  if (segmentCache.size > 500) {
    const oldest = segmentCache.keys().next().value;
    if (oldest) segmentCache.delete(oldest);
  }
  segmentCache.set(segment.key, segment);
}

/**
 * Hydrate elevation in a single batched API call across multiple consecutive legs.
 */
async function attachBatchedElevations(
  rawLegs: RawRoutedLeg[],
  runWaypoints: Waypoint[],
  legKeys: string[],
  mode: RoutingMode,
  sport: Sport,
  provider: RouteSegment['provider'],
  keys: ApiKeysConfig,
  signal?: AbortSignal
): Promise<RouteSegment[]> {
  // Concatenate all leg coordinates into one elevation query, tracking slice offsets
  const flatCoords: [number, number][] = [];
  const spans: Array<{ start: number; length: number }> = [];
  for (const leg of rawLegs) {
    spans.push({ start: flatCoords.length, length: leg.coords.length });
    for (const pt of leg.coords) flatCoords.push(pt);
  }

  const elevated = await fetchElevations(flatCoords, keys, signal);

  return rawLegs.map((leg, i) => {
    const from = runWaypoints[i];
    const to = runWaypoints[i + 1];
    const span = spans[i];
    const coordsWithEle = elevated.slice(span.start, span.start + span.length);
    const { ascent, descent } = computeElevationGainLoss(coordsWithEle);
    const durationSeconds =
      leg.durationSeconds > 0
        ? leg.durationSeconds
        : estimateMovingTimeSeconds(leg.distanceMeters, ascent, sport);

    const segment: RouteSegment = {
      key: legKeys[i],
      fromId: from.id,
      toId: to.id,
      mode,
      sport,
      coords: coordsWithEle,
      distanceMeters: leg.distanceMeters,
      ascentMeters: ascent,
      descentMeters: descent,
      durationSeconds,
      provider,
      maneuvers: leg.maneuvers,
    };
    storeLocalSegment(segment);
    return segment;
  });
}

async function routeSingleLeg(
  from: Waypoint,
  to: Waypoint,
  mode: RoutingMode,
  sport: Sport,
  key: string,
  keys: ApiKeysConfig,
  initialHeading?: number,
  signal?: AbortSignal,
  prefs?: RoutingPreferences
): Promise<RouteSegment> {
  const cached = segmentCache.get(key);
  if (cached) return cached;

  const pending = inFlightRequests.get(key);
  if (pending) return pending;

  const task = (async (): Promise<RouteSegment> => {
    let rawCoords: [number, number][] = [];
    let distanceMeters = 0;
    let durationSeconds = 0;
    let maneuvers: RouteManeuver[] = [];
    let provider: RouteSegment['provider'] = 'manual';
    let effectiveMode: RoutingMode = mode;

    const acceptLegIfSnapped = (
      leg: RawRoutedLeg | undefined,
      prov: RouteSegment['provider']
    ): boolean => {
      if (!leg || isLegOverSnapped(from, to, leg)) return false;
      rawCoords = leg.coords;
      distanceMeters = leg.distanceMeters;
      durationSeconds = leg.durationSeconds;
      maneuvers = leg.maneuvers;
      provider = prov;
      return true;
    };

    const tryValhallaLeg = async (useStadia: boolean): Promise<boolean> => {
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
      ).catch(() => null);
      if (first && acceptLegIfSnapped(first.legs[0], first.provider)) return true;

      // Retry with minimum_reachability=0 so small park/singletrack trail islands can still snap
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
      ).catch(() => null);
      return Boolean(island && acceptLegIfSnapped(island.legs[0], island.provider));
    };

    if (mode === 'manual') {
      rawCoords = interpolateLine([from.lng, from.lat], [to.lng, to.lat]);
      distanceMeters = Math.round(haversineMeters(from.lng, from.lat, to.lng, to.lat));
      provider = 'manual';
    } else {
      // Always prefer Valhalla (/api/route -> Stadia/FOSSGIS) for trail-aware costing
      let ok = await tryValhallaLeg(true);
      if (!ok && serverProxyUnavailable && keys.stadiaApiKey) {
        ok = await tryValhallaLeg(false);
      }
      if (!ok && keys.mapboxToken) {
        const mb = await routeRunWithMapbox([from, to], sport, keys.mapboxToken, signal).catch(
          () => null
        );
        ok = acceptLegIfSnapped(mb?.[0], 'mapbox');
      }
      if (!ok) effectiveMode = 'manual';
    }

    // If OSM has no connected road/trail near one of the clicks, bridge straight with a dashed leg
    // instead of silently dead-ending hundreds of meters away on a street.
    if (rawCoords.length < 2) {
      rawCoords = interpolateLine([from.lng, from.lat], [to.lng, to.lat]);
      distanceMeters = Math.round(haversineMeters(from.lng, from.lat, to.lng, to.lat));
      provider = 'manual';
      effectiveMode = 'manual';
    }

    const coordsWithEle = await fetchElevations(rawCoords, keys, signal);
    const { ascent, descent } = computeElevationGainLoss(coordsWithEle);

    if (durationSeconds <= 0) {
      durationSeconds = estimateMovingTimeSeconds(distanceMeters, ascent, sport);
    }

    const segment: RouteSegment = {
      key,
      fromId: from.id,
      toId: to.id,
      mode: effectiveMode,
      sport,
      coords: coordsWithEle,
      distanceMeters,
      ascentMeters: ascent,
      descentMeters: descent,
      durationSeconds,
      provider,
      maneuvers,
    };

    storeLocalSegment(segment);
    return segment;
  })();

  inFlightRequests.set(key, task);
  try {
    return await task;
  } finally {
    inFlightRequests.delete(key);
  }
}

async function routeContiguousRun(
  runWaypoints: Waypoint[],
  legKeys: string[],
  mode: RoutingMode,
  sport: Sport,
  keys: ApiKeysConfig,
  initialHeading?: number,
  signal?: AbortSignal,
  prefs?: RoutingPreferences
): Promise<RouteSegment[]> {
  const legCount = runWaypoints.length - 1;
  if (legCount === 1 || mode === 'manual') {
    const out: RouteSegment[] = [];
    for (let i = 0; i < legCount; i++) {
      out.push(
        await routeSingleLeg(
          runWaypoints[i],
          runWaypoints[i + 1],
          mode,
          sport,
          legKeys[i],
          keys,
          i === 0 ? initialHeading : undefined,
          signal,
          prefs
        )
      );
    }
    return out;
  }

  // Try multi-waypoint routing with break_through (Valhalla) to maintain smooth travel
  // direction across intermediate waypoints without U-turns.
  const tryValhalla = async (useStadia: boolean): Promise<RouteSegment[] | null> => {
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
      // If any leg over-snapped (>75m off click), fall back to per-leg routing so only
      // the unmapped/off-trail leg bridges straight while connected legs stay snapped.
      const anyOverSnapped = rawLegs.some((leg, idx) =>
        isLegOverSnapped(runWaypoints[idx], runWaypoints[idx + 1], leg)
      );
      if (anyOverSnapped) return null;

      return await attachBatchedElevations(
        rawLegs,
        runWaypoints,
        legKeys,
        mode,
        sport,
        provider,
        keys,
        signal
      );
    } catch {
      return null;
    }
  };

  const primary =
    (await tryValhalla(true)) ??
    (serverProxyUnavailable && keys.stadiaApiKey ? await tryValhalla(false) : null);
  if (primary) return primary;

  if (keys.mapboxToken) {
    try {
      const rawLegs = await routeRunWithMapbox(runWaypoints, sport, keys.mapboxToken, signal);
      const anyOverSnapped = rawLegs.some((leg, idx) =>
        isLegOverSnapped(runWaypoints[idx], runWaypoints[idx + 1], leg)
      );
      if (!anyOverSnapped) {
        return await attachBatchedElevations(
          rawLegs,
          runWaypoints,
          legKeys,
          mode,
          sport,
          'mapbox',
          keys,
          signal
        );
      }
    } catch {
      // Fall through to per-leg routing
    }
  }

  // Graceful per-leg fallback if one off-road waypoint prevents multi-leg snapping
  const fallbackSegments: RouteSegment[] = [];
  let prevHeading = initialHeading;
  for (let i = 0; i < legCount; i++) {
    const seg = await routeSingleLeg(
      runWaypoints[i],
      runWaypoints[i + 1],
      mode,
      sport,
      legKeys[i],
      keys,
      prevHeading,
      signal,
      prefs
    );
    fallbackSegments.push(seg);
    prevHeading = getExitBearing(seg);
  }
  return fallbackSegments;
}

export interface RouteWaypointsResult {
  segments: RouteSegment[];
  newlyComputed: RouteSegment[];
  expectedKeys: string[];
}

/**
 * Inspects shared Liveblocks cache + local cache synchronously to see which legs
 * are already available without waiting for network routing.
 */
export function getImmediateSegments(
  waypoints: Waypoint[],
  sport: Sport,
  sharedCache?: Record<string, RouteSegment>,
  prefs?: RoutingPreferences
): { segments: (RouteSegment | null)[]; allCached: boolean; expectedKeys: string[] } {
  const legCount = Math.max(0, waypoints.length - 1);
  const segments: (RouteSegment | null)[] = new Array(legCount);
  const expectedKeys: string[] = new Array(legCount);
  let allCached = true;

  for (let i = 0; i < legCount; i++) {
    const key = buildLegKey(waypoints, i, sport, prefs);
    expectedKeys[i] = key;
    const hit = sharedCache?.[key] ?? segmentCache.get(key) ?? null;
    if (hit) {
      storeLocalSegment(hit);
      segments[i] = hit;
    } else {
      segments[i] = null;
      allCached = false;
    }
  }

  return { segments, allCached, expectedKeys };
}

/**
 * Builds an instant zero-latency preview list by preserving all cached snapped legs
 * and bridging only the newly added/moved legs with temporary dashed segments while
 * network routing runs in the background.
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
    const dist = haversineMeters(from.lng, from.lat, to.lng, to.lat);
    out.push({
      key: `pending:${expectedKeys[i]}`,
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
    });
  }
  return out;
}

/**
 * Routes an ordered list of waypoints cleanly:
 * - Reuses shared Liveblocks + local cached legs wherever endpoints & continuity are unchanged
 * - Batches contiguous dirty non-manual legs into break_through Valhalla (or continue_straight
 *   Mapbox) requests so mid-route waypoints flow smoothly without U-turns
 * - Carries exit bearing from preceding cached legs into adjacent dirty runs
 */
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
  const { segments: resolved, allCached, expectedKeys } = getImmediateSegments(
    waypoints,
    sport,
    options?.sharedCache,
    options?.prefs
  );

  if (allCached) {
    return {
      segments: resolved as RouteSegment[],
      newlyComputed: [],
      expectedKeys,
    };
  }

  const legCount = waypoints.length - 1;
  const newlyComputed: RouteSegment[] = [];
  const maxChunk =
    !keys.stadiaApiKey && keys.mapboxToken
      ? MAX_MAPBOX_LEGS_PER_RUN
      : MAX_VALHALLA_LEGS_PER_RUN;

  // Group consecutive missing legs of the same routing mode into chunks
  let i = 0;
  while (i < legCount) {
    if (resolved[i]) {
      i++;
      continue;
    }

    const mode = waypoints[i + 1].modeFromPrev;
    let end = i;
    while (
      end + 1 < legCount &&
      !resolved[end + 1] &&
      waypoints[end + 2].modeFromPrev === mode &&
      end + 1 - i + 1 <= maxChunk
    ) {
      end++;
    }

    const runWaypoints = waypoints.slice(i, end + 2);
    const runKeys = expectedKeys.slice(i, end + 1);

    // Carry exit bearing from the immediately preceding leg if it shares the same non-manual mode
    const prevLeg = i > 0 ? resolved[i - 1] : null;
    const initialHeading =
      mode !== 'manual' && prevLeg && prevLeg.mode === mode
        ? getExitBearing(prevLeg)
        : undefined;

    const computed = await routeContiguousRun(
      runWaypoints,
      runKeys,
      mode,
      sport,
      keys,
      initialHeading,
      options?.signal,
      options?.prefs
    );

    for (let k = 0; k < computed.length; k++) {
      resolved[i + k] = computed[k];
      newlyComputed.push(computed[k]);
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
  const key = buildSegmentKey(from, to, mode, sport, prefs);
  return routeSingleLeg(from, to, mode, sport, key, keys, undefined, signal, prefs);
}

export function getCachedSegment(
  from: Waypoint,
  to: Waypoint,
  mode: RoutingMode,
  sport: Sport,
  prefs?: RoutingPreferences
): RouteSegment | undefined {
  const key = buildSegmentKey(from, to, mode, sport, prefs);
  return segmentCache.get(key);
}
