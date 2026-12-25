import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FetchLike } from '../../api/_overpass';
import type { PoiEnv } from '../pois/handler';
import { handleGeocodeRequest } from './handler';

let ip = 0;
const request = (body: unknown, init: RequestInit = {}) =>
  new Request('https://wayline.run/api/geocode', {
    method: 'POST',
    headers: { Origin: 'https://wayline.run', 'X-Forwarded-For': `203.0.113.${ip++ % 250}` },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...init,
  });
const keyed = { GEOAPIFY_API_KEY: 'key' } as PoiEnv;
const noKey = {} as PoiEnv;
const place = (formatted?: string, lon: unknown = -121.3, lat: unknown = 44.05) => ({ formatted, lon, lat });
const deps = (fetchImpl: FetchLike, denied: Response | null = null) => ({
  fetchImpl: vi.fn(fetchImpl),
  checkPro: async () => denied,
});

describe('POST /api/geocode', () => {
  afterEach(() => vi.restoreAllMocks());

  it('searches Geoapify near the file', async () => {
    const d = deps(async () => Response.json({ results: [place('12 Main St, Bend, OR, USA')] }));
    const res = await handleGeocodeRequest(request({ q: ' 12  Main St ', near: { lng: -121.3, lat: 44 } }), keyed, d);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ results: [{ label: '12 Main St, Bend, OR, USA', lng: -121.3, lat: 44.05 }] });
    const url = new URL(d.fetchImpl.mock.calls[0]![0]);
    expect(url.host).toBe('api.geoapify.com');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      text: '12 Main St',
      format: 'json',
      limit: '5',
      bias: 'proximity:-121.3,44',
      apiKey: 'key',
    });
  });

  it('answers 503 when the search fails, tries nothing else, and logs neither address nor key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const fail of [
      async () => new Response('', { status: 429 }),
      async (input: string) => Promise.reject(new TypeError(`could not fetch ${input}`)),
    ]) {
      const d = deps(fail);
      const res = await handleGeocodeRequest(request({ q: 'Secret Street' }), { GEOAPIFY_API_KEY: 'k3y' } as PoiEnv, d);
      expect(res.status).toBe(503);
      expect(d.fetchImpl).toHaveBeenCalledTimes(1);
    }
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Secret|k3y/);
  });

  it('answers 503 without calling anyone when no key is set', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const d = deps(async () => Response.json({ results: [] }));
    expect((await handleGeocodeRequest(request({ q: '12 Main St' }), noKey, d)).status).toBe(503);
    expect(d.fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses free users before spending a search', async () => {
    const d = deps(async () => Response.json({ results: [] }), Response.json({ error: 'Pro' }, { status: 402 }));
    const res = await handleGeocodeRequest(request({ q: '12 Main St' }), keyed, d);
    expect(res.status).toBe(402);
    expect(d.fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects bad input and other methods', async () => {
    const d = deps(async () => Response.json({ results: [] }));
    for (const body of ['nope', {}, { q: 'a' }, { q: 'x'.repeat(201) }]) {
      expect((await handleGeocodeRequest(request(body), keyed, d)).status).toBe(400);
    }
    const get = new Request('https://wayline.run/api/geocode', { headers: { Origin: 'https://wayline.run' } });
    expect((await handleGeocodeRequest(get, keyed, d)).status).toBe(405);
    expect(d.fetchImpl).not.toHaveBeenCalled();
  });

  it('drops results without a usable position or name', async () => {
    const d = deps(async () =>
      Response.json({ results: [place('Bad', 'x', 1), place(), null, place('Good')] })
    );
    const res = await handleGeocodeRequest(request({ q: 'park' }), keyed, d);
    expect(((await res.json()) as { results: unknown[] }).results).toHaveLength(1);
  });
});
