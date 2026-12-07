import type {
  ApiKeysConfig,
  RouteSegment,
  RoutingPreferences,
  Waypoint,
} from '../types/route';
import { createId } from './config';
import { haversineMeters } from './geo';
import { fetchElevations } from './routing';

export type SpiceMode = 'laneways' | 'trails' | 'hills';

export interface SpiceResult {
  waypoints: Waypoint[];
  name: string;
  prefs: RoutingPreferences;
  addedCount: number;
  summary: string;
}

interface PolyPoint {
  lng: number;
  lat: number;
  segmentIndex: number;
  cumDist: number;
}

interface DiscoverCandidate {
  lng: number;
  lat: number;
  kind: string;
  name?: string;
  score: number;
}

interface ProjectedCandidate {
  lng: number;
  lat: number;
  segmentIndex: number;
  alongMeters: number;
  progress: number;
  distMeters: number;
  rankScore: number;
  label: string;
}

const DEG_TO_RAD = Math.PI / 180;
const METERS_PER_DEG_LAT = 111320;

function buildRoutePolyline(
  waypoints: Waypoint[],
  segments: RouteSegment[]
): { points: PolyPoint[]; totalDist: number } {
  const points: PolyPoint[] = [];
  let cumDist = 0;

  const legCount = Math.max(0, waypoints.length - 1);
  for (let segIdx = 0; segIdx < legCount; segIdx++) {
    const seg = segments[segIdx];
    const fromWp = waypoints[segIdx];
    const toWp = waypoints[segIdx + 1];
    if (!fromWp || !toWp) continue;
    const coords: [number, number][] =
      seg && seg.coords.length >= 2
        ? seg.coords.map(([lng, lat]) => [lng, lat])
        : [
            [fromWp.lng, fromWp.lat],
            [toWp.lng, toWp.lat],
          ];

    for (let i = 0; i < coords.length; i++) {
      const pt = coords[i];
      if (!pt) continue;
      const [lng, lat] = pt;
      const prev = points[points.length - 1];
      if (prev) {
        const step = haversineMeters(prev.lng, prev.lat, lng, lat);
        if (step < 1 && i === 0) {
          // Avoid duplicate junction point while updating leg index for next step
          continue;
        }
        cumDist += step;
      }
      points.push({ lng, lat, segmentIndex: segIdx, cumDist });
    }
  }

  return { points, totalDist: cumDist };
}

function projectOntoPolyline(
  lng: number,
  lat: number,
  points: PolyPoint[],
  totalDist: number
): {
  distMeters: number;
  segmentIndex: number;
  alongMeters: number;
  progress: number;
} {
  const cosLat = Math.cos(lat * DEG_TO_RAD);
  const mx = lng * METERS_PER_DEG_LAT * cosLat;
  const my = lat * METERS_PER_DEG_LAT;

  let bestDistSq = Infinity;
  let bestSegmentIndex = 0;
  let bestAlong = 0;

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (!a || !b) continue;
    const ax = a.lng * METERS_PER_DEG_LAT * cosLat;
    const ay = a.lat * METERS_PER_DEG_LAT;
    const bx = b.lng * METERS_PER_DEG_LAT * cosLat;
    const by = b.lat * METERS_PER_DEG_LAT;

    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    let t = 0;
    if (lenSq > 1e-6) {
      t = Math.max(0, Math.min(1, ((mx - ax) * dx + (my - ay) * dy) / lenSq));
    }

    const px = ax + dx * t;
    const py = ay + dy * t;
    const dSq = (mx - px) * (mx - px) + (my - py) * (my - py);
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestSegmentIndex = b.segmentIndex;
      bestAlong = a.cumDist + (b.cumDist - a.cumDist) * t;
    }
  }

  return {
    distMeters: Math.sqrt(bestDistSq),
    segmentIndex: bestSegmentIndex,
    alongMeters: bestAlong,
    progress: totalDist > 0 ? bestAlong / totalDist : 0,
  };
}

function computePaddedBbox(
  points: PolyPoint[],
  padMeters: number
): [number, number, number, number] {
  let south = Infinity;
  let north = -Infinity;
  let west = Infinity;
  let east = -Infinity;

  for (const p of points) {
    if (p.lat < south) south = p.lat;
    if (p.lat > north) north = p.lat;
    if (p.lng < west) west = p.lng;
    if (p.lng > east) east = p.lng;
  }

  const midLat = (south + north) / 2;
  const padLat = padMeters / METERS_PER_DEG_LAT;
  const padLng = padMeters / (METERS_PER_DEG_LAT * Math.max(0.15, Math.cos(midLat * DEG_TO_RAD)));

  return [south - padLat, west - padLng, north + padLat, east + padLng];
}

function isFarFromExistingWaypoints(
  lng: number,
  lat: number,
  waypoints: Waypoint[],
  minMeters: number
): boolean {
  for (const wp of waypoints) {
    if (haversineMeters(lng, lat, wp.lng, wp.lat) < minMeters) return false;
  }
  return true;
}

function pickDistributedCandidates(
  candidates: ProjectedCandidate[],
  targetCount: number,
  totalDist: number,
  minSpacingMeters: number
): ProjectedCandidate[] {
  if (candidates.length === 0 || targetCount <= 0) return [];

  const picked: ProjectedCandidate[] = [];
  const startP = 0.1;
  const endP = 0.9;
  const zoneSpan = (endP - startP) / targetCount;

  const isSpaced = (cand: ProjectedCandidate) =>
    picked.every(
      (p) =>
        haversineMeters(cand.lng, cand.lat, p.lng, p.lat) >= minSpacingMeters &&
        Math.abs(cand.alongMeters - p.alongMeters) >= Math.min(minSpacingMeters, totalDist * 0.14)
    );

  // Pass 1: pick the strongest feature inside each evenly distributed zone along the route
  for (let z = 0; z < targetCount; z++) {
    const zMin = startP + z * zoneSpan;
    const zMax = zMin + zoneSpan;
    const inZone = candidates
      .filter((c) => c.progress >= zMin && c.progress <= zMax && isSpaced(c))
      .sort((a, b) => b.rankScore - a.rankScore);

    if (inZone[0]) {
      picked.push(inZone[0]);
    }
  }

  // Pass 2: if some zones had no features (e.g. a park only borders half the route),
  // top up from the remaining best-scoring candidates while preserving spacing
  if (picked.length < targetCount) {
    const remaining = [...candidates].sort((a, b) => b.rankScore - a.rankScore);
    for (const cand of remaining) {
      if (picked.length >= targetCount) break;
      if (isSpaced(cand)) {
        picked.push(cand);
      }
    }
  }

  return picked;
}

function insertPickedWaypoints(
  waypoints: Waypoint[],
  picked: ProjectedCandidate[]
): Waypoint[] {
  const insertionsByLeg = new Map<number, ProjectedCandidate[]>();
  for (const item of picked) {
    const list = insertionsByLeg.get(item.segmentIndex) ?? [];
    list.push(item);
    insertionsByLeg.set(item.segmentIndex, list);
  }

  const next: Waypoint[] = [];
  for (let i = 0; i < waypoints.length; i++) {
    const wp = waypoints[i];
    if (!wp) continue;
    next.push({
      id: createId('wp'),
      lng: wp.lng,
      lat: wp.lat,
      modeFromPrev: wp.modeFromPrev,
    });

    const additions = insertionsByLeg.get(i);
    if (additions && additions.length > 0) {
      additions.sort((a, b) => a.alongMeters - b.alongMeters);
      for (const add of additions) {
        next.push({
          id: createId('wp'),
          lng: add.lng,
          lat: add.lat,
          modeFromPrev: 'trail',
        });
      }
    }
  }

  return next;
}

async function fetchNearbyFeatures(
  kind: 'laneways' | 'trails',
  bbox: [number, number, number, number],
  signal?: AbortSignal
): Promise<DiscoverCandidate[]> {
  try {
    const res = await fetch('/api/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, bbox }),
      signal,
    });
    if (res.ok) {
      const json = (await res.json()) as {
        candidates?: DiscoverCandidate[];
        fallback?: boolean;
      };
      // If serverless Overpass succeeded (even with 0 matches), trust it;
      // only fall through to direct browser Overpass when serverless hit upstream throttling
      if (!json.fallback) {
        return json.candidates ?? [];
      }
    } else if (res.status !== 404 && res.status !== 405 && res.status < 500) {
      return [];
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }

  // Fallback for local Vite dev OR when Vercel egress IP is throttled by Overpass:
  // query Overpass directly from the user's browser (CORS-enabled, residential IP)
  const [s, w, n, e] = bbox.map((v) => v.toFixed(5));
  const box = `${s},${w},${n},${e}`;
  const query =
    kind === 'laneways'
      ? `[out:json][timeout:8];(way["highway"="service"]["service"="alley"](${box});way["highway"="footway"]["footway"!~"^(sidewalk|crossing|traffic_island)$"](${box});way["highway"~"^(steps|pedestrian)$"](${box}););out center 160;`
      : `[out:json][timeout:8];(way["highway"~"^(path|track|bridleway)$"](${box});way["highway"="footway"]["surface"~"^(unpaved|dirt|gravel|fine_gravel|compacted|earth|ground|sand|grass|woodchips)$"](${box}););out center 160;`;

  const directMirrors = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
  ];

  for (const endpoint of directMirrors) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: `data=${encodeURIComponent(query)}`,
        signal,
      });
      if (!res.ok) continue;
      const json = (await res.json()) as {
        elements?: Array<{
          lat?: number;
          lon?: number;
          center?: { lat: number; lon: number };
          tags?: Record<string, string>;
        }>;
      };
      const out: DiscoverCandidate[] = [];
      for (const el of json.elements ?? []) {
        const lat = el.center?.lat ?? el.lat;
        const lng = el.center?.lon ?? el.lon;
        if (typeof lat !== 'number' || typeof lng !== 'number') continue;
        const tags = el.tags ?? {};
        if (tags.access === 'private' || tags.access === 'no' || tags.foot === 'private' || tags.foot === 'no') {
          continue;
        }
        const isAlley = tags.service === 'alley';
        out.push({
          lng,
          lat,
          kind: isAlley ? 'laneway' : tags.highway || kind,
          name: tags.name,
          score: isAlley ? 10 : tags.highway === 'steps' ? 9 : 8,
        });
      }
      return out;
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }
  return [];
}

function samplePointAtDistance(
  points: PolyPoint[],
  targetDist: number
): { lng: number; lat: number; segmentIndex: number; cumDist: number; tangentX: number; tangentY: number } | null {
  if (points.length < 2) return null;

  let idx = 0;
  while (idx < points.length - 2 && (points[idx + 1]?.cumDist ?? Infinity) < targetDist) {
    idx++;
  }

  const a = points[idx];
  const b = points[idx + 1];
  if (!a || !b) return null;
  const span = Math.max(1e-6, b.cumDist - a.cumDist);
  const t = Math.max(0, Math.min(1, (targetDist - a.cumDist) / span));
  const lng = a.lng + (b.lng - a.lng) * t;
  const lat = a.lat + (b.lat - a.lat) * t;

  // Estimate smoothed tangent using neighbors ~60m behind and ahead
  let back = idx;
  while (back > 0 && targetDist - (points[back]?.cumDist ?? targetDist) < 60) back--;
  let fwd = Math.min(points.length - 1, idx + 1);
  while (fwd < points.length - 1 && (points[fwd]?.cumDist ?? targetDist) - targetDist < 60) fwd++;

  const backPt = points[back] ?? a;
  const fwdPt = points[fwd] ?? b;
  const cosLat = Math.max(0.15, Math.cos(lat * DEG_TO_RAD));
  const dx = (fwdPt.lng - backPt.lng) * METERS_PER_DEG_LAT * cosLat;
  const dy = (fwdPt.lat - backPt.lat) * METERS_PER_DEG_LAT;
  const norm = Math.hypot(dx, dy) || 1;

  return {
    lng,
    lat,
    segmentIndex: b.segmentIndex,
    cumDist: targetDist,
    tangentX: dx / norm,
    tangentY: dy / norm,
  };
}

async function enhanceWithHills(
  waypoints: Waypoint[],
  points: PolyPoint[],
  totalDist: number,
  apiKeys: ApiKeysConfig,
  signal?: AbortSignal
): Promise<SpiceResult> {
  const targetCount = totalDist < 2500 ? 1 : totalDist < 7000 ? 2 : 3;
  const stationCount = totalDist < 3000 ? 8 : 12;
  const offsets = totalDist < 3000 ? [-280, -150, 150, 280] : [-480, -300, -160, 160, 300, 480];

  interface ProbeMeta {
    stationIdx: number;
    offsetMeters: number;
    lng: number;
    lat: number;
    segmentIndex: number;
    alongMeters: number;
    progress: number;
    isBaseline: boolean;
  }

  const probes: ProbeMeta[] = [];
  const coordsToQuery: [number, number][] = [];

  for (let s = 0; s < stationCount; s++) {
    const progress = 0.14 + ((0.86 - 0.14) * s) / Math.max(1, stationCount - 1);
    const station = samplePointAtDistance(points, progress * totalDist);
    if (!station) continue;

    // Baseline elevation right on the existing route
    probes.push({
      stationIdx: s,
      offsetMeters: 0,
      lng: station.lng,
      lat: station.lat,
      segmentIndex: station.segmentIndex,
      alongMeters: station.cumDist,
      progress,
      isBaseline: true,
    });
    coordsToQuery.push([station.lng, station.lat]);

    // Perpendicular unit vector in meters
    const nx = -station.tangentY;
    const ny = station.tangentX;
    const cosLat = Math.max(0.15, Math.cos(station.lat * DEG_TO_RAD));

    for (const offset of offsets) {
      const dLng = (nx * offset) / (METERS_PER_DEG_LAT * cosLat);
      const dLat = (ny * offset) / METERS_PER_DEG_LAT;
      const candLng = station.lng + dLng;
      const candLat = station.lat + dLat;
      probes.push({
        stationIdx: s,
        offsetMeters: offset,
        lng: candLng,
        lat: candLat,
        segmentIndex: station.segmentIndex,
        alongMeters: station.cumDist,
        progress,
        isBaseline: false,
      });
      coordsToQuery.push([candLng, candLat]);
    }
  }

  let elevated: [number, number, number][];
  try {
    elevated = await fetchElevations(coordsToQuery, apiKeys, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new Error('Elevation service is temporarily busy — try "+ Hills" again in a moment.', {
      cause: err,
    });
  }
  const baselineByStation = new Map<number, number>();
  probes.forEach((p, idx) => {
    if (p.isBaseline) {
      baselineByStation.set(p.stationIdx, elevated[idx]?.[2] ?? 0);
    }
  });

  const hillCandidates: ProjectedCandidate[] = [];
  probes.forEach((p, idx) => {
    if (p.isBaseline) return;
    const baseEle = baselineByStation.get(p.stationIdx) ?? 0;
    const candEle = elevated[idx]?.[2] ?? baseEle;
    const gainBonus = candEle - baseEle;
    if (gainBonus < 3) return;
    if (!isFarFromExistingWaypoints(p.lng, p.lat, waypoints, 75)) return;

    // Favor significant elevation gain while nudging away from overly distant lateral detours
    const rankScore = gainBonus - Math.abs(p.offsetMeters) / 140;
    hillCandidates.push({
      lng: p.lng,
      lat: p.lat,
      segmentIndex: p.segmentIndex,
      alongMeters: p.alongMeters,
      progress: p.progress,
      distMeters: Math.abs(p.offsetMeters),
      rankScore,
      label: `+${Math.round(gainBonus)}m crest`,
    });
  });

  // Prefer hills with at least +6m climb if available, otherwise accept >= +3m
  const strongHills = hillCandidates.filter((h) => h.rankScore >= 3.5);
  const pool = strongHills.length > 0 ? strongHills : hillCandidates;

  const minSpacing = Math.max(320, totalDist / (targetCount * 2.2));
  const picked = pickDistributedCandidates(pool, targetCount, totalDist, minSpacing);

  if (picked.length === 0) {
    throw new Error('Terrain right around this route is flat — try near a ridge or park hill.');
  }

  const nextWaypoints = insertPickedWaypoints(waypoints, picked);
  return {
    waypoints: nextWaypoints,
    name: '+ Hills',
    prefs: { preferHills: true },
    addedCount: picked.length,
    summary: `Created "+ Hills" variant with ${picked.length} climb detour${picked.length === 1 ? '' : 's'}`,
  };
}

export async function enhanceRouteWaypoints(
  mode: SpiceMode,
  waypoints: Waypoint[],
  segments: RouteSegment[],
  apiKeys: ApiKeysConfig,
  signal?: AbortSignal
): Promise<SpiceResult> {
  if (waypoints.length < 2) {
    throw new Error('Plot at least 2 waypoints before spicing a route.');
  }

  const { points, totalDist } = buildRoutePolyline(waypoints, segments);
  if (points.length < 2 || totalDist < 150) {
    throw new Error('Route is too short to spice yet — add a bit more distance first.');
  }

  if (mode === 'hills') {
    return enhanceWithHills(waypoints, points, totalDist, apiKeys, signal);
  }

  const isLaneways = mode === 'laneways';
  const padMeters = isLaneways ? 360 : 520;
  const bbox = computePaddedBbox(points, padMeters);

  // Guard against multi-city routes exceeding Overpass query limits
  if (bbox[2] - bbox[0] > 0.44 || bbox[3] - bbox[1] > 0.44) {
    throw new Error('Route spans too wide an area for nearby feature discovery (max ~40 km box).');
  }

  const rawCandidates = await fetchNearbyFeatures(mode, bbox, signal);

  const minOffset = isLaneways ? 55 : 75;
  const maxOffset = isLaneways ? 340 : 500;
  const idealOffset = isLaneways ? 145 : 225;

  const projected: ProjectedCandidate[] = [];
  for (const cand of rawCandidates) {
    const proj = projectOntoPolyline(cand.lng, cand.lat, points, totalDist);
    if (proj.distMeters < minOffset || proj.distMeters > maxOffset) continue;
    if (proj.progress < 0.1 || proj.progress > 0.9) continue;
    if (!isFarFromExistingWaypoints(cand.lng, cand.lat, waypoints, 65)) continue;

    // Combine OSM feature quality score with proximity to the sweet-spot detour distance
    const distPenalty = Math.abs(proj.distMeters - idealOffset) / (isLaneways ? 85 : 130);
    const nameBonus = cand.name ? 0.8 : 0;
    projected.push({
      lng: cand.lng,
      lat: cand.lat,
      segmentIndex: proj.segmentIndex,
      alongMeters: proj.alongMeters,
      progress: proj.progress,
      distMeters: proj.distMeters,
      rankScore: cand.score + nameBonus - distPenalty,
      label: cand.name ? `${cand.name} (${cand.kind})` : cand.kind,
    });
  }

  const targetCount = totalDist < 2500 ? 1 : totalDist < 7000 ? 2 : 3;
  const minSpacing = Math.max(260, totalDist / (targetCount * 2.4));
  const picked = pickDistributedCandidates(projected, targetCount, totalDist, minSpacing);

  if (picked.length === 0) {
    if (isLaneways) {
      // Even without explicit detour pins, Valhalla laneway costing still weaves existing legs through alleys/PAWs
      const cloned = waypoints.map((wp) => ({
        id: createId('wp'),
        lng: wp.lng,
        lat: wp.lat,
        modeFromPrev: wp.modeFromPrev,
      }));
      return {
        waypoints: cloned,
        name: '+ Laneways',
        prefs: { preferLaneways: true },
        addedCount: 0,
        summary: 'Created "+ Laneways" variant using alley & cut-through routing',
      };
    }
    throw new Error('No mapped trails or unpaved paths found within 500m of this route.');
  }

  const nextWaypoints = insertPickedWaypoints(waypoints, picked);
  const featureNoun = isLaneways
    ? picked.length === 1
      ? 'cut-through'
      : 'cut-throughs'
    : picked.length === 1
      ? 'trail detour'
      : 'trail detours';

  return {
    waypoints: nextWaypoints,
    name: isLaneways ? '+ Laneways' : '+ Trails',
    prefs: isLaneways ? { preferLaneways: true } : {},
    addedCount: picked.length,
    summary: `Created "${isLaneways ? '+ Laneways' : '+ Trails'}" variant (+${picked.length} ${featureNoun})`,
  };
}
