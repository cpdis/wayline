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
const stadiaEnv = { STADIA_API_KEY: 'key' } as PoiEnv;
const noKey = {} as PoiEnv;
const feature = (properties: Record<string, unknown>, coordinates: unknown[] = [-121.3, 44.05]) => ({
  geometry: { type: 'Point', coordinates },
  properties,
});
const deps = (fetchImpl: FetchLike, denied: Response | null = null) => ({
  fetchImpl: vi.fn(fetchImpl),
  checkPro: async () => denied,
});

describe('POST /api/geocode', () => {
  afterEach(() => vi.restoreAllMocks());

  it('searches Stadia near the file, with the key in a header', async () => {
    const d = deps(async () => Response.json({ features: [feature({ label: '12 Main St, Bend, OR, USA' })] }));
    const res = await handleGeocodeRequest(request({ q: ' 12  Main St ', near: { lng: -121.3, lat: 44 } }), stadiaEnv, d);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ results: [{ label: '12 Main St, Bend, OR, USA', lng: -121.3, lat: 44.05 }] });
    const [input, init] = d.fetchImpl.mock.calls[0]!;
    const url = new URL(input);
    expect(url.host).toBe('api.stadiamaps.com');
    expect(url.searchParams.get('text')).toBe('12 Main St');
    expect(url.searchParams.get('focus.point.lat')).toBe('44');
    expect(url.searchParams.get('focus.point.lon')).toBe('-121.3');
    expect(input).not.toContain('key');
    expect((init!.headers as Record<string, string>).Authorization).toBe('Stadia-Auth key');
  });

  it('falls back to Photon when Stadia fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const d = deps(async (input) =>
      input.includes('stadiamaps')
        ? new Response('', { status: 429 })
        : Response.json({
            features: [feature({ housenumber: '12', street: 'Main St', city: 'Bend', state: 'Oregon', country: 'United States' })],
          })
    );
    const res = await handleGeocodeRequest(request({ q: '12 Main St' }), stadiaEnv, d);
    expect(await res.json()).toMatchObject({ results: [{ label: '12 Main St, Bend, Oregon, United States' }] });
    expect(d.fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('answers 503 when every search service fails, and never logs the address', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const d = deps(async () => new Response('', { status: 500 }));
    const res = await handleGeocodeRequest(request({ q: 'Secret Street' }), noKey, d);
    expect(res.status).toBe(503);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('Secret');
  });

  it('refuses free users before spending a search', async () => {
    const d = deps(async () => Response.json({ features: [] }), Response.json({ error: 'Pro' }, { status: 402 }));
    const res = await handleGeocodeRequest(request({ q: '12 Main St' }), stadiaEnv, d);
    expect(res.status).toBe(402);
    expect(d.fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects bad input and other methods', async () => {
    const d = deps(async () => Response.json({ features: [] }));
    for (const body of ['nope', {}, { q: 'a' }, { q: 'x'.repeat(201) }]) {
      expect((await handleGeocodeRequest(request(body), stadiaEnv, d)).status).toBe(400);
    }
    const get = new Request('https://wayline.run/api/geocode', { headers: { Origin: 'https://wayline.run' } });
    expect((await handleGeocodeRequest(get, stadiaEnv, d)).status).toBe(405);
    expect(d.fetchImpl).not.toHaveBeenCalled();
  });

  it('drops results without a usable position or name', async () => {
    const d = deps(async () =>
      Response.json({ features: [feature({ label: 'Bad' }, ['x', 1]), feature({}), feature({ label: 'Good' })] })
    );
    const res = await handleGeocodeRequest(request({ q: 'park' }), stadiaEnv, d);
    expect(((await res.json()) as { results: unknown[] }).results).toHaveLength(1);
  });
});
