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

interface CandidateFeature {
  lng: number;
  lat: number;
  kind: string;
  name?: string;
  score: number;
}

const OVERPASS_PRIMARY_MIRRORS = [
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
const OVERPASS_FALLBACK_MIRROR = 'https://overpass-api.de/api/interpreter';

function buildOverpassQuery(kind: DiscoverKind, bbox: [number, number, number, number]): string {
  const [s, w, n, e] = bbox.map((v) => v.toFixed(5));
  const box = `${s},${w},${n},${e}`;

  if (kind === 'laneways') {
    // Suburban laneways, alleys, PAWs/cut-through footpaths, steps & pedestrian passages
    return `[out:json][timeout:8];
(
  way["highway"="service"]["service"="alley"](${box});
  way["highway"="footway"]["footway"!~"^(sidewalk|crossing|traffic_island)$"](${box});
  way["highway"~"^(steps|pedestrian)$"](${box});
);
out center 180;`;
  }

  // Singletrack, dirt paths, fire trails, bridleways, and unpaved footpaths
  return `[out:json][timeout:8];
(
  way["highway"~"^(path|track|bridleway)$"](${box});
  way["highway"="footway"]["surface"~"^(unpaved|dirt|gravel|fine_gravel|compacted|earth|ground|sand|grass|woodchips)$"](${box});
);
out center 180;`;
}

function isRestrictedAccess(tags: Record<string, string>): boolean {
  const access = tags.access || '';
  const foot = tags.foot || '';
  if (access === 'private' || access === 'no' || access === 'customers') return true;
  if (foot === 'private' || foot === 'no') return true;
  return false;
}

function scoreElement(
  kind: DiscoverKind,
  tags: Record<string, string>
): { score: number; label: string } {
  const hw = tags.highway || '';
  const service = tags.service || '';
  const surface = tags.surface || '';
  const isUnpaved =
    /^(unpaved|dirt|gravel|fine_gravel|compacted|earth|ground|sand|grass|woodchips)$/.test(surface);

  if (kind === 'laneways') {
    if (service === 'alley') return { score: 10, label: 'laneway' };
    if (hw === 'steps') return { score: 9, label: 'steps' };
    if (hw === 'pedestrian') return { score: 8, label: 'cut-through' };
    if (hw === 'footway') return { score: tags.name ? 9 : 7.5, label: 'cut-through' };
    return { score: 6, label: 'passage' };
  }

  // Trails scoring: singletrack & unpaved trails get top priority
  if (hw === 'path' && isUnpaved) return { score: 10, label: 'dirt trail' };
  if (hw === 'track') return { score: isUnpaved ? 9.5 : 8.5, label: 'fire trail' };
  if (hw === 'bridleway') return { score: 9, label: 'trail' };
  if (hw === 'path') return { score: tags.name ? 9 : 8, label: 'trail' };
  if (isUnpaved) return { score: 8.5, label: 'unpaved path' };
  return { score: 6, label: 'path' };
}

async function queryMirror(
  endpoint: string,
  query: string,
  kind: DiscoverKind,
  timeoutMs: number
): Promise<CandidateFeature[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const upstream = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        'User-Agent': 'WaylineRouteStudio/1.0 (+https://wayline.run)',
      },
      body: `data=${encodeURIComponent(query)}`,
      signal: controller.signal,
    });
    if (!upstream.ok) {
      throw new Error(`${endpoint} HTTP ${upstream.status}`);
    }

    const json = (await upstream.json()) as { elements?: OverpassElement[] };
    const elements = json.elements ?? [];
    const candidates: CandidateFeature[] = [];

    for (const el of elements) {
      const lat = el.center?.lat ?? el.lat;
      const lng = el.center?.lon ?? el.lon;
      if (typeof lat !== 'number' || typeof lng !== 'number') continue;
      const tags = el.tags ?? {};
      if (isRestrictedAccess(tags)) continue;
      const { score, label } = scoreElement(kind, tags);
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
    console.warn('[discover] mirror failed:', endpoint, err instanceof Error ? err.message : err);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function POST(request: Request): Promise<Response> {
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
  if (north <= south || east <= west || north - south > 0.45 || east - west > 0.45) {
    return Response.json(
      { error: 'Route bounding box too large for local feature discovery' },
      { status: 400 }
    );
  }

  const query = buildOverpassQuery(kind, [south, west, north, east]);

  try {
    // Race two fast independent Overpass mirrors that don't throttle cloud egress IPs
    const candidates = await Promise.any(
      OVERPASS_PRIMARY_MIRRORS.map((mirror) => queryMirror(mirror, query, kind, 7500))
    );
    return Response.json(
      { candidates },
      {
        status: 200,
        headers: {
          'Cache-Control': 'public, max-age=300',
        },
      }
    );
  } catch {
    // Try overpass-api.de fallback before returning empty fallback (browser will retry directly)
    try {
      const candidates = await queryMirror(OVERPASS_FALLBACK_MIRROR, query, kind, 6000);
      return Response.json(
        { candidates },
        {
          status: 200,
          headers: {
            'Cache-Control': 'public, max-age=300',
          },
        }
      );
    } catch {
      return Response.json({ candidates: [], fallback: true }, { status: 200 });
    }
  }
}
