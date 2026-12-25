import { readTextCapped } from './_body.js';
import { takeFossgisTurn } from './_fossgis.js';
import { buildSanitizedValhalla400, guardApiRequest } from './_guard.js';
import { OSM_USER_AGENT } from './_overpass.js';

const STADIA_ROUTE_URL = 'https://api.stadiamaps.com/route/v1';
const FOSSGIS_ROUTE_URL = 'https://valhalla1.openstreetmap.de/route';
const MAX_BODY_BYTES = 32_000;
const MAX_LOCATIONS = 25;
const ALLOWED_COSTINGS = new Set(['pedestrian', 'bicycle', 'auto']);
const UPSTREAM_TIMEOUT_MS = 8_500;

const LOCATION_TYPES = new Set(['break', 'through', 'via', 'break_through']);
const UNITS = new Set(['kilometers', 'miles']);
/** The costing options the app sends, per costing. Anything else is not forwarded. */
const COSTING_OPTION_KEYS: Record<string, Set<string>> = {
  pedestrian: new Set([
    'walking_speed',
    'walkway_factor',
    'sidewalk_factor',
    'use_tracks',
    'max_hiking_difficulty',
    'step_penalty',
    'service_penalty',
    'service_factor',
    'driveway_factor',
    'alley_factor',
    'use_hills',
    'shortest',
  ]),
  bicycle: new Set(['bicycle_type', 'use_roads', 'use_tracks', 'use_hills', 'avoid_bad_surfaces', 'shortest']),
  auto: new Set(['shortest']),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNumberIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

/**
 * Rebuilds the Valhalla request from the fields the app uses, instead of forwarding the caller's
 * body. The paid key is spent on this request, so callers must not be able to add options of
 * their own (alternates, isochrone-sized searches, other costings and so on).
 */
export function buildUpstreamRequest(
  parsed: unknown
): { body: Record<string, unknown> } | { error: string } {
  if (!isRecord(parsed)) return { error: 'Malformed JSON body' };
  const { locations } = parsed;
  if (!Array.isArray(locations) || locations.length < 2 || locations.length > MAX_LOCATIONS) {
    return { error: `Between 2 and ${MAX_LOCATIONS} locations are required` };
  }
  const cleanLocations: Record<string, unknown>[] = [];
  for (const loc of locations) {
    if (!isRecord(loc) || !isNumberIn(loc.lat, -90, 90) || !isNumberIn(loc.lon, -180, 180)) {
      return { error: 'Invalid location coordinates' };
    }
    const clean: Record<string, unknown> = { lat: loc.lat, lon: loc.lon };
    if (typeof loc.type === 'string' && LOCATION_TYPES.has(loc.type)) clean.type = loc.type;
    if (isNumberIn(loc.heading, -360, 720)) clean.heading = ((loc.heading % 360) + 360) % 360;
    if (isNumberIn(loc.heading_tolerance, 0, 180)) clean.heading_tolerance = loc.heading_tolerance;
    if (isNumberIn(loc.minimum_reachability, 0, 50)) clean.minimum_reachability = loc.minimum_reachability;
    cleanLocations.push(clean);
  }

  const costing = parsed.costing === undefined ? 'pedestrian' : parsed.costing;
  if (typeof costing !== 'string' || !ALLOWED_COSTINGS.has(costing)) {
    return { error: 'Unsupported costing model' };
  }
  const body: Record<string, unknown> = { locations: cleanLocations, costing };

  const options = isRecord(parsed.costing_options) ? parsed.costing_options[costing] : undefined;
  if (isRecord(options)) {
    const allowed = COSTING_OPTION_KEYS[costing] ?? new Set<string>();
    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(options)) {
      if (!allowed.has(key)) continue;
      if (typeof value === 'boolean' || isNumberIn(value, -1000, 1000)) clean[key] = value;
      else if (typeof value === 'string' && value.length <= 32) clean[key] = value;
    }
    body.costing_options = { [costing]: clean };
  }
  if (isNumberIn(parsed.elevation_interval, 1, 1000)) body.elevation_interval = parsed.elevation_interval;
  if (typeof parsed.units === 'string' && UNITS.has(parsed.units)) body.units = parsed.units;
  const directions = isRecord(parsed.directions_options) ? parsed.directions_options : null;
  if (directions && typeof directions.units === 'string' && UNITS.has(directions.units)) {
    body.directions_options = { units: directions.units };
  }
  return { body };
}

export async function POST(request: Request): Promise<Response> {
  const blocked = await guardApiRequest(request, 'route', 90);
  if (blocked) return blocked;

  let upstreamBody: string;
  try {
    const declared = Number(request.headers.get('content-length') ?? '0');
    if (declared > MAX_BODY_BYTES) {
      return Response.json({ error: 'Invalid or oversized request body' }, { status: 413 });
    }
    const rawBody = await readTextCapped(request, MAX_BODY_BYTES);
    if (!rawBody || rawBody.length > MAX_BODY_BYTES) {
      return Response.json({ error: 'Invalid or oversized request body' }, { status: 400 });
    }
    const built = buildUpstreamRequest(JSON.parse(rawBody));
    if ('error' in built) return Response.json({ error: built.error }, { status: 400 });
    upstreamBody = JSON.stringify(built.body);
  } catch {
    return Response.json({ error: 'Malformed JSON body' }, { status: 400 });
  }

  const stadiaKey = (process.env.STADIA_API_KEY || '').trim();
  const targets: Array<{ url: string; headers: Record<string, string>; provider: string }> = [];

  if (stadiaKey) {
    targets.push({
      url: STADIA_ROUTE_URL,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Stadia-Auth ${stadiaKey}`,
      },
      provider: 'stadia-valhalla',
    });
  }
  targets.push({
    url: FOSSGIS_ROUTE_URL,
    // FOSSGIS's usage policy requires an identifying User-Agent.
    headers: { 'Content-Type': 'application/json', 'User-Agent': OSM_USER_AGENT },
    provider: 'public-valhalla',
  });

  let lastStatus = 502;

  for (const target of targets) {
    if (target.url === FOSSGIS_ROUTE_URL && !(await takeFossgisTurn())) {
      lastStatus = 503;
      continue;
    }
    const t0 = performance.now();
    try {
      const upstream = await fetch(target.url, {
        method: 'POST',
        headers: target.headers,
        body: upstreamBody,
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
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

      // Pass through Valhalla 400 (e.g. unroutable / disconnected location) with sanitized payload
      // without wasting a fallback call on the exact same OSM graph.
      if (upstream.status === 400) {
        return new Response(buildSanitizedValhalla400(text), {
          status: 400,
          headers: {
            'Content-Type': 'application/json',
            'X-Wayline-Provider': target.provider,
            'Server-Timing': `upstream;dur=${dur}`,
          },
        });
      }

      lastStatus = upstream.status === 429 ? 429 : 502;
    } catch {
      lastStatus = 504;
    }
  }

  return Response.json({ error: 'Routing upstream temporarily unavailable' }, { status: lastStatus });
}
