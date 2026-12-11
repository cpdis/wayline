import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BASE_LIMIT,
  DISCOVER_FRESH_SECONDS,
  MAX_LIMIT,
  POST,
  UPSTREAM_COOLDOWN_MS,
  discoverCacheKey,
  handleDiscover,
  resetDiscoverCooldowns,
  scoreSql,
  scoreTags,
  snapDiscoverBbox,
} from './discover';
import { OSM_USER_AGENT } from './_overpass';

let ip = 0;
function req(body: unknown): Request {
  ip += 1;
  return new Request('https://wayline.run/api/discover', {
    method: 'POST',
    headers: { Origin: 'https://wayline.run', 'X-Forwarded-For': `198.51.100.${ip % 250}` },
    body: JSON.stringify(body),
  });
}

const BBOX = [-31.96, 115.84, -31.95, 115.85];

/** In-memory stand-in for caches.default. */
class MemoryCache {
  store = new Map<string, string>();
  async match(r: Request): Promise<Response | undefined> {
    const v = this.store.get(r.url);
    return v === undefined ? undefined : new Response(v);
  }
  async put(r: Request, res: Response): Promise<void> {
    this.store.set(r.url, await res.text());
  }
}

function postpassOk(coords: [number, number] = [115.845, -31.955]) {
  return Response.json({ features: [{ geometry: { coordinates: coords }, properties: { highway: 'path', surface: 'dirt' } }] });
}

beforeEach(() => resetDiscoverCooldowns());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('/api/discover upstreams', () => {
  it('uses Postpass first, identifies Wayline with a contact address', async () => {
    const fetchMock = vi.fn(async () => postpassOk());
    vi.stubGlobal('fetch', fetchMock);
    const res = await POST(req({ kind: 'trails', bbox: BBOX }));
    const body = (await res.json()) as { source: string; candidates: Array<{ kind: string; score: number }> };
    expect(body.source).toBe('postpass');
    expect(body.candidates).toEqual([{ lng: 115.845, lat: -31.955, kind: 'dirt trail', score: 10 }]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://postpass.geofabrik.de/api/0.2/interpreter');
    const headers = init.headers as Record<string, string>;
    expect(headers.Referer).toBe('https://wayline.run');
    expect(headers['User-Agent']).toBe(OSM_USER_AGENT);
    expect(OSM_USER_AGENT).toMatch(/hello@wayline\.run/);
    const sql = new URLSearchParams(String(init.body)).get('data') ?? '';
    expect(sql).toContain('FROM postpass_line');
    // Snapped outward to the 0.001° grid.
    expect(sql).toContain('ST_MakeEnvelope(115.84000, -31.96000, 115.85000, -31.95000, 4326)');
  });

  it('falls back to Overpass, then to an empty 200 marked fallback', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('postpass')
          ? new Response('no', { status: 500 })
          : Response.json({ elements: [{ type: 'way', id: 1, center: { lat: -31.955, lon: 115.845 }, tags: { highway: 'service', service: 'alley' } }] })
      )
    );
    const res = await POST(req({ kind: 'laneways', bbox: BBOX }));
    expect(await res.json()).toEqual({
      candidates: [{ lng: 115.845, lat: -31.955, kind: 'laneway', score: 10 }],
      source: 'overpass',
    });

    resetDiscoverCooldowns();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html/>', { status: 200 })));
    const res2 = await POST(req({ kind: 'laneways', bbox: BBOX }));
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ candidates: [], fallback: true });
  });
});

describe('snapped grid', () => {
  it('snaps outward and scales the limit for the added margin', () => {
    const q = snapDiscoverBbox([-31.95712, 115.83411, -31.93288, 115.86689]);
    expect(q.bbox).toEqual([-31.958, 115.834, -31.932, 115.867]);
    expect(q.limit).toBeGreaterThan(BASE_LIMIT);
    expect(q.limit).toBeLessThanOrEqual(MAX_LIMIT);
    // Large box: barely scaled. 180 × (300/299)², rounded up.
    expect(snapDiscoverBbox([0, 0, 0.3, 0.3]).limit).toBe(182);
    // Smallest real request (360 m padding each side of a point, ~0.0065°): 8 cells snapped, 7 on average.
    expect(snapDiscoverBbox([-31.95325, 115.84375, -31.94675, 115.85025]).limit).toBe(Math.ceil(180 * (8 / 7) ** 2));
    // Never below the base limit.
    expect(snapDiscoverBbox([0.0001, 0.0001, 0.0002, 0.0002]).limit).toBe(BASE_LIMIT);
  });

  it('maps a route nudged by less than a cell to the same key', () => {
    const a = snapDiscoverBbox([-31.95712, 115.83411, -31.93288, 115.86689]);
    const b = snapDiscoverBbox([-31.95744, 115.83455, -31.93251, 115.86602]);
    expect(discoverCacheKey('https://wayline.run', 'trails', a)).toBe(discoverCacheKey('https://wayline.run', 'trails', b));
  });
});

describe('cache, stale and cooldown', () => {
  it('serves a repeat from cache, clipped to the requested bbox', async () => {
    const cache = new MemoryCache();
    let t = 1_000_000;
    const fetchImpl = vi.fn(async () =>
      Response.json({
        features: [
          { geometry: { coordinates: [115.845, -31.955] }, properties: { highway: 'path' } },
          // Inside the snapped box, outside the requested one.
          { geometry: { coordinates: [115.8395, -31.955] }, properties: { highway: 'path' } },
        ],
      })
    );
    const deps = { cache: cache, now: () => t, fetchImpl };
    const bbox = [-31.9601, 115.8401, -31.9502, 115.8499];
    const first = (await (await handleDiscover(req({ kind: 'trails', bbox }), deps)).json()) as { candidates: unknown[] };
    expect(first.candidates).toHaveLength(1);
    t += 60_000;
    const second = (await (await handleDiscover(req({ kind: 'trails', bbox }), deps)).json()) as { candidates: unknown[]; cache: string };
    expect(second.cache).toBe('hit');
    expect(second.candidates).toEqual(first.candidates);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('serves a stale copy when both upstreams fail, and refreshes once they recover', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cache = new MemoryCache();
    let t = 1_000_000;
    let down = false;
    const fetchImpl = vi.fn(async () => (down ? new Response('busy', { status: 429 }) : postpassOk()));
    const deps = { cache: cache, now: () => t, fetchImpl };
    await handleDiscover(req({ kind: 'trails', bbox: BBOX }), deps);

    t += (DISCOVER_FRESH_SECONDS + 10) * 1000;
    down = true;
    const stale = (await (await handleDiscover(req({ kind: 'trails', bbox: BBOX }), deps)).json()) as Record<string, unknown>;
    expect(stale.stale).toBe(true);
    expect(stale.candidates).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(3); // 1 fresh + postpass 429 + overpass 429

    // Both upstreams are cooling down: no upstream call at all.
    const again = (await (await handleDiscover(req({ kind: 'trails', bbox: BBOX }), deps)).json()) as Record<string, unknown>;
    expect(again.stale).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    t += UPSTREAM_COOLDOWN_MS + 1;
    down = false;
    const fresh = (await (await handleDiscover(req({ kind: 'trails', bbox: BBOX }), deps)).json()) as Record<string, unknown>;
    expect(fresh.stale).toBeUndefined();
    expect(fresh.source).toBe('postpass');
  });

  it('skips a cooling Postpass and goes straight to Overpass', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const t = 5_000_000;
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      calls.push(url.includes('postpass') ? 'postpass' : 'overpass');
      if (url.includes('postpass')) throw new DOMException('timeout', 'AbortError');
      return Response.json({ elements: [] });
    });
    const deps = { cache: null, now: () => t, fetchImpl };
    await handleDiscover(req({ kind: 'trails', bbox: BBOX }), deps);
    await handleDiscover(req({ kind: 'trails', bbox: [-31.97, 115.84, -31.95, 115.85] }), deps);
    expect(calls).toEqual(['postpass', 'overpass', 'overpass']);
  });

  it('does not cool down on a plain 400 (query error, not load)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      calls.push(url.includes('postpass') ? 'postpass' : 'overpass');
      return url.includes('postpass') ? new Response('bad', { status: 400 }) : Response.json({ elements: [] });
    });
    const deps = { cache: null, now: () => 1, fetchImpl };
    await handleDiscover(req({ kind: 'trails', bbox: BBOX }), deps);
    await handleDiscover(req({ kind: 'trails', bbox: BBOX }), deps);
    expect(calls).toEqual(['postpass', 'overpass', 'postpass', 'overpass']);
  });
});

describe('slow upstreams', () => {
  it('gives up after both timeouts (~14 s), then answers instantly while cooling down', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      let now = 10_000_000;
      const hang = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          })
      );
      const deps = { cache: null, now: () => now, fetchImpl: hang };
      const pending = handleDiscover(req({ kind: 'trails', bbox: BBOX }), deps);
      await vi.advanceTimersByTimeAsync(7_499);
      expect(hang).toHaveBeenCalledTimes(1); // still waiting on Postpass
      await vi.advanceTimersByTimeAsync(1 + 6_500);
      expect(await (await pending).json()).toEqual({ candidates: [], fallback: true });
      expect(hang).toHaveBeenCalledTimes(2);

      now += 1_000;
      const quick = await handleDiscover(req({ kind: 'trails', bbox: BBOX }), deps);
      expect(await quick.json()).toEqual({ candidates: [], fallback: true });
      expect(hang).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('score order', () => {
  // scoreTags as it was before the rule table, kept verbatim to prove the refactor changed nothing.
  function oldScoreTags(
    kind: 'laneways' | 'trails',
    hw: string,
    service: string,
    surface: string,
    name?: string | null
  ): { score: number; label: string } {
    const isUnpaved =
      /^(unpaved|dirt|gravel|fine_gravel|compacted|earth|ground|sand|grass|woodchips)$/.test(surface);

    if (kind === 'laneways') {
      if (service === 'alley') return { score: 10, label: 'laneway' };
      if (hw === 'steps') return { score: 9, label: 'steps' };
      if (hw === 'pedestrian') return { score: 8, label: 'cut-through' };
      if (hw === 'footway') return { score: name ? 9 : 7.5, label: 'cut-through' };
      return { score: 6, label: 'passage' };
    }

    // Trails scoring: singletrack & unpaved trails get top priority
    if (hw === 'path' && isUnpaved) return { score: 10, label: 'dirt trail' };
    if (hw === 'track') return { score: isUnpaved ? 9.5 : 8.5, label: 'fire trail' };
    if (hw === 'bridleway') return { score: 9, label: 'trail' };
    if (hw === 'path') return { score: name ? 9 : 8, label: 'trail' };
    if (isUnpaved) return { score: 8.5, label: 'unpaved path' };
    return { score: 6, label: 'path' };
  }

  it('rule-table scoring equals the previous scoreTags on every tag combination', () => {
    for (const kind of ['laneways', 'trails'] as const)
      for (const hw of ['service', 'footway', 'steps', 'pedestrian', 'path', 'track', 'bridleway', ''])
        for (const svc of ['alley', ''])
          for (const surface of ['dirt', 'asphalt', 'woodchips', ''])
            for (const name of ['Wolf Lane', '', undefined])
              expect(scoreTags(kind, hw, svc, surface, name)).toEqual(oldScoreTags(kind, hw, svc, surface, name));
  });

  it('asks Postpass for the best-scoring rows first, then the longest', async () => {
    const fetchMock = vi.fn(async () => postpassOk());
    vi.stubGlobal('fetch', fetchMock);
    for (const kind of ['laneways', 'trails'] as const) {
      await POST(req({ kind, bbox: BBOX }));
      const [, init] = fetchMock.mock.calls.at(-1) as unknown as [string, RequestInit];
      const sql = new URLSearchParams(String(init.body)).get('data') ?? '';
      expect(sql).toContain(`ORDER BY ${scoreSql(kind)} DESC, ST_Length(geom) DESC\nLIMIT`);
    }
    expect(scoreSql('laneways')).toContain("= 'alley' THEN 10");
    expect(scoreSql('trails')).toMatch(/ELSE 6 END \+ CASE WHEN .* THEN 0\.8 ELSE 0 END\)$/);
  });
});
