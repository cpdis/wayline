/**
 * Wayline's public MCP server at /mcp: Streamable HTTP, stateless, JSON responses (no SSE, no
 * sessions), no auth. Hand-rolled JSON-RPC rather than @modelcontextprotocol/sdk to keep the Worker
 * bundle small; it implements initialize, ping, tools/list and tools/call.
 *
 * plan_route goes through the same /api/route handler the app uses (api/route.ts), so it shares its
 * validation, Stadia→FOSSGIS fallback and per-IP rate limit (20/min for non-browser callers).
 */
import { readTextCapped } from '../../api/_body';
import * as routeEndpoint from '../../api/route';
import { computeElevationGainLoss, decodePolyline, estimateMovingTimeSeconds, haversineMeters } from '../../src/lib/geo';
import { MCP_SERVER_NAME, MCP_SERVER_VERSION, SITE_ORIGIN } from './content';

/** Newest first. The first entry is what we answer with when the client asks for something else. */
export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

const MAX_WAYPOINTS = 25;
const ELEVATION_INTERVAL_METERS = 30;
const MAX_GPX_POINTS = 5000;
const MAX_BODY_BYTES = 64_000;

type Activity = 'run' | 'walk' | 'ride';
type Style = 'trail' | 'direct';

export const TOOL_DEFINITIONS = [
  {
    name: 'plan_route',
    title: 'Plan a run, walk or ride',
    description:
      'Plan a running, walking or cycling route through 2 to 25 waypoints (in travel order) on OpenStreetMap paths and roads. Returns distance, elevation gain and loss, an estimated moving time and, if asked, a GPX 1.1 track with elevation. For a loop, repeat the start as the last waypoint. Coordinates only: geocode place names first.',
    inputSchema: {
      type: 'object',
      properties: {
        waypoints: {
          type: 'array',
          minItems: 2,
          maxItems: MAX_WAYPOINTS,
          description: 'Points to pass through, in order.',
          items: {
            type: 'object',
            properties: {
              lat: { type: 'number', minimum: -90, maximum: 90 },
              lon: { type: 'number', minimum: -180, maximum: 180 },
            },
            required: ['lat', 'lon'],
            additionalProperties: false,
          },
        },
        activity: {
          type: 'string',
          enum: ['run', 'walk', 'ride'],
          default: 'run',
          description: 'run and walk use footpaths; ride uses bicycle routing.',
        },
        style: {
          type: 'string',
          enum: ['trail', 'direct'],
          default: 'trail',
          description: 'trail prefers paths, greenways and quiet roads; direct is the shortest way.',
        },
        include_gpx: {
          type: 'boolean',
          default: false,
          description: 'Also return the route as a GPX 1.1 track with elevation.',
        },
        name: { type: 'string', maxLength: 100, description: 'Route name used in the GPX.' },
      },
      required: ['waypoints'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        activity: { type: 'string' },
        distance_km: { type: 'number' },
        distance_miles: { type: 'number' },
        ascent_m: { type: 'number' },
        descent_m: { type: 'number' },
        min_elevation_m: { type: ['number', 'null'] },
        max_elevation_m: { type: ['number', 'null'] },
        estimated_moving_time_seconds: { type: 'number' },
        estimated_moving_time: { type: 'string' },
        start: { type: 'object', properties: { lat: { type: 'number' }, lon: { type: 'number' } } },
        end: { type: 'object', properties: { lat: { type: 'number' }, lon: { type: 'number' } } },
        gpx: { type: 'string' },
        open_in_wayline: { type: 'string' },
      },
      required: [
        'activity',
        'distance_km',
        'distance_miles',
        'ascent_m',
        'descent_m',
        'estimated_moving_time_seconds',
        'estimated_moving_time',
      ],
    },
    annotations: {
      title: 'Plan a run, walk or ride',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
] as const;

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

type JsonRpcId = string | number | null;
type RouteCaller = (body: string, request: Request) => Promise<Response>;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, Mcp-Protocol-Version',
  'Access-Control-Max-Age': '86400',
};

function httpJson(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS, ...extra },
  });
}

function rpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

class ToolInputError extends Error {}

/** Calls the shared /api/route handler as a non-browser client from the MCP caller's IP. */
const defaultRouteCaller: RouteCaller = (body, request) => {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  const ip = request.headers.get('cf-connecting-ip');
  if (ip) headers.set('cf-connecting-ip', ip);
  return routeEndpoint.POST(new Request(`${SITE_ORIGIN}/api/route`, { method: 'POST', headers, body }));
};

function parseArgs(raw: unknown) {
  const args = (raw ?? {}) as Record<string, unknown>;
  if (typeof args !== 'object' || Array.isArray(args)) throw new ToolInputError('arguments must be an object');
  const waypoints = args.waypoints;
  if (!Array.isArray(waypoints) || waypoints.length < 2 || waypoints.length > MAX_WAYPOINTS) {
    throw new ToolInputError(`waypoints must be an array of 2 to ${MAX_WAYPOINTS} points`);
  }
  const locations = waypoints.map((p, i) => {
    const lat = (p as { lat?: unknown })?.lat;
    const lon = (p as { lon?: unknown })?.lon;
    if (
      typeof lat !== 'number' ||
      typeof lon !== 'number' ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      Math.abs(lat) > 90 ||
      Math.abs(lon) > 180
    ) {
      throw new ToolInputError(`waypoints[${i}] needs numeric lat (-90..90) and lon (-180..180)`);
    }
    return { lat, lon };
  });
  const activity = (args.activity ?? 'run') as Activity;
  if (!['run', 'walk', 'ride'].includes(activity)) throw new ToolInputError('activity must be run, walk or ride');
  const style = (args.style ?? 'trail') as Style;
  if (!['trail', 'direct'].includes(style)) throw new ToolInputError('style must be trail or direct');
  const includeGpx = args.include_gpx === true;
  const name =
    typeof args.name === 'string' && args.name.trim() ? args.name.trim().slice(0, 100) : 'Wayline route';
  return { locations, activity, style, includeGpx, name };
}

/** Valhalla request mirroring the app's Trail / Direct presets (src/lib/routing.ts), simplified. */
export function buildValhallaBody(
  locations: { lat: number; lon: number }[],
  activity: Activity,
  style: Style
) {
  const trail = style === 'trail';
  const common = {
    locations: locations.map((l) => ({ lat: l.lat, lon: l.lon, type: 'break' })),
    elevation_interval: ELEVATION_INTERVAL_METERS,
    units: 'kilometers',
    directions_options: { units: 'kilometers' },
  };
  if (activity === 'ride') {
    return {
      ...common,
      costing: 'bicycle',
      costing_options: {
        bicycle: {
          bicycle_type: trail ? 'Mountain' : 'Road',
          use_roads: trail ? 0.14 : 0.85,
          use_tracks: trail ? 0.7 : 0.1,
          use_hills: trail ? 0.45 : 0.6,
          avoid_bad_surfaces: trail ? 0.05 : 0.7,
          shortest: !trail,
        },
      },
    };
  }
  return {
    ...common,
    costing: 'pedestrian',
    costing_options: {
      pedestrian: {
        walking_speed: activity === 'walk' ? 5.1 : 6.5,
        walkway_factor: trail ? 0.95 : 3.0,
        sidewalk_factor: trail ? 3.0 : 4.0,
        use_tracks: trail ? 1.0 : 0.2,
        max_hiking_difficulty: trail ? 6 : 3,
        step_penalty: trail ? 0 : 30,
        use_hills: 0.5,
        shortest: !trail,
      },
    },
  };
}

interface ValhallaLeg {
  shape?: string;
  summary?: { length?: number };
  elevation?: (number | null)[];
}

/** Per-vertex elevation from Valhalla's evenly spaced `elevation` samples along a leg. */
function legPoints(leg: ValhallaLeg): [number, number, number][] {
  const coords = typeof leg.shape === 'string' ? decodePolyline(leg.shape, 6) : [];
  const samples = (leg.elevation ?? []).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const out: [number, number, number][] = [];
  let dist = 0;
  for (let i = 0; i < coords.length; i++) {
    const c = coords[i]!;
    if (i > 0) {
      const p = coords[i - 1]!;
      dist += haversineMeters(p[0], p[1], c[0], c[1]);
    }
    const idx = Math.min(samples.length - 1, Math.round(dist / ELEVATION_INTERVAL_METERS));
    out.push([c[0], c[1], samples.length ? samples[Math.max(0, idx)]! : NaN]);
  }
  return out;
}

function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return h > 0 ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min`;
}

function escapeXml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

function buildGpx(name: string, points: [number, number, number][]): string {
  const stride = Math.max(1, Math.ceil(points.length / MAX_GPX_POINTS));
  const kept = points.filter((_, i) => i % stride === 0 || i === points.length - 1);
  const trkpts = kept
    .map(([lng, lat, ele]) => {
      const e = Number.isFinite(ele) ? `<ele>${ele.toFixed(1)}</ele>` : '';
      return `<trkpt lat="${lat.toFixed(6)}" lon="${lng.toFixed(6)}">${e}</trkpt>`;
    })
    .join('\n      ');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Wayline ${SITE_ORIGIN}" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>${escapeXml(name)}</name><link href="${SITE_ORIGIN}/"><text>Wayline</text></link></metadata>
  <trk>
    <name>${escapeXml(name)}</name>
    <trkseg>
      ${trkpts}
    </trkseg>
  </trk>
</gpx>
`;
}

function estimateSeconds(distanceM: number, ascentM: number, activity: Activity): number {
  if (activity === 'walk') {
    // 6 km/h on the flat plus Naismith's 1 minute per 10 m of climb.
    return Math.round((distanceM / 1000 / 6) * 3600 + ascentM * 6);
  }
  return estimateMovingTimeSeconds(distanceM, ascentM, activity === 'ride' ? 'bike' : 'run');
}

async function planRoute(rawArgs: unknown, request: Request, callRoute: RouteCaller) {
  const { locations, activity, style, includeGpx, name } = parseArgs(rawArgs);
  const res = await callRoute(JSON.stringify(buildValhallaBody(locations, activity, style)), request);
  const bodyText = await res.text();
  if (!res.ok) {
    let detail = '';
    try {
      const parsed = JSON.parse(bodyText) as { error?: unknown };
      if (typeof parsed.error === 'string') detail = parsed.error;
    } catch {
      /* not JSON */
    }
    if (res.status === 429) return toolError('Rate limited: too many routes from this IP. Wait a minute and retry.');
    if (res.status === 400) {
      return toolError(
        `Unroutable: ${detail || 'no path connects these waypoints'}. Move waypoints onto nearby roads or paths.`
      );
    }
    return toolError(`Routing is temporarily unavailable (HTTP ${res.status}). Try again shortly.`);
  }

  const trip = (JSON.parse(bodyText) as { trip?: { legs?: ValhallaLeg[]; summary?: { length?: number } } }).trip;
  const legs = trip?.legs ?? [];
  const points = legs.flatMap(legPoints);
  if (points.length < 2) return toolError('Routing returned an empty route. Try different waypoints.');

  const distanceM =
    typeof trip?.summary?.length === 'number'
      ? trip.summary.length * 1000
      : legs.reduce((sum, l) => sum + (l.summary?.length ?? 0) * 1000, 0);
  const withEle = points.filter((p) => Number.isFinite(p[2]));
  const { ascent, descent } = computeElevationGainLoss(withEle);
  const eles = withEle.map((p) => p[2]);
  const seconds = estimateSeconds(distanceM, ascent, activity);
  const first = points[0]!;
  const last = points[points.length - 1]!;

  const structured: Record<string, unknown> = {
    activity,
    distance_km: Math.round(distanceM / 10) / 100,
    distance_miles: Math.round((distanceM / 1609.344) * 100) / 100,
    ascent_m: ascent,
    descent_m: descent,
    min_elevation_m: eles.length ? Math.round(Math.min(...eles)) : null,
    max_elevation_m: eles.length ? Math.round(Math.max(...eles)) : null,
    estimated_moving_time_seconds: seconds,
    estimated_moving_time: formatDuration(seconds),
    start: { lat: first[1], lon: first[0] },
    end: { lat: last[1], lon: last[0] },
    open_in_wayline: `${SITE_ORIGIN}/`,
  };
  if (includeGpx) structured.gpx = buildGpx(name, points);

  const summary =
    `${name}: ${structured.distance_km} km (${structured.distance_miles} mi) ${activity}, ` +
    `+${ascent} m / -${descent} m, about ${structured.estimated_moving_time} moving.` +
    (includeGpx ? ' GPX is in structuredContent.gpx.' : '') +
    ` Edit or share it on ${SITE_ORIGIN}/ (import the GPX, or rebuild it on the map).`;
  const content: { type: 'text'; text: string }[] = [{ type: 'text', text: summary }];
  if (includeGpx) content.push({ type: 'text', text: structured.gpx as string });
  return { content, structuredContent: structured, isError: false };
}

function toolError(message: string) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

async function handleMessage(
  msg: JsonRpcRequest,
  request: Request,
  callRoute: RouteCaller
): Promise<object | null> {
  const id = (typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : null) as JsonRpcId;
  const isNotification = msg.id === undefined;
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return isNotification ? null : rpcError(id, -32600, 'Invalid Request');
  }
  if (isNotification) return null; // notifications/initialized, notifications/cancelled, …

  const params = (msg.params ?? {}) as Record<string, unknown>;
  switch (msg.method) {
    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : MCP_PROTOCOL_VERSIONS[0];
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MCP_SERVER_NAME, title: 'Wayline route planner', version: MCP_SERVER_VERSION },
        instructions:
          'Plan running, walking and cycling routes with plan_route. Pass coordinates (geocode names first); repeat the start to make a loop. Rate limited per IP, so reuse results.',
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: TOOL_DEFINITIONS });
    case 'tools/call': {
      if (params.name !== 'plan_route') return rpcError(id, -32602, `Unknown tool: ${String(params.name)}`);
      try {
        return rpcResult(id, await planRoute(params.arguments, request, callRoute));
      } catch (err) {
        if (err instanceof ToolInputError) return rpcResult(id, toolError(err.message));
        console.error('MCP plan_route failed', err);
        return rpcResult(id, toolError('Internal error while planning the route.'));
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

/** Handles /mcp. `callRoute` is injectable for tests. */
export async function handleMcpRequest(
  request: Request,
  callRoute: RouteCaller = defaultRouteCaller
): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (request.method !== 'POST') {
    // Stateless server: no standalone SSE stream (GET) and no sessions to delete (DELETE).
    return httpJson(rpcError(null, -32000, 'Method not allowed: POST JSON-RPC to this endpoint'), 405, {
      Allow: 'POST, OPTIONS',
    });
  }
  const headerVersion = request.headers.get('mcp-protocol-version');
  if (headerVersion && !(MCP_PROTOCOL_VERSIONS as readonly string[]).includes(headerVersion)) {
    return httpJson(rpcError(null, -32600, `Unsupported MCP-Protocol-Version: ${headerVersion}`), 400);
  }

  const raw = await readTextCapped(request, MAX_BODY_BYTES);
  if (raw === null) return httpJson(rpcError(null, -32600, 'Request too large'), 413);
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return httpJson(rpcError(null, -32700, 'Parse error'), 400);
  }

  const messages = (Array.isArray(payload) ? payload : [payload]) as JsonRpcRequest[];
  if (messages.length === 0 || messages.length > 10) {
    return httpJson(rpcError(null, -32600, 'Invalid Request'), 400);
  }
  const responses: object[] = [];
  for (const msg of messages) {
    const out = await handleMessage(msg && typeof msg === 'object' ? msg : {}, request, callRoute);
    if (out) responses.push(out);
  }
  if (responses.length === 0) return new Response(null, { status: 202, headers: CORS_HEADERS });
  return httpJson(Array.isArray(payload) ? responses : responses[0]);
}
