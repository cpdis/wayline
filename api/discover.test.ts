import { afterEach, describe, expect, it, vi } from 'vitest';
import { POST } from './discover';

let ip = 0;
function req(body: unknown): Request {
  ip += 1;
  return new Request('https://wayline.run/api/discover', {
    method: 'POST',
    headers: { Origin: 'https://wayline.run', 'X-Forwarded-For': `198.51.100.${ip}` },
    body: JSON.stringify(body),
  });
}

const BBOX = [-31.96, 115.84, -31.95, 115.85];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('/api/discover upstream fallback (behaviour kept after extracting api/_overpass.ts)', () => {
  it('uses Postpass first with the same request shape', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ features: [{ geometry: { coordinates: [115.845, -31.955] }, properties: { highway: 'path', surface: 'dirt' } }] })
    );
    vi.stubGlobal('fetch', fetchMock);
    const res = await POST(req({ kind: 'trails', bbox: BBOX }));
    const body = (await res.json()) as { source: string; candidates: Array<{ kind: string; score: number }> };
    expect(body.source).toBe('postpass');
    expect(body.candidates).toEqual([{ lng: 115.845, lat: -31.955, kind: 'dirt trail', name: undefined, score: 10 }]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://postpass.geofabrik.de/api/0.2/interpreter');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Referer).toBe('https://wayline.run');
    expect(new URLSearchParams(String(init.body)).get('data')).toContain('FROM postpass_line');
  });

  it('falls back to Overpass, then to an empty 200', async () => {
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
      candidates: [{ lng: 115.845, lat: -31.955, kind: 'laneway', name: undefined, score: 10 }],
      source: 'overpass',
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html/>', { status: 200 })));
    const res2 = await POST(req({ kind: 'laneways', bbox: BBOX }));
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ candidates: [], fallback: true });
  });
});
