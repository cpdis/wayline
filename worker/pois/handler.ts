/**
 * GET /api/pois?bbox=minLng,minLat,maxLng,maxLat&types=water,toilet,cafe  (Wayline Pro)
 *
 * Order of checks: origin guard + per-IP rate limit, strict validation, Pro entitlement, and only
 * then the shared tile cache. The request is snapped to 0.05° tiles; each tile (per type set) is
 * cached in `caches.default` and fetched from Postpass, falling back to Overpass, with at most
 * MAX_CONCURRENT_UPSTREAM tile fetches in flight per request.
 *
 * Freshness: a tile is fresh for 7 days. Cached copies are kept longer (STALE_KEEP_SECONDS) so a
 * stale copy can be served when the upstreams fail or throttle; failures are never cached.
 */
import { guardApiRequest } from '../../api/_guard';
import {
  OVERPASS_FALLBACK_ENDPOINT,
  POSTPASS_ENDPOINT,
  queryOverpassElements,
  queryPostpassFeatures,
  type FetchLike,
} from '../../api/_overpass';
import type { Env } from '../env';
import { requireProUser } from '../lib/auth';
import { isLoopback, type RoomEnv } from '../room/access';
import { identityFor, productionIdentity } from '../room/identity';
import {
  buildPoiOverpassQuery,
  buildPoiPostpassSql,
  dedupePois,
  OSM_ATTRIBUTION,
  OSM_LICENSE,
  parseCachedTile,
  parsePoiQuery,
  poisFromOverpass,
  poisFromPostpass,
  POI_CACHE_VERSION,
  tileCacheKey,
  tileId,
  tilesForBbox,
  type CachedTile,
  type Poi,
  type PoiType,
  type Tile,
} from './tiles';

export const FRESH_SECONDS = 7 * 24 * 3600;
/** How long the edge may keep a copy, so stale-on-error has something to serve. */
export const STALE_KEEP_SECONDS = 30 * 24 * 3600;
export const MAX_CONCURRENT_UPSTREAM = 4;
/** Upper bound for one request's upstream work; tiles not done by then count as failed. */
export const REQUEST_DEADLINE_MS = 15_000;
export const RETRY_AFTER_SECONDS = 60;
const RATE_LIMIT_PER_MINUTE = 60;

export type PoiEnv = Env &
  RoomEnv & {
    /**
     * Local smoke tests only: loopback base URL of a fake Postpass/Overpass (`/postpass`,
     * `/overpass`). Ignored unless its host is 127.0.0.1 or localhost.
     */
    POI_TEST_UPSTREAM_URL?: string;
    /** Local smoke tests only: freshness override in seconds, honoured only on a loopback request. */
    POI_TEST_FRESH_SECONDS?: string;
  };

export interface PoiDeps {
  fetchImpl: FetchLike;
  /** Null disables caching (and therefore stale-on-error). */
  cache: Cache | null;
  now: () => number;
  /** Returns null when the caller may use Pro features, otherwise the 401/402 response. */
  checkPro: (request: Request, env: PoiEnv) => Promise<Response | null>;
  waitUntil: (p: Promise<unknown>) => void;
  postpassEndpoint: string;
  overpassEndpoint: string;
  /** How long a cached tile counts as fresh. FRESH_SECONDS outside local smoke tests. */
  freshSeconds: number;
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

/** requireProUser, or the loopback-only `Bearer test:<id>:<pro|free>` stand-in (ROOM_TEST_AUTH). */
export async function defaultCheckPro(request: Request, env: PoiEnv): Promise<Response | null> {
  const identity = identityFor(request, env);
  if (identity === productionIdentity) {
    const result = await requireProUser(request, env);
    return result instanceof Response ? result : null;
  }
  const user = await identity.getUser(request, env);
  if (!user) return Response.json({ error: 'Sign in required' }, { status: 401 });
  if (!(await identity.isPro(user.userId, env))) {
    return Response.json({ error: 'Wayline Pro required', code: 'pro_required' }, { status: 402 });
  }
  return null;
}

/** Loopback-only upstream override (same rule as POLAR_API_URL); anything else is ignored. */
export function upstreamEndpoints(env: PoiEnv): { postpass: string; overpass: string } {
  const raw = (env.POI_TEST_UPSTREAM_URL ?? '').trim();
  if (raw) {
    try {
      const url = new URL(raw);
      if ((url.protocol === 'http:' || url.protocol === 'https:') && isLoopback(url.hostname)) {
        return { postpass: `${url.origin}/postpass`, overpass: `${url.origin}/overpass` };
      }
    } catch {
      // fall through to the public endpoints
    }
  }
  return { postpass: POSTPASS_ENDPOINT, overpass: OVERPASS_FALLBACK_ENDPOINT };
}

function defaultCache(): Cache | null {
  try {
    return typeof caches !== 'undefined' && caches.default ? caches.default : null;
  } catch {
    return null;
  }
}

/** FRESH_SECONDS, or the loopback-only POI_TEST_FRESH_SECONDS override (1 s to 1 day). */
export function freshSecondsFor(env: PoiEnv, request: Request): number {
  const override = Number(env.POI_TEST_FRESH_SECONDS);
  if (env.POI_TEST_FRESH_SECONDS && isLoopback(new URL(request.url).hostname) && override >= 1 && override <= 86_400) {
    return override;
  }
  return FRESH_SECONDS;
}

export function productionDeps(env: PoiEnv, ctx: ExecutionContext, request: Request): PoiDeps {
  const endpoints = upstreamEndpoints(env);
  return {
    fetchImpl: (input, init) => fetch(input, init),
    cache: defaultCache(),
    now: () => Date.now(),
    checkPro: defaultCheckPro,
    waitUntil: (p) => ctx.waitUntil(p),
    postpassEndpoint: endpoints.postpass,
    overpassEndpoint: endpoints.overpass,
    freshSeconds: freshSecondsFor(env, request),
  };
}

type TileOutcome =
  | { status: 'hit' | 'miss' | 'stale'; tile: Tile; pois: Poi[] }
  | { status: 'failed'; tile: Tile };

async function readCache(cache: Cache | null, key: string): Promise<CachedTile | null> {
  if (!cache) return null;
  try {
    const hit = await cache.match(new Request(key));
    if (!hit) return null;
    return parseCachedTile(await hit.json());
  } catch {
    return null;
  }
}

function cacheResponse(tile: CachedTile): Response {
  return new Response(JSON.stringify(tile), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${STALE_KEEP_SECONDS}` },
  });
}

/** Fetches one tile upstream: Postpass, then Overpass. Throws when both fail. */
async function fetchTile(
  tile: Tile,
  types: readonly PoiType[],
  deps: PoiDeps,
  signal: AbortSignal
): Promise<CachedTile> {
  try {
    const features = await queryPostpassFeatures(buildPoiPostpassSql(tile, types), {
      endpoint: deps.postpassEndpoint,
      fetchImpl: deps.fetchImpl,
      signal,
    });
    return { v: POI_CACHE_VERSION, fetchedAt: deps.now(), source: 'postpass', pois: poisFromPostpass(features, tile, types) };
  } catch (err) {
    if (signal.aborted) throw err;
    console.warn('[pois] postpass failed:', err instanceof Error ? err.message : err);
  }
  const elements = await queryOverpassElements(buildPoiOverpassQuery(tile, types), {
    endpoint: deps.overpassEndpoint,
    fetchImpl: deps.fetchImpl,
    signal,
  });
  return { v: POI_CACHE_VERSION, fetchedAt: deps.now(), source: 'overpass', pois: poisFromOverpass(elements, tile, types) };
}

/** Runs `tasks` with at most `limit` in flight. */
async function runLimited<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const results: T[] = new Array<T>(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await (tasks[i] as () => Promise<T>)();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

export async function handlePoisRequest(request: Request, env: PoiEnv, deps: PoiDeps): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });

  const blocked = await guardApiRequest(request, 'pois', RATE_LIMIT_PER_MINUTE);
  if (blocked) return blocked;

  const url = new URL(request.url);
  const parsed = parsePoiQuery(url.searchParams);
  if (!parsed.ok) return json({ error: parsed.error, code: 'invalid_request' }, 400);

  // Entitlement before any cache access: the cache is shared and never sees user data.
  const denied = await deps.checkPro(request, env);
  if (denied) {
    const headers = new Headers(denied.headers);
    headers.set('Cache-Control', 'no-store');
    return new Response(denied.body, { status: denied.status, headers });
  }

  const { types } = parsed.query;
  const tiles = tilesForBbox(parsed.query.bbox);
  const now = deps.now();

  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), REQUEST_DEADLINE_MS);
  let tripped = false;

  try {
    const cached = await Promise.all(
      tiles.map((t) => readCache(deps.cache, tileCacheKey(url.origin, t, types)))
    );

    const outcomes = await runLimited<TileOutcome>(
      tiles.map((tile, i) => async () => {
        const entry = cached[i] ?? null;
        if (entry && now - entry.fetchedAt < deps.freshSeconds * 1000) {
          return { status: 'hit', tile, pois: entry.pois };
        }
        // Once both upstreams have failed for one tile, do not hammer them for the rest.
        if (tripped || deadline.signal.aborted) {
          return entry ? { status: 'stale', tile, pois: entry.pois } : { status: 'failed', tile };
        }
        try {
          const fresh = await fetchTile(tile, types, deps, deadline.signal);
          if (deps.cache) {
            const key = tileCacheKey(url.origin, tile, types);
            deps.waitUntil(deps.cache.put(new Request(key), cacheResponse(fresh)).catch(() => undefined));
          }
          return { status: 'miss', tile, pois: fresh.pois };
        } catch (err) {
          tripped = true;
          console.warn('[pois] tile failed:', tileId(tile), err instanceof Error ? err.message : err);
          if (entry) return { status: 'stale', tile, pois: entry.pois };
          return { status: 'failed', tile };
        }
      }),
      MAX_CONCURRENT_UPSTREAM
    );

    const failed = outcomes.filter((o) => o.status === 'failed');
    if (failed.length === outcomes.length) {
      return json(
        {
          error: 'Map points of interest are temporarily unavailable (OpenStreetMap services are busy). Try again in a minute.',
          code: 'upstream_unavailable',
          retryAfter: RETRY_AFTER_SECONDS,
        },
        503,
        { 'Retry-After': String(RETRY_AFTER_SECONDS) }
      );
    }

    const features = dedupePois(outcomes.flatMap((o) => (o.status === 'failed' ? [] : o.pois)));
    const count = (s: TileOutcome['status']) => outcomes.filter((o) => o.status === s).length;
    const body: Record<string, unknown> = {
      features,
      types,
      tiles: outcomes.map((o) => tileId(o.tile)),
      attribution: OSM_ATTRIBUTION,
      license: OSM_LICENSE,
    };
    if (count('stale') > 0) body.stale = true;
    if (failed.length > 0) {
      body.incomplete = true;
      body.missingTiles = failed.map((o) => tileId(o.tile));
      body.retryAfter = RETRY_AFTER_SECONDS;
    }
    return json(body, 200, {
      // Pro-only response: the browser may keep it briefly, shared caches may not.
      'Cache-Control': failed.length > 0 ? 'no-store' : 'private, max-age=300',
      'X-Wayline-Poi-Cache': `hit=${count('hit')};miss=${count('miss')};stale=${count('stale')};failed=${failed.length}`,
    });
  } finally {
    clearTimeout(timer);
  }
}
