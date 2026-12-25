/**
 * POST /api/geocode { q, near?: { lng, lat } }  (Wayline Pro)
 *
 * Finds an address or place, for "Start from somewhere else" on import. Runs only when the user
 * presses Search, never per keystroke. Geoapify's free plan allows 3,000 searches a day, commercial
 * use and keeping the results, in return for a "Powered by Geoapify" link beside the search. There
 * is no fallback on purpose: the public OpenStreetMap geocoders are not meant for this.
 *
 * POST keeps addresses out of our own URLs and therefore out of request logs. Cloudflare's sampled
 * traces (wrangler.jsonc) can still hold the outgoing URL; the Privacy page says so.
 */
import { readTextCapped } from '../../api/_body';
import { guardApiRequest } from '../../api/_guard';
import type { FetchLike } from '../../api/_overpass';
import { defaultCheckPro, type PoiEnv } from '../pois/handler';

const GEOAPIFY_SEARCH_URL = 'https://api.geoapify.com/v1/geocode/search';
const MAX_BODY_BYTES = 2_000;
const MAX_QUERY_CHARS = 200;
const MAX_RESULTS = 5;
const RATE_LIMIT_PER_MINUTE = 20;
const UPSTREAM_TIMEOUT_MS = 6_000;

export interface GeocodeResult {
  label: string;
  lng: number;
  lat: number;
}

export interface GeocodeDeps {
  fetchImpl: FetchLike;
  /** Returns null when the caller may use Pro features, otherwise the 401/402 response. */
  checkPro: (request: Request, env: PoiEnv) => Promise<Response | null>;
}

export const productionGeocodeDeps: GeocodeDeps = {
  fetchImpl: (input, init) => fetch(input, init),
  checkPro: defaultCheckPro,
};

interface GeocodeQuery {
  q: string;
  near: { lng: number; lat: number } | null;
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

function isLngLat(lng: unknown, lat: unknown): boolean {
  return (
    typeof lng === 'number' && typeof lat === 'number' && Math.abs(lng) <= 180 && Math.abs(lat) <= 90
  );
}

function parseQuery(raw: string): GeocodeQuery | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null) return null;
  const { q, near } = body as { q?: unknown; near?: unknown };
  if (typeof q !== 'string') return null;
  const text = q.replace(/\s+/g, ' ').trim();
  if (text.length < 2 || text.length > MAX_QUERY_CHARS) return null;
  const at = (typeof near === 'object' && near !== null ? near : {}) as { lng?: unknown; lat?: unknown };
  return { q: text, near: isLngLat(at.lng, at.lat) ? { lng: at.lng as number, lat: at.lat as number } : null };
}

function readResults(body: unknown): GeocodeResult[] {
  const results = (body as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) throw new Error('unexpected response');
  const out: GeocodeResult[] = [];
  for (const r of results as ({ formatted?: unknown; lon?: unknown; lat?: unknown } | null)[]) {
    const label = typeof r?.formatted === 'string' ? r.formatted.trim().slice(0, 200) : '';
    if (!label || !isLngLat(r?.lon, r?.lat)) continue;
    if (out.some((o) => o.label === label)) continue;
    out.push({ label, lng: r!.lon as number, lat: r!.lat as number });
  }
  return out.slice(0, MAX_RESULTS);
}

/** Null when the search could not be made. */
async function search(query: GeocodeQuery, deps: GeocodeDeps, apiKey: string): Promise<GeocodeResult[] | null> {
  if (!apiKey) {
    console.warn('[geocode] GEOAPIFY_API_KEY is not set');
    return null;
  }
  const url = new URL(GEOAPIFY_SEARCH_URL);
  url.searchParams.set('text', query.q);
  url.searchParams.set('format', 'json');
  url.searchParams.set('limit', String(MAX_RESULTS));
  if (query.near) url.searchParams.set('bias', `proximity:${query.near.lng},${query.near.lat}`);
  url.searchParams.set('apiKey', apiKey);
  try {
    const res = await deps.fetchImpl(url.toString(), {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.warn(`[geocode] geoapify failed: HTTP ${res.status}`);
      return null;
    }
    return readResults(await res.json());
  } catch (err) {
    // The name only: a message could quote the URL, which holds the key and the address.
    console.warn('[geocode] geoapify failed:', err instanceof Error ? err.name : 'unknown error');
    return null;
  }
}

export async function handleGeocodeRequest(
  request: Request,
  env: PoiEnv,
  deps: GeocodeDeps = productionGeocodeDeps
): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });

  const blocked = await guardApiRequest(request, 'geocode', RATE_LIMIT_PER_MINUTE);
  if (blocked) return blocked;

  const query = parseQuery((await readTextCapped(request, MAX_BODY_BYTES)) ?? '');
  if (!query) return json({ error: 'Type an address or place name.', code: 'invalid_request' }, 400);

  // Before any upstream call: searches count against a daily quota.
  const denied = await deps.checkPro(request, env);
  if (denied) {
    const headers = new Headers(denied.headers);
    headers.set('Cache-Control', 'no-store');
    return new Response(denied.body, { status: denied.status, headers });
  }

  const results = await search(query, deps, (env.GEOAPIFY_API_KEY ?? '').trim());
  if (!results) {
    return json({ error: 'Address search is not available right now.', code: 'upstream_unavailable' }, 503);
  }
  return json({ results }, 200);
}
