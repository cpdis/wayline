import { guardApiRequest } from './_guard.js';

type DiscoverKind = 'laneways' | 'trails';

interface DiscoverRequestBody {
  kind?: DiscoverKind;
  bbox?: [number, number, number, number]; // [south, west, north, east]
}

interface OverpassElement {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

interface PostpassFeature {
  geometry?: {
    type?: string;
    coordinates?: number[];
  };
  properties?: {
    highway?: string | null;
    service?: string | null;
    surface?: string | null;
    name?: string | null;
  };
}

interface CandidateFeature {
  lng: number;
  lat: number;
  kind: string;
  name?: string;
  score: number;
}

const POSTPASS_ENDPOINT = 'https://postpass.geofabrik.de/api/0.2/interpreter';
const OVERPASS_FALLBACK_ENDPOINT = 'https://overpass-api.de/api/interpreter';

function buildPostpassSql(kind: DiscoverKind, bbox: [number, number, number, number]): string {
  const [s, w, n, e] = bbox.map((v) => v.toFixed(5));

  if (kind === 'laneways') {
    return `SELECT
  ST_PointOnSurface(geom) AS geom,
  tags->>'highway' AS highway,
  tags->>'service' AS service,
  tags->>'surface' AS surface,
  tags->>'name' AS name
FROM postpass_line
WHERE geom && ST_MakeEnvelope(${w}, ${s}, ${e}, ${n}, 4326)
  AND (
    (tags->>'highway' = 'service' AND tags->>'service' = 'alley')
    OR (tags->>'highway' = 'footway' AND COALESCE(tags->>'footway', '') NOT IN ('sidewalk', 'crossing', 'traffic_island', 'access_aisle'))
    OR tags->>'highway' IN ('steps', 'pedestrian')
  )
  AND COALESCE(tags->>'access', '') NOT IN ('private', 'no', 'customers')
  AND COALESCE(tags->>'foot', '') NOT IN ('private', 'no')
LIMIT 180`;
  }

  return `SELECT
  ST_PointOnSurface(geom) AS geom,
  tags->>'highway' AS highway,
  tags->>'service' AS service,
  tags->>'surface' AS surface,
  tags->>'name' AS name
FROM postpass_line
WHERE geom && ST_MakeEnvelope(${w}, ${s}, ${e}, ${n}, 4326)
  AND (
    tags->>'highway' IN ('path', 'track', 'bridleway')
    OR (tags->>'highway' = 'footway' AND tags->>'surface' IN ('unpaved', 'dirt', 'gravel', 'fine_gravel', 'compacted', 'earth', 'ground', 'sand', 'grass', 'woodchips'))
  )
  AND COALESCE(tags->>'access', '') NOT IN ('private', 'no', 'customers')
  AND COALESCE(tags->>'foot', '') NOT IN ('private', 'no')
LIMIT 180`;
}

function buildOverpassQuery(kind: DiscoverKind, bbox: [number, number, number, number]): string {
  const [s, w, n, e] = bbox.map((v) => v.toFixed(5));
  const box = `${s},${w},${n},${e}`;

  if (kind === 'laneways') {
    return `[out:json][timeout:7];
(
  way["highway"="service"]["service"="alley"](${box});
  way["highway"="footway"]["footway"!~"^(sidewalk|crossing|traffic_island)$"](${box});
  way["highway"~"^(steps|pedestrian)$"](${box});
);
out center 180;`;
  }

  return `[out:json][timeout:7];
(
  way["highway"~"^(path|track|bridleway)$"](${box});
  way["highway"="footway"]["surface"~"^(unpaved|dirt|gravel|fine_gravel|compacted|earth|ground|sand|grass|woodchips)$"](${box});
);
out center 180;`;
}

function scoreTags(
  kind: DiscoverKind,
  hw: string,
  service: string,
  surface: string,
  name?: string | null
): { score: number; label: string } {
  const isUnpaved =
    /^(unpaved|dirt|gravel|fine_gravel|compacted|earth|ground|sand|grass|woodchips)$/.test(surface);

  if (kind === 'laneways') {
    if (service === 'alley') return { score: 10, label: 'laneway' };
    if (hw === 'steps') return { score: 9, label: 'steps' };
    if (hw === 'pedestrian') return { score: 8, label: 'cut-through' };
    if (hw === 'footway') return { score: name ? 9 : 7.5, label: 'cut-through' };
    return { score: 6, label: 'passage' };
  }

  // Trails scoring: singletrack & unpaved trails get top priority
  if (hw === 'path' && isUnpaved) return { score: 10, label: 'dirt trail' };
  if (hw === 'track') return { score: isUnpaved ? 9.5 : 8.5, label: 'fire trail' };
  if (hw === 'bridleway') return { score: 9, label: 'trail' };
  if (hw === 'path') return { score: name ? 9 : 8, label: 'trail' };
  if (isUnpaved) return { score: 8.5, label: 'unpaved path' };
  return { score: 6, label: 'path' };
}

async function queryPostpass(
  kind: DiscoverKind,
  bbox: [number, number, number, number]
): Promise<CandidateFeature[]> {
  const sql = buildPostpassSql(kind, bbox);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7500);
  try {
    const upstream = await fetch(POSTPASS_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        Referer: 'https://wayline.run',
        'User-Agent': 'WaylineRouteStudio/1.0 (+https://wayline.run)',
      },
      body: new URLSearchParams({ data: sql }).toString(),
      signal: controller.signal,
    });
    if (!upstream.ok) {
      throw new Error(`Postpass HTTP ${upstream.status}`);
    }

    const json = (await upstream.json()) as { features?: PostpassFeature[] };
    const candidates: CandidateFeature[] = [];
    for (const f of json.features ?? []) {
      const coords = f.geometry?.coordinates;
      if (!Array.isArray(coords) || coords.length < 2) continue;
      const [lng, lat] = coords;
      if (typeof lng !== 'number' || typeof lat !== 'number') continue;
      const props = f.properties ?? {};
      const { score, label } = scoreTags(
        kind,
        props.highway || '',
        props.service || '',
        props.surface || '',
        props.name
      );
      candidates.push({
        lng,
        lat,
        kind: label,
        name: props.name || undefined,
        score,
      });
    }
    return candidates;
  } catch (err) {
    console.warn('[discover] postpass failed:', err instanceof Error ? err.message : err);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function queryOverpassFallback(
  kind: DiscoverKind,
  bbox: [number, number, number, number]
): Promise<CandidateFeature[]> {
  const query = buildOverpassQuery(kind, bbox);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    const upstream = await fetch(OVERPASS_FALLBACK_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': 'WaylineRouteStudio/1.0 (+https://wayline.run)',
      },
      body: `data=${encodeURIComponent(query)}`,
      signal: controller.signal,
    });
    if (!upstream.ok) {
      throw new Error(`Overpass HTTP ${upstream.status}`);
    }

    const text = await upstream.text();
    if (!text.trimStart().startsWith('{')) {
      throw new Error('Overpass non-JSON response');
    }

    const json = JSON.parse(text) as { elements?: OverpassElement[] };
    const candidates: CandidateFeature[] = [];
    for (const el of json.elements ?? []) {
      const lat = el.center?.lat ?? el.lat;
      const lng = el.center?.lon ?? el.lon;
      if (typeof lat !== 'number' || typeof lng !== 'number') continue;
      const tags = el.tags ?? {};
      if (
        tags.access === 'private' ||
        tags.access === 'no' ||
        tags.access === 'customers' ||
        tags.foot === 'private' ||
        tags.foot === 'no'
      ) {
        continue;
      }
      const { score, label } = scoreTags(
        kind,
        tags.highway || '',
        tags.service || '',
        tags.surface || '',
        tags.name
      );
      candidates.push({
        lng,
        lat,
        kind: label,
        name: tags.name,
        score,
      });
    }
    return candidates;
  } catch (err) {
    console.warn('[discover] overpass fallback failed:', err instanceof Error ? err.message : err);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function POST(request: Request): Promise<Response> {
  const blocked = await guardApiRequest(request, 'discover', 30);
  if (blocked) return blocked;

  let body: DiscoverRequestBody;
  try {
    const rawBody = await request.text();
    if (!rawBody || rawBody.length > 8_000) {
      return Response.json({ error: 'Invalid or oversized request body' }, { status: 400 });
    }
    body = JSON.parse(rawBody) as DiscoverRequestBody;
  } catch {
    return Response.json({ error: 'Malformed JSON body' }, { status: 400 });
  }

  const kind: DiscoverKind = body?.kind === 'laneways' ? 'laneways' : 'trails';
  const bbox = body?.bbox;

  if (
    !Array.isArray(bbox) ||
    bbox.length !== 4 ||
    bbox.some((v) => typeof v !== 'number' || !Number.isFinite(v))
  ) {
    return Response.json({ error: 'Invalid bbox [south, west, north, east]' }, { status: 400 });
  }

  // Clamp bbox span to prevent huge queries (max ~0.45 deg ≈ 50 km per axis)
  const [south, west, north, east] = bbox;
  if (
    south < -90 ||
    north > 90 ||
    west < -180 ||
    east > 180 ||
    north <= south ||
    east <= west ||
    north - south > 0.45 ||
    east - west > 0.45
  ) {
    return Response.json(
      { error: 'Route bounding box invalid or too large for local feature discovery' },
      { status: 400 }
    );
  }

  const normalizedBbox: [number, number, number, number] = [south, west, north, east];

  try {
    const candidates = await queryPostpass(kind, normalizedBbox);
    return Response.json(
      { candidates, source: 'postpass' },
      {
        status: 200,
        headers: { 'Cache-Control': 'public, max-age=300' },
      }
    );
  } catch {
    try {
      const candidates = await queryOverpassFallback(kind, normalizedBbox);
      return Response.json(
        { candidates, source: 'overpass' },
        {
          status: 200,
          headers: { 'Cache-Control': 'public, max-age=300' },
        }
      );
    } catch {
      return Response.json({ candidates: [], fallback: true }, { status: 200 });
    }
  }
}
