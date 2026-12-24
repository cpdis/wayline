/**
 * POST /api/geocode { q, near?: { lng, lat } }  (Wayline Pro)
 *
 * Finds an address or place, for "Start from somewhere else" on import. Runs only when the user
 * presses Search, never per keystroke: a Stadia search costs 20 credits, and the public Photon
 * server used as a fallback allows occasional searches only. POST keeps addresses out of URLs and
 * therefore out of request logs; the text is never logged or cached here.
 */
import { readTextCapped } from '../../api/_body';
import { guardApiRequest } from '../../api/_guard';
import { OSM_USER_AGENT, type FetchLike } from '../../api/_overpass';
import { defaultCheckPro, type PoiEnv } from '../pois/handler';

const STADIA_SEARCH_URL = 'https://api.stadiamaps.com/geocoding/v1/search';
const PHOTON_SEARCH_URL = 'https://photon.komoot.io/api/';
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

type Props = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

function stadiaLabel(p: Props): string {
  return str(p.label) || str(p.name);
}

function photonLabel(p: Props): string {
  const street = [str(p.housenumber), str(p.street)].filter(Boolean).join(' ');
  const parts = [str(p.name), street, str(p.city), str(p.state), str(p.country)].filter(Boolean);
  return parts.filter((part, i) => parts.indexOf(part) === i).join(', ');
}

function readFeatures(body: unknown, label: (p: Props) => string): GeocodeResult[] {
  const features = (body as { features?: unknown } | null)?.features;
  if (!Array.isArray(features)) throw new Error('unexpected response');
  const out: GeocodeResult[] = [];
  for (const f of features as { geometry?: { coordinates?: unknown[] }; properties?: Props }[]) {
    const [lng, lat] = f?.geometry?.coordinates ?? [];
    const text = label(f?.properties ?? {}).slice(0, 200);
    if (!text || !isLngLat(lng, lat)) continue;
    if (out.some((r) => r.label === text)) continue;
    out.push({ label: text, lng: lng as number, lat: lat as number });
  }
  return out.slice(0, MAX_RESULTS);
}

async function search(query: GeocodeQuery, deps: GeocodeDeps, stadiaKey: string): Promise<GeocodeResult[] | null> {
  const run = async (url: URL, headers: Record<string, string>, label: (p: Props) => string) => {
    const res = await deps.fetchImpl(url.toString(), {
      headers: { Accept: 'application/json', ...headers },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return readFeatures(await res.json(), label);
  };

  if (stadiaKey) {
    const url = new URL(STADIA_SEARCH_URL);
    url.searchParams.set('text', query.q);
    url.searchParams.set('size', String(MAX_RESULTS));
    if (query.near) {
      url.searchParams.set('focus.point.lat', String(query.near.lat));
      url.searchParams.set('focus.point.lon', String(query.near.lng));
    }
    try {
      return await run(url, { Authorization: `Stadia-Auth ${stadiaKey}` }, stadiaLabel);
    } catch (err) {
      console.warn('[geocode] stadia failed:', err instanceof Error ? err.message : err);
    }
  }
  const url = new URL(PHOTON_SEARCH_URL);
  url.searchParams.set('q', query.q);
  url.searchParams.set('limit', String(MAX_RESULTS));
  if (query.near) {
    url.searchParams.set('lat', String(query.near.lat));
    url.searchParams.set('lon', String(query.near.lng));
  }
  try {
    return await run(url, { 'User-Agent': OSM_USER_AGENT }, photonLabel);
  } catch (err) {
    console.warn('[geocode] photon failed:', err instanceof Error ? err.message : err);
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

  // Before any upstream call: searches cost credits.
  const denied = await deps.checkPro(request, env);
  if (denied) {
    const headers = new Headers(denied.headers);
    headers.set('Cache-Control', 'no-store');
    return new Response(denied.body, { status: denied.status, headers });
  }

  const results = await search(query, deps, (env.STADIA_API_KEY ?? '').trim());
  if (!results) {
    return json({ error: 'Address search is not available right now.', code: 'upstream_unavailable' }, 503);
  }
  return json({ results }, 200);
}
