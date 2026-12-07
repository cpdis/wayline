const STADIA_ROUTE_URL = 'https://api.stadiamaps.com/route/v1';
const FOSSGIS_ROUTE_URL = 'https://valhalla1.openstreetmap.de/route';

export async function POST(request: Request): Promise<Response> {
  let rawBody: string;
  try {
    rawBody = await request.text();
    if (!rawBody || rawBody.length > 64_000) {
      return Response.json({ error: 'Invalid or oversized request body' }, { status: 400 });
    }
    const parsed = JSON.parse(rawBody) as { locations?: unknown };
    if (!Array.isArray(parsed?.locations) || parsed.locations.length < 2) {
      return Response.json({ error: 'At least 2 locations are required' }, { status: 400 });
    }
  } catch {
    return Response.json({ error: 'Malformed JSON body' }, { status: 400 });
  }

  const stadiaKey = (process.env.STADIA_API_KEY || '').trim();
  const targets: Array<{ url: string; provider: string }> = [];

  if (stadiaKey) {
    targets.push({
      url: `${STADIA_ROUTE_URL}?api_key=${encodeURIComponent(stadiaKey)}`,
      provider: 'stadia-valhalla',
    });
  }
  targets.push({ url: FOSSGIS_ROUTE_URL, provider: 'public-valhalla' });

  let lastStatus = 502;
  let lastError = 'Routing upstream unavailable';

  for (const target of targets) {
    const t0 = performance.now();
    try {
      const upstream = await fetch(target.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody,
      });

      const text = await upstream.text();
      const dur = (performance.now() - t0).toFixed(1);

      if (upstream.ok) {
        return new Response(text, {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-Wayline-Provider': target.provider,
            'Server-Timing': `upstream;dur=${dur}`,
          },
        });
      }

      // Pass through Valhalla 400 (e.g. unroutable / disconnected location) immediately
      // without wasting a fallback call on the exact same OSM graph.
      if (upstream.status === 400) {
        return new Response(text, {
          status: 400,
          headers: {
            'Content-Type': 'application/json',
            'X-Wayline-Provider': target.provider,
            'Server-Timing': `upstream;dur=${dur}`,
          },
        });
      }

      lastStatus = upstream.status;
      lastError = text.slice(0, 300);
    } catch (err) {
      lastError = err instanceof Error ? err.message : 'Upstream fetch failed';
    }
  }

  return Response.json({ error: lastError }, { status: lastStatus });
}
