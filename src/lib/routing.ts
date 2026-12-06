import type {
  ApiKeysConfig,
  RouteManeuver,
  RouteSegment,
  RoutingMode,
  Sport,
  Waypoint,
} from '../types/route';
import {
  computeElevationGainLoss,
  decodePolyline,
  encodePolyline6,
  estimateMovingTimeSeconds,
  haversineMeters,
} from './geo';

const segmentCache = new Map<string, RouteSegment>();
const inFlightRequests = new Map<string, Promise<RouteSegment>>();

export function buildSegmentKey(
  from: Waypoint,
  to: Waypoint,
  mode: RoutingMode,
  sport: Sport,
  providerHint: string
): string {
  // Include rounded coordinates so dragging a waypoint invalidates only adjacent legs
  const fLng = from.lng.toFixed(5);
  const fLat = from.lat.toFixed(5);
  const tLng = to.lng.toFixed(5);
  const tLat = to.lat.toFixed(5);
  return `${from.id}:${fLng},${fLat}->${to.id}:${tLng},${tLat}|${mode}|${sport}|${providerHint}`;
}

function getProviderHint(keys: ApiKeysConfig, mode: RoutingMode): string {
  if (mode === 'manual') return 'manual';
  if (keys.stadiaApiKey) return 'stadia';
  if (keys.mapboxToken) return 'mapbox';
  return 'fossgis';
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

function buildValhallaPayload(
  from: Waypoint,
  to: Waypoint,
  mode: RoutingMode,
  sport: Sport
) {
  const locations = [
    { lon: from.lng, lat: from.lat },
    { lon: to.lng, lat: to.lat },
  ];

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
  const maxSample = 140;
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

async function routeWithValhalla(
  from: Waypoint,
  to: Waypoint,
  mode: RoutingMode,
  sport: Sport,
  keys: ApiKeysConfig,
  useStadia: boolean,
  signal?: AbortSignal
): Promise<{
  coords: [number, number][];
  distanceMeters: number;
  durationSeconds: number;
  maneuvers: RouteManeuver[];
}> {
  const endpoint = useStadia
    ? `https://api.stadiamaps.com/route/v1?api_key=${encodeURIComponent(keys.stadiaApiKey)}`
    : 'https://valhalla1.openstreetmap.de/route';

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildValhallaPayload(from, to, mode, sport)),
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

  const leg = data.trip?.legs?.[0];
  if (!leg?.shape) throw new Error('Valhalla returned empty leg');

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
}

async function routeWithMapbox(
  from: Waypoint,
  to: Waypoint,
  sport: Sport,
  mapboxToken: string,
  signal?: AbortSignal
): Promise<{
  coords: [number, number][];
  distanceMeters: number;
  durationSeconds: number;
  maneuvers: RouteManeuver[];
}> {
  const profile = sport === 'bike' ? 'cycling' : 'walking';
  const url =
    `https://api.mapbox.com/directions/v5/mapbox/${profile}/` +
    `${from.lng},${from.lat};${to.lng},${to.lat}` +
    `?geometries=geojson&overview=full&steps=true&access_token=${encodeURIComponent(mapboxToken)}`;

  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Mapbox Directions HTTP ${res.status}`);

  const data = (await res.json()) as {
    routes?: Array<{
      distance: number;
      duration: number;
      geometry: { coordinates: [number, number][] };
      legs?: Array<{
        steps?: Array<{
          maneuver?: { location: [number, number]; instruction: string };
        }>;
      }>;
    }>;
  };

  const route = data.routes?.[0];
  if (!route?.geometry?.coordinates?.length) {
    throw new Error('Mapbox returned empty route');
  }

  const maneuvers: RouteManeuver[] = (route.legs?.[0]?.steps ?? [])
    .filter((s) => s.maneuver?.instruction && s.maneuver.location)
    .map((s) => ({
      lng: s.maneuver!.location[0],
      lat: s.maneuver!.location[1],
      instruction: s.maneuver!.instruction,
      type: 1,
    }));

  return {
    coords: route.geometry.coordinates,
    distanceMeters: Math.round(route.distance),
    durationSeconds: Math.round(route.duration),
    maneuvers,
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
  const providerHint = getProviderHint(keys, mode);
  const key = buildSegmentKey(from, to, mode, sport, providerHint);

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
        const res = await routeWithValhalla(from, to, mode, sport, keys, true, signal);
        rawCoords = res.coords;
        distanceMeters = res.distanceMeters;
        durationSeconds = res.durationSeconds;
        maneuvers = res.maneuvers;
        provider = 'stadia-valhalla';
      } catch {
        // Fallback to public Valhalla if Stadia key fails
        const res = await routeWithValhalla(from, to, mode, sport, keys, false, signal).catch(
          () => null
        );
        if (res) {
          rawCoords = res.coords;
          distanceMeters = res.distanceMeters;
          durationSeconds = res.durationSeconds;
          maneuvers = res.maneuvers;
          provider = 'public-valhalla';
        }
      }
    } else if (keys.mapboxToken) {
      try {
        const res = await routeWithMapbox(from, to, sport, keys.mapboxToken, signal);
        rawCoords = res.coords;
        distanceMeters = res.distanceMeters;
        durationSeconds = res.durationSeconds;
        maneuvers = res.maneuvers;
        provider = 'mapbox';
      } catch {
        const res = await routeWithValhalla(from, to, mode, sport, keys, false, signal).catch(
          () => null
        );
        if (res) {
          rawCoords = res.coords;
          distanceMeters = res.distanceMeters;
          durationSeconds = res.durationSeconds;
          maneuvers = res.maneuvers;
          provider = 'public-valhalla';
        }
      }
    } else {
      try {
        const res = await routeWithValhalla(from, to, mode, sport, keys, false, signal);
        rawCoords = res.coords;
        distanceMeters = res.distanceMeters;
        durationSeconds = res.durationSeconds;
        maneuvers = res.maneuvers;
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

    // Keep cache bounded
    if (segmentCache.size > 400) {
      const oldest = segmentCache.keys().next().value;
      if (oldest) segmentCache.delete(oldest);
    }
    segmentCache.set(key, segment);
    return segment;
  })();

  inFlightRequests.set(key, task);
  try {
    return await task;
  } finally {
    inFlightRequests.delete(key);
  }
}

export function getCachedSegment(
  from: Waypoint,
  to: Waypoint,
  mode: RoutingMode,
  sport: Sport,
  keys: ApiKeysConfig
): RouteSegment | undefined {
  const key = buildSegmentKey(from, to, mode, sport, getProviderHint(keys, mode));
  return segmentCache.get(key);
}
