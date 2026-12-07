const STADIA_ELEVATION_URL = 'https://api.stadiamaps.com/elevation/v1';
const FOSSGIS_ELEVATION_URL = 'https://valhalla1.openstreetmap.de/height';

export async function POST(request: Request): Promise<Response> {
  let rawBody: string;
  try {
    rawBody = await request.text();
    if (!rawBody || rawBody.length > 64_000) {
      return Response.json({ error: 'Invalid or oversized request body' }, { status: 400 });
    }
    const parsed = JSON.parse(rawBody) as { encoded_polyline?: unknown; shape?: unknown };
    if (typeof parsed?.encoded_polyline !== 'string' && !Array.isArray(parsed?.shape)) {
      return Response.json({ error: 'Missing encoded_polyline or shape' }, { status: 400 });
    }
  } catch {
    return Response.json({ error: 'Malformed JSON body' }, { status: 400 });
  }

  const stadiaKey = (process.env.STADIA_API_KEY || '').trim();
  const targets: string[] = [];

  if (stadiaKey) {
    targets.push(`${STADIA_ELEVATION_URL}?api_key=${encodeURIComponent(stadiaKey)}`);
  }
  targets.push(FOSSGIS_ELEVATION_URL);

  let lastStatus = 502;
  let lastError = 'Elevation upstream unavailable';

  for (const url of targets) {
    const t0 = performance.now();
    try {
      const upstream = await fetch(url, {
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
            'Server-Timing': `upstream;dur=${dur}`,
          },
        });
      }

      if (upstream.status === 400) {
        return new Response(text, {
          status: 400,
          headers: {
            'Content-Type': 'application/json',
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
