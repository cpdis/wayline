import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FetchLike } from '../../api/_overpass';
import {
  FRESH_SECONDS,
  freshSecondsFor,
  handlePoisRequest,
  MAX_CONCURRENT_UPSTREAM,
  upstreamEndpoints,
  type PoiDeps,
  type PoiEnv,
} from './handler';

/** Minimal Cache API stand-in keyed by URL. */
class FakeCache {
  store = new Map<string, string>();
  puts: string[] = [];
  async match(req: Request): Promise<Response | undefined> {
    const body = this.store.get(req.url);
    return body === undefined ? undefined : new Response(body);
  }
  async put(req: Request, res: Response): Promise<void> {
    this.puts.push(req.url);
    this.store.set(req.url, await res.text());
  }
}

let ipCounter = 0;
function request(query: string, headers: Record<string, string> = {}): Request {
  ipCounter += 1;
  return new Request(`https://wayline.run/api/pois?${query}`, {
    headers: { Origin: 'https://wayline.run', 'X-Forwarded-For': `203.0.113.${ipCounter % 250}`, ...headers },
  });
}

const env = {} as PoiEnv;

interface Harness {
  deps: PoiDeps;
  cache: FakeCache;
  calls: string[];
  pending: Promise<unknown>[];
  setNow: (ms: number) => void;
}

function harness(fetchImpl: FetchLike, opts: { pro?: Response | null } = {}): Harness {
  const cache = new FakeCache();
  const pending: Promise<unknown>[] = [];
  let now = Date.UTC(2026, 11, 1);
  const calls: string[] = [];
  const deps: PoiDeps = {
    fetchImpl: async (input, init) => {
      calls.push(input);
      return fetchImpl(input, init);
    },
    cache: cache as unknown as Cache,
    now: () => now,
    checkPro: async () => opts.pro ?? null,
    waitUntil: (p) => pending.push(p),
    postpassEndpoint: 'https://postpass.test/interpreter',
    overpassEndpoint: 'https://overpass.test/interpreter',
    freshSeconds: FRESH_SECONDS,
  };
  return { deps, cache, calls, pending, setNow: (ms) => (now = ms) };
}

/** Postpass answers with one cafe at the south-west corner + 0.01° of the requested envelope. */
const postpassOk: FetchLike = async (input, init) => {
  if (!input.includes('postpass')) throw new Error('unexpected upstream');
  const sql = new URLSearchParams(String(init?.body)).get('data') ?? '';
  const m = /ST_MakeEnvelope\(([-\d.]+), ([-\d.]+),/.exec(sql);
  const lng = Number(m?.[1]) + 0.01;
  const lat = Number(m?.[2]) + 0.01;
  return Response.json({
    type: 'FeatureCollection',
    features: [{ geometry: { type: 'Point', coordinates: [lng, lat] }, properties: { amenity: 'cafe', name: 'Corner Cafe' } }],
  });
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /api/pois', () => {
  it('rejects a forbidden origin before anything else', async () => {
    const h = harness(postpassOk);
    const res = await handlePoisRequest(request('bbox=0,0,0.05,0.05', { Origin: 'https://evil.example' }), env, h.deps);
    expect(res.status).toBe(403);
    expect(h.calls).toHaveLength(0);
  });

  it('answers 400 for invalid input without checking entitlement or calling upstream', async () => {
    const checkPro = vi.fn(async () => null);
    const h = harness(postpassOk);
    h.deps.checkPro = checkPro;
    const res = await handlePoisRequest(request('bbox=0,0,1,1'), env, h.deps);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_request');
    expect(checkPro).not.toHaveBeenCalled();
    expect(h.calls).toHaveLength(0);
  });

  it('passes 401/402 through, uncached, with no cache or upstream access', async () => {
    for (const status of [401, 402]) {
      const h = harness(postpassOk, { pro: Response.json({ error: 'no' }, { status }) });
      const matchSpy = vi.spyOn(h.cache, 'match');
      const res = await handlePoisRequest(request('bbox=0,0,0.05,0.05'), env, h.deps);
      expect(res.status).toBe(status);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(matchSpy).not.toHaveBeenCalled();
      expect(h.calls).toHaveLength(0);
    }
  });

  it('fetches per tile, caches each tile, then serves the second call from cache', async () => {
    const h = harness(postpassOk);
    const res = await handlePoisRequest(request('bbox=0.01,0.01,0.09,0.04&types=cafe'), env, h.deps);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { features: unknown[]; attribution: string; tiles: string[] };
    expect(body.tiles).toEqual(['0,0', '1,0']);
    expect(body.features).toHaveLength(2);
    expect(body.attribution).toContain('OpenStreetMap');
    expect(res.headers.get('X-Wayline-Poi-Cache')).toBe('hit=0;miss=2;stale=0;failed=0');
    await Promise.all(h.pending);
    expect(h.cache.puts).toEqual([
      'https://wayline.run/api/pois/__cache/v1/cafe/0/0',
      'https://wayline.run/api/pois/__cache/v1/cafe/1/0',
    ]);

    const again = await handlePoisRequest(request('bbox=0.01,0.01,0.09,0.04&types=cafe'), env, h.deps);
    expect(again.headers.get('X-Wayline-Poi-Cache')).toBe('hit=2;miss=0;stale=0;failed=0');
    expect(h.calls).toHaveLength(2);
    expect(await again.json()).toEqual(body);
  });

  it('keys the cache by type set', async () => {
    const h = harness(postpassOk);
    await handlePoisRequest(request('bbox=0,0,0.05,0.05&types=cafe'), env, h.deps);
    await Promise.all(h.pending);
    const res = await handlePoisRequest(request('bbox=0,0,0.05,0.05&types=cafe,water'), env, h.deps);
    expect(res.headers.get('X-Wayline-Poi-Cache')).toBe('hit=0;miss=1;stale=0;failed=0');
  });

  it('falls back to Overpass when Postpass fails', async () => {
    const h = harness(async (input) => {
      if (input.includes('postpass')) return new Response('busy', { status: 504 });
      return Response.json({ elements: [{ type: 'node', id: 1, lat: 0.02, lon: 0.02, tags: { amenity: 'drinking_water' } }] });
    });
    const res = await handlePoisRequest(request('bbox=0,0,0.05,0.05&types=water'), env, h.deps);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { features: Array<{ type: string }> };
    expect(body.features).toEqual([{ id: 'water:0.020000,0.020000', type: 'water', lng: 0.02, lat: 0.02 }]);
  });

  it('serves stale tiles when upstream fails after the 7-day freshness window', async () => {
    let fail = false;
    const h = harness(async (input, init) => {
      if (fail) return new Response('<html>rate limited</html>', { status: 429 });
      return postpassOk(input, init);
    });
    await handlePoisRequest(request('bbox=0,0,0.05,0.05&types=cafe'), env, h.deps);
    await Promise.all(h.pending);
    h.setNow(Date.UTC(2026, 11, 1) + (FRESH_SECONDS + 60) * 1000);
    fail = true;
    const res = await handlePoisRequest(request('bbox=0,0,0.05,0.05&types=cafe'), env, h.deps);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { stale?: boolean; features: unknown[] };
    expect(body.stale).toBe(true);
    expect(body.features).toHaveLength(1);
    expect(res.headers.get('X-Wayline-Poi-Cache')).toBe('hit=0;miss=0;stale=1;failed=0');
  });

  it('answers 503 with Retry-After when nothing is cached and upstreams fail, and caches nothing', async () => {
    const h = harness(async () => new Response('Too many requests', { status: 429 }));
    const res = await handlePoisRequest(request('bbox=0,0,0.05,0.05'), env, h.deps);
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('60');
    expect(((await res.json()) as { code: string }).code).toBe('upstream_unavailable');
    await Promise.all(h.pending);
    expect(h.cache.puts).toHaveLength(0);
  });

  it('treats a 200 non-JSON Overpass page as a failure, not an empty success', async () => {
    const h = harness(async (input) =>
      input.includes('postpass') ? new Response('x', { status: 500 }) : new Response('<?xml version="1.0"?><osm/>')
    );
    const res = await handlePoisRequest(request('bbox=0,0,0.05,0.05'), env, h.deps);
    expect(res.status).toBe(503);
    expect(h.cache.puts).toHaveLength(0);
  });

  it('stops calling upstream after a tile fails both sources and reports missing tiles', async () => {
    const h = harness(async () => new Response('down', { status: 502 }));
    // Prime one tile so the response is partial rather than a 503.
    const ok = harness(postpassOk);
    await handlePoisRequest(request('bbox=0,0,0.05,0.05&types=cafe'), env, ok.deps);
    await Promise.all(ok.pending);
    h.cache.store = ok.cache.store;
    const res = await handlePoisRequest(request('bbox=0,0,0.15,0.15&types=cafe'), env, h.deps);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { incomplete: boolean; missingTiles: string[]; features: unknown[] };
    expect(body.incomplete).toBe(true);
    expect(body.missingTiles).toHaveLength(8);
    expect(body.features).toHaveLength(1);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    // At most the first wave of concurrent tiles hit upstream (2 calls each: Postpass + Overpass).
    expect(h.calls.length).toBeLessThanOrEqual(MAX_CONCURRENT_UPSTREAM * 2);
  });

  it('never has more than MAX_CONCURRENT_UPSTREAM tile fetches in flight', async () => {
    let inFlight = 0;
    let peak = 0;
    const h = harness(async (input, init) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return postpassOk(input, init);
    });
    const res = await handlePoisRequest(request('bbox=0.01,0.01,0.16,0.16&types=cafe'), env, h.deps);
    expect(res.status).toBe(200);
    expect(h.calls).toHaveLength(16);
    expect(peak).toBe(MAX_CONCURRENT_UPSTREAM);
  });

  it('ignores corrupt cache entries', async () => {
    const h = harness(postpassOk);
    h.cache.store.set('https://wayline.run/api/pois/__cache/v1/cafe/0/0', '{"v":"v0"}');
    const res = await handlePoisRequest(request('bbox=0,0,0.05,0.05&types=cafe'), env, h.deps);
    expect(res.headers.get('X-Wayline-Poi-Cache')).toBe('hit=0;miss=1;stale=0;failed=0');
  });
});

describe('upstreamEndpoints', () => {
  it('honours POI_TEST_UPSTREAM_URL only for loopback hosts', () => {
    expect(upstreamEndpoints({ POI_TEST_UPSTREAM_URL: 'http://127.0.0.1:9999' } as PoiEnv).postpass).toBe(
      'http://127.0.0.1:9999/postpass'
    );
    expect(upstreamEndpoints({ POI_TEST_UPSTREAM_URL: 'http://localhost:9' } as PoiEnv).overpass).toBe(
      'http://localhost:9/overpass'
    );
    for (const bad of ['https://evil.example', 'http://127.0.0.1.evil.example', 'not a url', 'file:///etc']) {
      expect(upstreamEndpoints({ POI_TEST_UPSTREAM_URL: bad } as PoiEnv).postpass).toContain('postpass.geofabrik.de');
    }
  });
});

describe('freshSecondsFor', () => {
  it('honours POI_TEST_FRESH_SECONDS only for loopback requests', () => {
    const testEnv = { POI_TEST_FRESH_SECONDS: '2' } as PoiEnv;
    expect(freshSecondsFor(testEnv, new Request('http://127.0.0.1:8787/api/pois'))).toBe(2);
    expect(freshSecondsFor(testEnv, new Request('https://wayline.run/api/pois'))).toBe(FRESH_SECONDS);
    expect(freshSecondsFor({} as PoiEnv, new Request('http://localhost/api/pois'))).toBe(FRESH_SECONDS);
    expect(freshSecondsFor({ POI_TEST_FRESH_SECONDS: '0' } as PoiEnv, new Request('http://localhost/'))).toBe(FRESH_SECONDS);
  });
});
