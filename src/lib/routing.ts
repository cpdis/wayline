import type {
  ApiKeysConfig,
  RouteManeuver,
  RouteSegment,
  RoutingMode,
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

/**
 * Provider-agnostic canonical key for a leg so all peers in a room share
 * the exact same cached segment regardless of individual API keys.
 * Includes adjacent continuity neighbors for non-manual legs so moving an
 * adjacent waypoint cleanly invalidates break_through heading transitions.
 */
export function buildLegKey(waypoints: Waypoint[], legIndex: number, sport: Sport): string {
  const from = waypoints[legIndex];
  const to = waypoints[legIndex + 1];
  const mode = to.modeFromPrev;

  if (mode === 'manual') {
    return `v2|${from.id}:${fmtCoord(from)}->${to.id}:${fmtCoord(to)}|manual|${sport}`;
  }

  // Only include prev/next neighbor coords when they belong to the same continuous non-manual run
  const prev =
    legIndex > 0 && from.modeFromPrev === mode ? fmtCoord(waypoints[legIndex - 1]) : '_';
  const next =
    legIndex + 2 < waypoints.length && waypoints[legIndex + 2].modeFromPrev === mode
      ? fmtCoord(waypoints[legIndex + 2])
      : '_';

  return `v2|${prev}|${from.id}:${fmtCoord(from)}->${to.id}:${fmtCoord(to)}|${next}|${mode}|${sport}`;
}

export function buildSegmentKey(
  from: Waypoint,
  to: Waypoint,
  mode: RoutingMode,
  sport: Sport
): string {
  return `v2|_|${from.id}:${fmtCoord(from)}->${to.id}:${fmtCoord(to)}|_|${mode}|${sport}`;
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
};

function buildValhallaRunPayload(
  runWaypoints: Waypoint[],
  mode: RoutingMode,
  sport: Sport,
  initialHeading?: number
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
    if (idx === 0 && typeof initialHeading === 'number') {
      loc.heading = initialHeading;
      loc.heading_tolerance = 60;
    }
    return loc;
  });

  if (sport === 'bike') {
    const isTrailPopular = mode === 'trail';
    return {
      locations,
      costing: 'bicycle',
      costing_options: {
        bicycle: {
          bicycle_type: isTrailPopular ? 'Hybrid' : 'Road',
          use_roads: isTrailPopular ? 0.18 : 0.78,
          use_hills: isTrailPopular ? 0.45 : 0.6,
          avoid_bad_surfaces: isTrailPopular ? 0.2 : 0.65,
          shortest: mode === 'direct',
        },
      },
      units: 'kilometers',
      directions_options: { units: 'kilometers' },
    };
  }

  // Running / Pedestrian
  const isTrailPopular = mode === 'trail';
  return {
    locations,
    costing: 'pedestrian',
    costing_options: {
      pedestrian: {
        walking_speed: 6.5,
        walkway_factor: isTrailPopular ? 0.65 : 1.0,
        sidewalk_factor: isTrailPopular ? 0.85 : 1.0,
        use_tracks: isTrailPopular ? 0.85 : 0.3,
        use_hills: 0.5,
        shortest: mode === 'direct',
      },
    },
    units: 'kilometers',
    directions_options: { units: 'kilometers' },
  };
}

async function fetchElevations(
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
  const endpoint = keys.stadiaApiKey
    ? `https://api.stadiamaps.com/elevation/v1?api_key=${encodeURIComponent(keys.stadiaApiKey)}`
    : 'https://valhalla1.openstreetmap.de/height';

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        encoded_polyline: encoded,
        shape_format: 'polyline6',
        range: false,
      }),
      signal,
    });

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
  signal?: AbortSignal
): Promise<RawRoutedLeg[]> {
  const endpoint = useStadia
    ? `https://api.stadiamaps.com/route/v1?api_key=${encodeURIComponent(keys.stadiaApiKey)}`
    : 'https://valhalla1.openstreetmap.de/route';

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildValhallaRunPayload(runWaypoints, mode, sport, initialHeading)),
    signal,
  });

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

  return legs.map((leg) => {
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
  signal?: AbortSignal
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

    if (mode === 'manual') {
      rawCoords = interpolateLine([from.lng, from.lat], [to.lng, to.lat]);
      distanceMeters = Math.round(haversineMeters(from.lng, from.lat, to.lng, to.lat));
      provider = 'manual';
    } else if (keys.stadiaApiKey) {
      try {
        const [leg] = await routeRunWithValhalla(
          [from, to],
          mode,
          sport,
          keys,
          true,
          initialHeading,
          signal
        );
        rawCoords = leg.coords;
        distanceMeters = leg.distanceMeters;
        durationSeconds = leg.durationSeconds;
        maneuvers = leg.maneuvers;
        provider = 'stadia-valhalla';
      } catch {
        const legs = await routeRunWithValhalla(
          [from, to],
          mode,
          sport,
          keys,
          false,
          initialHeading,
          signal
        ).catch(() => null);
        if (legs?.[0]) {
          rawCoords = legs[0].coords;
          distanceMeters = legs[0].distanceMeters;
          durationSeconds = legs[0].durationSeconds;
          maneuvers = legs[0].maneuvers;
          provider = 'public-valhalla';
        }
      }
    } else if (keys.mapboxToken) {
      try {
        const [leg] = await routeRunWithMapbox([from, to], sport, keys.mapboxToken, signal);
        rawCoords = leg.coords;
        distanceMeters = leg.distanceMeters;
        durationSeconds = leg.durationSeconds;
        maneuvers = leg.maneuvers;
        provider = 'mapbox';
      } catch {
        const legs = await routeRunWithValhalla(
          [from, to],
          mode,
          sport,
          keys,
          false,
          initialHeading,
          signal
        ).catch(() => null);
        if (legs?.[0]) {
          rawCoords = legs[0].coords;
          distanceMeters = legs[0].distanceMeters;
          durationSeconds = legs[0].durationSeconds;
          maneuvers = legs[0].maneuvers;
          provider = 'public-valhalla';
        }
      }
    } else {
      try {
        const [leg] = await routeRunWithValhalla(
          [from, to],
          mode,
          sport,
          keys,
          false,
          initialHeading,
          signal
        );
        rawCoords = leg.coords;
        distanceMeters = leg.distanceMeters;
        durationSeconds = leg.durationSeconds;
        maneuvers = leg.maneuvers;
        provider = 'public-valhalla';
      } catch {
        // Offline or rate-limited fallback
      }
    }

    if (rawCoords.length < 2) {
      rawCoords = interpolateLine([from.lng, from.lat], [to.lng, to.lat]);
      distanceMeters = Math.round(haversineMeters(from.lng, from.lat, to.lng, to.lat));
      provider = 'manual';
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
      mode,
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
  signal?: AbortSignal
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
          signal
        )
      );
    }
    return out;
  }

  // Try multi-waypoint routing with break_through (Valhalla) or continue_straight (Mapbox)
  // to maintain smooth travel direction across intermediate waypoints without U-turns.
  const tryValhalla = async (useStadia: boolean): Promise<RouteSegment[] | null> => {
    try {
      const rawLegs = await routeRunWithValhalla(
        runWaypoints,
        mode,
        sport,
        keys,
        useStadia,
        initialHeading,
        signal
      );
      return await attachBatchedElevations(
        rawLegs,
        runWaypoints,
        legKeys,
        mode,
        sport,
        useStadia ? 'stadia-valhalla' : 'public-valhalla',
        keys,
        signal
      );
    } catch {
      return null;
    }
  };

  if (keys.stadiaApiKey) {
    const res = (await tryValhalla(true)) ?? (await tryValhalla(false));
    if (res) return res;
  } else if (keys.mapboxToken) {
    try {
      const rawLegs = await routeRunWithMapbox(runWaypoints, sport, keys.mapboxToken, signal);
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
    } catch {
      const fallback = await tryValhalla(false);
      if (fallback) return fallback;
    }
  } else {
    const res = await tryValhalla(false);
    if (res) return res;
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
      signal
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
  sharedCache?: Record<string, RouteSegment>
): { segments: (RouteSegment | null)[]; allCached: boolean; expectedKeys: string[] } {
  const legCount = Math.max(0, waypoints.length - 1);
  const segments: (RouteSegment | null)[] = new Array(legCount);
  const expectedKeys: string[] = new Array(legCount);
  let allCached = true;

  for (let i = 0; i < legCount; i++) {
    const key = buildLegKey(waypoints, i, sport);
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
  }
): Promise<RouteWaypointsResult> {
  const { segments: resolved, allCached, expectedKeys } = getImmediateSegments(
    waypoints,
    sport,
    options?.sharedCache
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
      options?.signal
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
  signal?: AbortSignal
): Promise<RouteSegment> {
  const key = buildSegmentKey(from, to, mode, sport);
  return routeSingleLeg(from, to, mode, sport, key, keys, undefined, signal);
}

export function getCachedSegment(
  from: Waypoint,
  to: Waypoint,
  mode: RoutingMode,
  sport: Sport
): RouteSegment | undefined {
  const key = buildSegmentKey(from, to, mode, sport);
  return segmentCache.get(key);
}
