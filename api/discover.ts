/**
 * POST /api/discover: nearby laneway / trail candidates for Spice. Geofabrik Postpass first, the
 * public Overpass API as fallback, answers cached on a snapped grid with a stale copy served while
 * both upstreams fail. The browser never queries OSM services directly.
 */
import { guardApiRequest } from './_guard.js';
import {
  OsmUpstreamError,
  queryOverpassElements,
  queryPostpassFeatures,
  type FetchLike,
  type OverpassElement,
  type PostpassFeature,
} from './_overpass.js';

type DiscoverKind = 'laneways' | 'trails';

interface DiscoverRequestBody {
  kind?: DiscoverKind;
  bbox?: [number, number, number, number]; // [south, west, north, east]
}

interface CandidateFeature {
  lng: number;
  lat: number;
  kind: string;
  name?: string;
  score: number;
}

function buildPostpassSql(kind: DiscoverKind, bbox: [number, number, number, number], limit: number): string {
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
ORDER BY ${scoreSql(kind)} DESC, ST_Length(geom) DESC
LIMIT ${limit}`;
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
ORDER BY ${scoreSql(kind)} DESC, ST_Length(geom) DESC
LIMIT ${limit}`;
}

function buildOverpassQuery(kind: DiscoverKind, bbox: [number, number, number, number], limit: number): string {
  const [s, w, n, e] = bbox.map((v) => v.toFixed(5));
  const box = `${s},${w},${n},${e}`;

  if (kind === 'laneways') {
    return `[out:json][timeout:7];
(
  way["highway"="service"]["service"="alley"](${box});
  way["highway"="footway"]["footway"!~"^(sidewalk|crossing|traffic_island)$"](${box});
  way["highway"~"^(steps|pedestrian)$"](${box});
);
out center ${limit};`;
  }

  return `[out:json][timeout:7];
(
  way["highway"~"^(path|track|bridleway)$"](${box});
  way["highway"="footway"]["surface"~"^(unpaved|dirt|gravel|fine_gravel|compacted|earth|ground|sand|grass|woodchips)$"](${box});
);
out center ${limit};`;
}

const UNPAVED_SURFACES = ['unpaved', 'dirt', 'gravel', 'fine_gravel', 'compacted', 'earth', 'ground', 'sand', 'grass', 'woodchips'];

/** One scoring rule; every listed condition must hold. Rules are tried in order, first match wins. */
interface ScoreRule {
  highway?: string;
  service?: string;
  unpaved?: boolean;
  named?: boolean;
  score: number;
  label: string;
}

/**
 * Spice scoring, used twice so they cannot drift: in JS for each candidate (scoreTags) and in SQL
 * (scoreSql) so Postpass returns the best-scoring candidates under its LIMIT instead of whatever
 * index order yields. The last rule of each list has no conditions (the default).
 */
export const SCORE_RULES: Record<DiscoverKind, ScoreRule[]> = {
  laneways: [
    { service: 'alley', score: 10, label: 'laneway' },
    { highway: 'steps', score: 9, label: 'steps' },
    { highway: 'pedestrian', score: 8, label: 'cut-through' },
    { highway: 'footway', named: true, score: 9, label: 'cut-through' },
    { highway: 'footway', score: 7.5, label: 'cut-through' },
    { score: 6, label: 'passage' },
  ],
  // Trails: singletrack & unpaved trails get top priority
  trails: [
    { highway: 'path', unpaved: true, score: 10, label: 'dirt trail' },
    { highway: 'track', unpaved: true, score: 9.5, label: 'fire trail' },
    { highway: 'track', score: 8.5, label: 'fire trail' },
    { highway: 'bridleway', score: 9, label: 'trail' },
    { highway: 'path', named: true, score: 9, label: 'trail' },
    { highway: 'path', score: 8, label: 'trail' },
    { unpaved: true, score: 8.5, label: 'unpaved path' },
    { score: 6, label: 'path' },
  ],
};

/** Client-side bonus for a named candidate (src/lib/routeEnhancer.ts), mirrored in the SQL order. */
export const NAME_BONUS = 0.8;

export function scoreTags(
  kind: DiscoverKind,
  hw: string,
  service: string,
  surface: string,
  name?: string | null
): { score: number; label: string } {
  const unpaved = UNPAVED_SURFACES.includes(surface);
  const named = Boolean(name);
  for (const r of SCORE_RULES[kind]) {
    if (r.highway !== undefined && r.highway !== hw) continue;
    if (r.service !== undefined && r.service !== service) continue;
    if (r.unpaved !== undefined && r.unpaved !== unpaved) continue;
    if (r.named !== undefined && r.named !== named) continue;
    return { score: r.score, label: r.label };
  }
  return { score: 6, label: 'path' };
}

/** The same ranking as scoreTags + NAME_BONUS, as a SQL expression over postpass_line.tags. */
export function scoreSql(kind: DiscoverKind): string {
  const named = "COALESCE(tags->>'name', '') <> ''";
  const unpaved = `COALESCE(tags->>'surface', '') IN (${UNPAVED_SURFACES.map((v) => `'${v}'`).join(', ')})`;
  const whens: string[] = [];
  let fallback = 6;
  for (const r of SCORE_RULES[kind]) {
    const conds: string[] = [];
    if (r.highway !== undefined) conds.push(`COALESCE(tags->>'highway', '') = '${r.highway}'`);
    if (r.service !== undefined) conds.push(`COALESCE(tags->>'service', '') = '${r.service}'`);
    if (r.unpaved !== undefined) conds.push(r.unpaved ? unpaved : `NOT (${unpaved})`);
    if (r.named !== undefined) conds.push(r.named ? named : `NOT (${named})`);
    if (conds.length === 0) {
      fallback = r.score;
      break;
    }
    whens.push(`WHEN ${conds.join(' AND ')} THEN ${r.score}`);
  }
  return `(CASE ${whens.join(' ')} ELSE ${fallback} END + CASE WHEN ${named} THEN ${NAME_BONUS} ELSE 0 END)`;
}

/** Turns Postpass GeoJSON features into scored candidates. */
function candidatesFromPostpass(kind: DiscoverKind, features: PostpassFeature[]): CandidateFeature[] {
  const candidates: CandidateFeature[] = [];
  for (const f of features) {
    const coords = f.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) continue;
    const [lng, lat] = coords;
    if (typeof lng !== 'number' || typeof lat !== 'number') continue;
    const props = f.properties ?? {};
    const { score, label } = scoreTags(kind, props.highway || '', props.service || '', props.surface || '', props.name);
    candidates.push({ lng, lat, kind: label, name: props.name || undefined, score });
  }
  return candidates;
}

/** Turns Overpass elements into scored candidates, dropping private access. */
function candidatesFromOverpass(kind: DiscoverKind, elements: OverpassElement[]): CandidateFeature[] {
  const candidates: CandidateFeature[] = [];
  for (const el of elements) {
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
    const { score, label } = scoreTags(kind, tags.highway || '', tags.service || '', tags.surface || '', tags.name);
    candidates.push({ lng, lat, kind: label, name: tags.name, score });
  }
  return candidates;
}

// --- Snapped-grid cache ------------------------------------------------------------------------------
//
// The route's padded bbox is snapped OUTWARD to a 0.001° grid (~110 m), so the same route, or a variant
// whose extremes moved less than a grid cell, reuses one upstream answer. The added margin lies beyond
// the client's padding (360 m laneways, 520 m trails), where every candidate is discarded anyway
// (max offset 340 m / 500 m), so it only dilutes the upstream LIMIT. The limit is therefore scaled by
// the snapped area over the average unsnapped area, and the answer is clipped back to the requested
// bbox: a request sees on average as many in-box candidates as before, never fewer than the base
// limit would give over the snapped box.

/** Grid step in micro-degrees (0.001°). */
export const DISCOVER_GRID_MICRODEG = 1_000;
const MICRO = 1_000_000;
export const BASE_LIMIT = 180;
export const MAX_LIMIT = 360;
/** A cached answer is fresh for 7 days (footpaths and alleys change slowly). */
export const DISCOVER_FRESH_SECONDS = 7 * 24 * 3600;
/** Kept for 30 days so a stale answer can be served while both upstreams fail. */
export const DISCOVER_STALE_KEEP_SECONDS = 30 * 24 * 3600;
/** v2: Postpass answers are ordered by score (older cached answers used index order). */
export const DISCOVER_CACHE_VERSION = 'v2';
/** After a 429, 5xx, timeout or overload page, skip that upstream in this isolate for this long. */
export const UPSTREAM_COOLDOWN_MS = 60_000;

export interface SnappedQuery {
  /** [south, west, north, east] on the grid, containing the requested bbox. */
  bbox: [number, number, number, number];
  limit: number;
}

export function snapDiscoverBbox(bbox: [number, number, number, number]): SnappedQuery {
  const g = DISCOVER_GRID_MICRODEG;
  const toMicro = (v: number) => Math.round(v * MICRO);
  const s = Math.floor(toMicro(bbox[0]) / g) * g;
  const w = Math.floor(toMicro(bbox[1]) / g) * g;
  const n = Math.ceil(toMicro(bbox[2]) / g) * g;
  const e = Math.ceil(toMicro(bbox[3]) / g) * g;
  // Outward snapping adds on average half a cell per side, i.e. one cell per axis.
  const h = n - s;
  const wd = e - w;
  const ratio = (h * wd) / (Math.max(g, h - g) * Math.max(g, wd - g));
  const limit = Math.min(MAX_LIMIT, Math.max(BASE_LIMIT, Math.ceil(BASE_LIMIT * ratio)));
  return { bbox: [s / MICRO, w / MICRO, n / MICRO, e / MICRO], limit };
}

export function discoverCacheKey(origin: string, kind: DiscoverKind, q: SnappedQuery): string {
  const [s, w, n, e] = q.bbox.map((v) => v.toFixed(3));
  return `${origin}/api/discover/__cache/${DISCOVER_CACHE_VERSION}/${kind}/${s}/${w}/${n}/${e}/${q.limit}`;
}

interface CachedDiscover {
  v: string;
  fetchedAt: number;
  source: 'postpass' | 'overpass';
  candidates: CandidateFeature[];
}

function parseCached(raw: unknown): CachedDiscover | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Partial<CachedDiscover>;
  if (c.v !== DISCOVER_CACHE_VERSION || typeof c.fetchedAt !== 'number' || !Array.isArray(c.candidates)) return null;
  if (c.source !== 'postpass' && c.source !== 'overpass') return null;
  return c as CachedDiscover;
}

function clipToBbox(candidates: CandidateFeature[], bbox: [number, number, number, number]): CandidateFeature[] {
  const [s, w, n, e] = bbox;
  return candidates.filter((c) => c.lat >= s && c.lat <= n && c.lng >= w && c.lng <= e);
}

/** Per-isolate cooldowns, by upstream. */
const cooldownUntil: Record<'postpass' | 'overpass', number> = { postpass: 0, overpass: 0 };

/** Tests only. */
export function resetDiscoverCooldowns(): void {
  cooldownUntil.postpass = 0;
  cooldownUntil.overpass = 0;
}

function noteFailure(upstream: 'postpass' | 'overpass', err: unknown, now: number): void {
  // A plain 4xx (e.g. a query error) says nothing about load; everything else does.
  const status = err instanceof OsmUpstreamError ? err.status : null;
  if (status !== null && status >= 400 && status < 500 && status !== 429) return;
  cooldownUntil[upstream] = now + UPSTREAM_COOLDOWN_MS;
}

export interface DiscoverDeps {
  /** Null disables caching (and stale-on-error), e.g. outside Workers. */
  cache: EdgeCache | null;
  now: () => number;
  fetchImpl?: FetchLike;
}

/** The slice of the Workers Cache API used here (api/ is also type-checked without Workers types). */
export interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

function defaultCache(): EdgeCache | null {
  try {
    const storage = (globalThis as { caches?: { default?: EdgeCache } }).caches;
    return storage?.default ?? null;
  } catch {
    return null;
  }
}

async function readCache(cache: EdgeCache | null, key: string): Promise<CachedDiscover | null> {
  if (!cache) return null;
  try {
    const hit = await cache.match(new Request(key));
    return hit ? parseCached(await hit.json()) : null;
  } catch {
    return null;
  }
}

async function writeCache(cache: EdgeCache | null, key: string, entry: CachedDiscover): Promise<void> {
  if (!cache) return;
  try {
    await cache.put(
      new Request(key),
      new Response(JSON.stringify(entry), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${DISCOVER_STALE_KEEP_SECONDS}` },
      })
    );
  } catch {
    // caching is best effort
  }
}

/** Postpass, then Overpass, skipping an upstream that is cooling down. Throws when neither answers. */
async function fetchUpstream(
  kind: DiscoverKind,
  q: SnappedQuery,
  deps: DiscoverDeps
): Promise<CachedDiscover> {
  let lastErr: unknown = new Error('all upstreams cooling down');
  if (deps.now() >= cooldownUntil.postpass) {
    try {
      const features = await queryPostpassFeatures(buildPostpassSql(kind, q.bbox, q.limit), { fetchImpl: deps.fetchImpl });
      return { v: DISCOVER_CACHE_VERSION, fetchedAt: deps.now(), source: 'postpass', candidates: candidatesFromPostpass(kind, features) };
    } catch (err) {
      lastErr = err;
      noteFailure('postpass', err, deps.now());
      console.warn('[discover] postpass failed:', err instanceof Error ? err.message : err);
    }
  }
  if (deps.now() >= cooldownUntil.overpass) {
    try {
      const elements = await queryOverpassElements(buildOverpassQuery(kind, q.bbox, q.limit), { fetchImpl: deps.fetchImpl });
      return { v: DISCOVER_CACHE_VERSION, fetchedAt: deps.now(), source: 'overpass', candidates: candidatesFromOverpass(kind, elements) };
    } catch (err) {
      lastErr = err;
      noteFailure('overpass', err, deps.now());
      console.warn('[discover] overpass fallback failed:', err instanceof Error ? err.message : err);
    }
  }
  throw lastErr;
}

export async function handleDiscover(request: Request, deps: DiscoverDeps): Promise<Response> {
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

  const requested: [number, number, number, number] = [south, west, north, east];
  const snapped = snapDiscoverBbox(requested);
  const key = discoverCacheKey(new URL(request.url).origin, kind, snapped);
  const entry = await readCache(deps.cache, key);
  const noStore = { 'Cache-Control': 'no-store' };

  if (entry && deps.now() - entry.fetchedAt < DISCOVER_FRESH_SECONDS * 1000) {
    return Response.json(
      { candidates: clipToBbox(entry.candidates, requested), source: entry.source, cache: 'hit' },
      { status: 200, headers: noStore }
    );
  }

  try {
    const fresh = await fetchUpstream(kind, snapped, deps);
    await writeCache(deps.cache, key, fresh);
    return Response.json(
      { candidates: clipToBbox(fresh.candidates, requested), source: fresh.source },
      { status: 200, headers: noStore }
    );
  } catch {
    if (entry) {
      return Response.json(
        { candidates: clipToBbox(entry.candidates, requested), source: entry.source, cache: 'stale', stale: true },
        { status: 200, headers: noStore }
      );
    }
    return Response.json({ candidates: [], fallback: true }, { status: 200, headers: noStore });
  }
}

export function POST(request: Request): Promise<Response> {
  return handleDiscover(request, { cache: defaultCache(), now: () => Date.now() });
}
