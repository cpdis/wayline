/**
 * Client side of the water / toilet / cafe overlay (GET /api/pois, Wayline Pro).
 *
 * The viewport is snapped to the same 0.05° tile grid as the Worker (worker/pois/tiles.ts; a test
 * keeps the two in step) so responses can be memoised per tile and a pan only asks for tiles it
 * has not seen. Requests are grouped into aligned 3 × 3 tile blocks, which never exceed the
 * Worker's 0.15° × 0.15° limit.
 */
export type PoiType = 'water' | 'toilet' | 'cafe';

export interface Poi {
  id: string;
  type: PoiType;
  lng: number;
  lat: number;
  name?: string;
}

export interface PoiTile {
  x: number;
  y: number;
}

export interface LngLatBoundsLike {
  west: number;
  south: number;
  east: number;
  north: number;
}

export const POI_TYPES: readonly PoiType[] = ['water', 'toilet', 'cafe'];
/** Below this zoom the overlay asks the user to zoom in instead of fetching. */
export const POI_MIN_ZOOM = 13.5;
/** Refuse viewports wider than this many tiles (very tall/wide screens at the minimum zoom). */
export const POI_MAX_VIEW_TILES = 36;
const TILE_MICRODEG = 50_000;
const MICRO = 1_000_000;
const BLOCK = 3;

export const POI_LABELS: Record<PoiType, string> = {
  water: 'Water fountain',
  toilet: 'Toilets',
  cafe: 'Cafe',
};

export const POI_COLORS: Record<PoiType, string> = {
  water: '#0284c7',
  toilet: '#7c3aed',
  cafe: '#b45309',
};

export function poiTileIndex(deg: number): number {
  return Math.floor(Math.round(deg * MICRO) / TILE_MICRODEG);
}

export function poiTileKey(t: PoiTile): string {
  return `${t.x},${t.y}`;
}

/** Tiles covering the bounds (upper edges exclusive), or null when there are too many. */
export function tilesForBounds(b: LngLatBoundsLike, maxTiles = POI_MAX_VIEW_TILES): PoiTile[] | null {
  const west = Math.max(-180, b.west);
  const east = Math.min(180, b.east);
  const south = Math.max(-85, b.south);
  const north = Math.min(85, b.north);
  if (!(east > west) || !(north > south)) return [];
  const x0 = poiTileIndex(west);
  const y0 = poiTileIndex(south);
  const x1 = Math.max(x0, Math.floor((Math.round(east * MICRO) - 1) / TILE_MICRODEG));
  const y1 = Math.max(y0, Math.floor((Math.round(north * MICRO) - 1) / TILE_MICRODEG));
  if ((x1 - x0 + 1) * (y1 - y0 + 1) > maxTiles) return null;
  const tiles: PoiTile[] = [];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) tiles.push({ x, y });
  return tiles;
}

export interface PoiRequestPlan {
  /** `minLng,minLat,maxLng,maxLat` with tile-aligned edges. */
  bbox: string;
  tiles: PoiTile[];
}

const fmt = (micro: number) => String(micro / MICRO);

/** Groups the tiles still missing into requests, each inside one aligned 3 × 3 block. */
export function planPoiRequests(tiles: readonly PoiTile[], has: (key: string) => boolean): PoiRequestPlan[] {
  const blocks = new Map<string, PoiTile[]>();
  for (const t of tiles) {
    if (has(poiTileKey(t))) continue;
    const key = `${Math.floor(t.x / BLOCK)},${Math.floor(t.y / BLOCK)}`;
    const list = blocks.get(key) ?? [];
    list.push(t);
    blocks.set(key, list);
  }
  const plans: PoiRequestPlan[] = [];
  for (const list of blocks.values()) {
    const xs = list.map((t) => t.x);
    const ys = list.map((t) => t.y);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const covered: PoiTile[] = [];
    for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) covered.push({ x, y });
    plans.push({
      bbox: [
        fmt(minX * TILE_MICRODEG),
        fmt(minY * TILE_MICRODEG),
        fmt((maxX + 1) * TILE_MICRODEG),
        fmt((maxY + 1) * TILE_MICRODEG),
      ].join(','),
      tiles: covered,
    });
  }
  return plans;
}

/** Splits a response's features over the tiles it covered (every tile gets an entry, maybe empty). */
export function splitByTile(features: readonly Poi[], tiles: readonly PoiTile[]): Map<string, Poi[]> {
  const out = new Map<string, Poi[]>();
  for (const t of tiles) out.set(poiTileKey(t), []);
  for (const f of features) {
    const list = out.get(`${poiTileIndex(f.lng)},${poiTileIndex(f.lat)}`);
    if (list) list.push(f);
  }
  return out;
}

export function isPoi(value: unknown): value is Poi {
  if (typeof value !== 'object' || value === null) return false;
  const p = value as Record<string, unknown>;
  return (
    typeof p.id === 'string' &&
    (POI_TYPES as readonly unknown[]).includes(p.type) &&
    typeof p.lng === 'number' &&
    Number.isFinite(p.lng) &&
    typeof p.lat === 'number' &&
    Number.isFinite(p.lat) &&
    (p.name === undefined || typeof p.name === 'string')
  );
}

/**
 * Comment text for "Pin to route". The leading label is what garminCourse.ts maps to the course
 * point type (WATER, TOILET, FOOD) whatever the place is called.
 */
export function poiPinText(poi: Pick<Poi, 'type' | 'name'>): string {
  const label = POI_LABELS[poi.type];
  const name = poi.name?.replace(/\s+/g, ' ').trim();
  return name && name.toLowerCase() !== label.toLowerCase() ? `${label} · ${name}` : label;
}

export type PoiFetchResult =
  | { ok: true; features: Poi[]; missingTiles: Set<string>; attribution: string }
  | { ok: false; status: number; message: string; retryAfterSec: number | null };

/** One GET /api/pois. Throws only on abort. */
export async function fetchPoiBlock(
  plan: PoiRequestPlan,
  options: { signal: AbortSignal; token: string | null; fetchImpl?: typeof fetch }
): Promise<PoiFetchResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let res: Response;
  try {
    res = await fetchImpl(`/api/pois?bbox=${plan.bbox}&types=${POI_TYPES.join(',')}`, {
      headers,
      signal: options.signal,
    });
  } catch (err) {
    if (options.signal.aborted) throw err;
    return { ok: false, status: 0, message: 'Could not reach Wayline', retryAfterSec: null };
  }
  const retryHeader = Number(res.headers.get('Retry-After'));
  const retryAfterSec = Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : null;
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    if (options.signal.aborted) throw new DOMException('Aborted', 'AbortError');
  }
  const json = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      message: typeof json.error === 'string' ? json.error : `HTTP ${res.status}`,
      retryAfterSec,
    };
  }
  const features = Array.isArray(json.features) ? json.features.filter(isPoi) : [];
  const missing = Array.isArray(json.missingTiles)
    ? new Set(json.missingTiles.filter((t): t is string => typeof t === 'string'))
    : new Set<string>();
  return {
    ok: true,
    features,
    missingTiles: missing,
    attribution: typeof json.attribution === 'string' ? json.attribution : '© OpenStreetMap contributors',
  };
}
