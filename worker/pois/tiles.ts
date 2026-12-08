/**
 * Pure pieces of GET /api/pois (plan Part B Wave 2 item 5, A7.1, review item 6): request
 * validation, the 0.05° tile grid, cache keys, upstream queries and parsing, and assembly.
 *
 * Grid arithmetic is done in integer micro-degrees so tile edges are exact (0.15 / 0.05 in
 * floating point is 2.9999999999999996, which would put a point on an edge into the wrong tile).
 * Tiles are half-open: a tile owns [minLng, maxLng) × [minLat, maxLat), so every point belongs to
 * exactly one tile and features are never counted twice across neighbours.
 */
import type { OverpassElement, PostpassFeature } from '../../api/_overpass';

export const POI_TYPES = ['water', 'toilet', 'cafe'] as const;
export type PoiType = (typeof POI_TYPES)[number];

/** Grid step in micro-degrees (0.05°, ~5.5 km north–south). */
export const TILE_MICRODEG = 50_000;
const MICRO = 1_000_000;
/** Largest accepted bbox per axis, in degrees (review item 6: max 0.15° × 0.15°). */
export const MAX_BBOX_SPAN_DEG = 0.15;
/** Upstream feature cap per tile (a dense city-centre tile has a few hundred cafes). */
export const MAX_FEATURES_PER_TILE = 400;
/** Bump to invalidate every cached tile after a query or schema change. */
export const POI_CACHE_VERSION = 'v1';

export interface Poi {
  id: string;
  type: PoiType;
  lng: number;
  lat: number;
  name?: string;
}

export interface Tile {
  /** Integer tile column / row on the 0.05° grid (may be negative). */
  x: number;
  y: number;
}

export interface Bbox {
  minLng: number;
  minLat: number;
  maxLng: number;
  maxLat: number;
}

export interface PoiQuery {
  bbox: Bbox;
  /** Sorted, unique. */
  types: PoiType[];
}

export type ValidationResult = { ok: true; query: PoiQuery } | { ok: false; error: string };

const NUMBER_RE = /^-?\d{1,3}(\.\d{1,9})?$/;

/** Strict parse of `?bbox=minLng,minLat,maxLng,maxLat&types=water,toilet,cafe`. */
export function parsePoiQuery(params: URLSearchParams): ValidationResult {
  for (const key of params.keys()) {
    if (key !== 'bbox' && key !== 'types') return { ok: false, error: `Unknown parameter "${key}"` };
  }
  if (params.getAll('bbox').length !== 1) return { ok: false, error: 'Exactly one bbox is required' };
  const parts = (params.get('bbox') ?? '').split(',');
  if (parts.length !== 4 || parts.some((p) => !NUMBER_RE.test(p))) {
    return { ok: false, error: 'bbox must be minLng,minLat,maxLng,maxLat in decimal degrees' };
  }
  const [minLng, minLat, maxLng, maxLat] = parts.map(Number) as [number, number, number, number];
  if (minLng < -180 || maxLng > 180 || minLat < -90 || maxLat > 90) {
    return { ok: false, error: 'bbox is outside the valid coordinate range' };
  }
  if (maxLng <= minLng || maxLat <= minLat) {
    return { ok: false, error: 'bbox must have maxLng > minLng and maxLat > minLat' };
  }
  // Compare in micro-degrees so exactly 0.15° is accepted despite float error.
  const maxSpan = Math.round(MAX_BBOX_SPAN_DEG * MICRO);
  if (
    Math.round(maxLng * MICRO) - Math.round(minLng * MICRO) > maxSpan ||
    Math.round(maxLat * MICRO) - Math.round(minLat * MICRO) > maxSpan
  ) {
    return { ok: false, error: `bbox is too large (max ${MAX_BBOX_SPAN_DEG}° × ${MAX_BBOX_SPAN_DEG}°); zoom in` };
  }

  const typesParam = params.getAll('types');
  if (typesParam.length > 1) return { ok: false, error: 'types may be given once' };
  const rawTypes = typesParam.length === 0 ? [...POI_TYPES] : (typesParam[0] ?? '').split(',');
  const types = new Set<PoiType>();
  for (const t of rawTypes) {
    if (!(POI_TYPES as readonly string[]).includes(t)) {
      return { ok: false, error: `Unknown type "${t.slice(0, 20)}" (allowed: ${POI_TYPES.join(', ')})` };
    }
    types.add(t as PoiType);
  }
  if (types.size === 0) return { ok: false, error: 'At least one type is required' };
  return {
    ok: true,
    query: { bbox: { minLng, minLat, maxLng, maxLat }, types: POI_TYPES.filter((t) => types.has(t)) },
  };
}

function toMicro(deg: number): number {
  return Math.round(deg * MICRO);
}

/** Tile index of a coordinate (half-open: a value exactly on an edge belongs to the upper tile). */
export function tileIndex(deg: number): number {
  return Math.floor(toMicro(deg) / TILE_MICRODEG);
}

/** Every tile intersecting the bbox. A max edge exactly on a grid line does not add a tile. */
export function tilesForBbox(bbox: Bbox): Tile[] {
  const x0 = tileIndex(bbox.minLng);
  const y0 = tileIndex(bbox.minLat);
  // Upper edges are exclusive: step back one micro-degree before indexing.
  const x1 = Math.floor((toMicro(bbox.maxLng) - 1) / TILE_MICRODEG);
  const y1 = Math.floor((toMicro(bbox.maxLat) - 1) / TILE_MICRODEG);
  const tiles: Tile[] = [];
  for (let y = y0; y <= Math.max(y0, y1); y++) {
    for (let x = x0; x <= Math.max(x0, x1); x++) tiles.push({ x, y });
  }
  return tiles;
}

export function tileBbox(tile: Tile): Bbox {
  return {
    minLng: (tile.x * TILE_MICRODEG) / MICRO,
    minLat: (tile.y * TILE_MICRODEG) / MICRO,
    maxLng: ((tile.x + 1) * TILE_MICRODEG) / MICRO,
    maxLat: ((tile.y + 1) * TILE_MICRODEG) / MICRO,
  };
}

export function tileId(tile: Tile): string {
  return `${tile.x},${tile.y}`;
}

export function pointInTile(tile: Tile, lng: number, lat: number): boolean {
  return tileIndex(lng) === tile.x && tileIndex(lat) === tile.y;
}

/**
 * Cache key for one tile and type set. Deliberately contains nothing user-specific: the Pro check
 * happens before any lookup and the cached object is upstream-derived data shared by everyone.
 */
export function tileCacheKey(origin: string, tile: Tile, types: readonly PoiType[]): string {
  return `${origin}/api/pois/__cache/${POI_CACHE_VERSION}/${[...types].sort().join('+')}/${tile.x}/${tile.y}`;
}

// --- Upstream queries --------------------------------------------------------------------------------

function sqlConditions(types: readonly PoiType[]): string[] {
  const out: string[] = [];
  if (types.includes('water')) {
    out.push(
      `((tags->>'amenity' IN ('drinking_water', 'water_point') OR (tags->>'man_made' = 'water_tap' AND tags->>'drinking_water' = 'yes')) AND COALESCE(tags->>'drinking_water', '') <> 'no')`
    );
  }
  if (types.includes('toilet')) out.push(`tags->>'amenity' = 'toilets'`);
  if (types.includes('cafe')) out.push(`tags->>'amenity' = 'cafe'`);
  return out;
}

/** Postpass SQL for one tile: points and polygons (as a point on their surface). */
export function buildPoiPostpassSql(tile: Tile, types: readonly PoiType[]): string {
  const b = tileBbox(tile);
  const f = (v: number) => v.toFixed(5);
  return `SELECT
  ST_PointOnSurface(geom) AS geom,
  tags->>'amenity' AS amenity,
  tags->>'man_made' AS man_made,
  tags->>'name' AS name
FROM postpass_pointpolygon
WHERE geom && ST_MakeEnvelope(${f(b.minLng)}, ${f(b.minLat)}, ${f(b.maxLng)}, ${f(b.maxLat)}, 4326)
  AND (${sqlConditions(types).join('\n    OR ')})
  AND COALESCE(tags->>'access', '') NOT IN ('private', 'no', 'customers')
LIMIT ${MAX_FEATURES_PER_TILE}`;
}

/** Overpass QL fallback for one tile. */
export function buildPoiOverpassQuery(tile: Tile, types: readonly PoiType[]): string {
  const b = tileBbox(tile);
  const box = `${b.minLat.toFixed(5)},${b.minLng.toFixed(5)},${b.maxLat.toFixed(5)},${b.maxLng.toFixed(5)}`;
  const lines: string[] = [];
  if (types.includes('water')) {
    lines.push(`  nwr["amenity"~"^(drinking_water|water_point)$"](${box});`);
    lines.push(`  nwr["man_made"="water_tap"]["drinking_water"="yes"](${box});`);
  }
  if (types.includes('toilet')) lines.push(`  nwr["amenity"="toilets"](${box});`);
  if (types.includes('cafe')) lines.push(`  nwr["amenity"="cafe"](${box});`);
  return `[out:json][timeout:10];
(
${lines.join('\n')}
);
out center ${MAX_FEATURES_PER_TILE};`;
}

/** Maps OSM tags to a POI type within the requested set, or null. */
export function classifyPoiTags(
  tags: { amenity?: string | null; man_made?: string | null; drinking_water?: string | null },
  types: readonly PoiType[]
): PoiType | null {
  const amenity = tags.amenity ?? '';
  if (
    types.includes('water') &&
    tags.drinking_water !== 'no' &&
    (amenity === 'drinking_water' || amenity === 'water_point' || tags.man_made === 'water_tap')
  ) {
    return 'water';
  }
  if (types.includes('toilet') && amenity === 'toilets') return 'toilet';
  if (types.includes('cafe') && amenity === 'cafe') return 'cafe';
  return null;
}

/** Stable id from type and position (6 dp ≈ 0.1 m), identical whichever tile or source saw it. */
export function poiId(type: PoiType, lng: number, lat: number): string {
  return `${type}:${lat.toFixed(6)},${lng.toFixed(6)}`;
}

function cleanName(name: unknown): string | undefined {
  if (typeof name !== 'string') return undefined;
  const trimmed = name.replace(/\s+/g, ' ').trim();
  return trimmed ? trimmed.slice(0, 80) : undefined;
}

function makePoi(type: PoiType, lng: number, lat: number, name: unknown): Poi {
  const r = (v: number) => Math.round(v * MICRO) / MICRO;
  const poi: Poi = { id: poiId(type, lng, lat), type, lng: r(lng), lat: r(lat) };
  const n = cleanName(name);
  if (n) poi.name = n;
  return poi;
}

export function poisFromPostpass(features: readonly PostpassFeature[], tile: Tile, types: readonly PoiType[]): Poi[] {
  const out: Poi[] = [];
  for (const f of features) {
    const c = f.geometry?.coordinates;
    if (!Array.isArray(c) || c.length < 2) continue;
    const [lng, lat] = c;
    if (typeof lng !== 'number' || typeof lat !== 'number' || !Number.isFinite(lng) || !Number.isFinite(lat)) continue;
    if (!pointInTile(tile, lng, lat)) continue;
    const props = f.properties ?? {};
    const type = classifyPoiTags({ amenity: props.amenity, man_made: props.man_made }, types);
    if (type) out.push(makePoi(type, lng, lat, props.name));
  }
  return dedupePois(out);
}

export function poisFromOverpass(elements: readonly OverpassElement[], tile: Tile, types: readonly PoiType[]): Poi[] {
  const out: Poi[] = [];
  for (const el of elements) {
    const lat = el.center?.lat ?? el.lat;
    const lng = el.center?.lon ?? el.lon;
    if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (!pointInTile(tile, lng, lat)) continue;
    const tags = el.tags ?? {};
    if (tags.access === 'private' || tags.access === 'no' || tags.access === 'customers') continue;
    const type = classifyPoiTags(tags, types);
    if (type) out.push(makePoi(type, lng, lat, tags.name));
  }
  return dedupePois(out);
}

/** First occurrence wins; a later duplicate only contributes a name the first lacked. */
export function dedupePois(pois: readonly Poi[]): Poi[] {
  const byId = new Map<string, Poi>();
  for (const p of pois) {
    const prev = byId.get(p.id);
    if (!prev) byId.set(p.id, { ...p });
    else if (!prev.name && p.name) prev.name = p.name;
  }
  return [...byId.values()];
}

// --- Cached tile payload --------------------------------------------------------------------------------

export interface CachedTile {
  v: typeof POI_CACHE_VERSION;
  fetchedAt: number;
  source: 'postpass' | 'overpass';
  pois: Poi[];
}

/** Validates a cached body; anything unexpected is treated as a miss. */
export function parseCachedTile(body: unknown): CachedTile | null {
  if (typeof body !== 'object' || body === null) return null;
  const t = body as Partial<CachedTile>;
  if (t.v !== POI_CACHE_VERSION || typeof t.fetchedAt !== 'number' || !Array.isArray(t.pois)) return null;
  if (t.source !== 'postpass' && t.source !== 'overpass') return null;
  return t as CachedTile;
}

export const OSM_ATTRIBUTION = '© OpenStreetMap contributors';
export const OSM_LICENSE = 'ODbL 1.0 (https://www.openstreetmap.org/copyright)';
