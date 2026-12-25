import type { LngLat } from './appendImport';

/** Client side of POST /api/geocode (worker/geocode/handler.ts): one search per press of Search. */
export interface PlaceResult {
  label: string;
  lng: number;
  lat: number;
}

export type PlaceSearchOutcome = { ok: true; results: PlaceResult[] } | { ok: false; message: string };

const UNAVAILABLE = 'Address search is not available right now. Pick the start on the map instead.';

function isPlace(value: unknown): value is PlaceResult {
  const p = value as Partial<PlaceResult> | null;
  return (
    typeof p?.label === 'string' && Number.isFinite(p.lng) && Number.isFinite(p.lat)
  );
}

export async function searchPlaces(
  q: string,
  near: LngLat | null,
  options: { token: string | null; signal?: AbortSignal; fetchImpl?: typeof fetch }
): Promise<PlaceSearchOutcome> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  try {
    const res = await (options.fetchImpl ?? fetch)('/api/geocode', {
      method: 'POST',
      headers,
      body: JSON.stringify({ q, near }),
      signal: options.signal,
    });
    if (res.status === 429) return { ok: false, message: 'Too many searches. Wait a minute, then try again.' };
    if (!res.ok) return { ok: false, message: UNAVAILABLE };
    const body = (await res.json()) as { results?: unknown };
    return { ok: true, results: Array.isArray(body.results) ? body.results.filter(isPlace) : [] };
  } catch (err) {
    if (options.signal?.aborted) throw err;
    return { ok: false, message: UNAVAILABLE };
  }
}
