import * as discover from '../api/discover';
import * as elevation from '../api/elevation';
import * as garmin from '../api/garmin';
import { renderRoomMeta } from '../api/room-meta';
import * as routeEndpoint from '../api/route';
import { HOME_MARKDOWN } from './agents/content';
import { HOME_LINK_HEADER, handleAgentDiscovery, markdownResponse, prefersMarkdown } from './agents/discovery';
import { handleMcpRequest } from './agents/mcp';
import { handleAvatarRequest } from './avatar/routes';
import { handleBillingRequest } from './billing/routes';
import { handleGeocodeRequest } from './geocode/handler';
import { handleHeatmapRequest } from './heatmap/routes';
import { handleStravaRequest } from './strava/routes';
import type { Env } from './env';
import { crawlerRoomId } from './lib/crawler';
import { withSecurityHeaders } from './lib/headers';
import { handleOgRequest } from './lib/og';
import { configureWorkerPlatform } from './lib/platform';
import { handlePoisRequest, productionDeps } from './pois/handler';
import { handlePreviewWrite } from './room/preview';
import { isViewIdShape, resolveRoomRef, resolveViewId } from './room/viewLinks';
import { handleVisitsRequest } from './visits/routes';

type Handler = (request: Request) => Promise<Response>;
interface EndpointModule {
  GET?: Handler;
  POST?: Handler;
}

/** The api/*.ts modules shared with Vercel, by path (one copy of endpoint logic). */
const ENDPOINTS: Record<string, EndpointModule> = {
  '/api/discover': discover,
  '/api/elevation': elevation,
  '/api/garmin': garmin,
  '/api/route': routeEndpoint,
};

const CANONICAL_HOST = 'wayline.run';
const GARMIN_ACTION_RE = /^\/api\/garmin\/([^/]+)\/?$/;

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

function dispatch(module: EndpointModule, request: Request): Promise<Response> | Response {
  const handler =
    request.method === 'GET' ? module.GET : request.method === 'POST' ? module.POST : undefined;
  if (handler) return handler(request);
  const allow = [module.GET && 'GET', module.POST && 'POST'].filter(Boolean).join(', ');
  return json({ error: 'Method not allowed' }, 405, { Allow: allow });
}

/** Room-meta reads the built SPA shell from static assets instead of fetching itself over HTTP. */
function assetsIndexLoader(env: Env, request: Request): () => Promise<string | null> {
  return async () => {
    try {
      const res = await env.ASSETS.fetch(
        new Request(new URL('/', request.url), { headers: { Accept: 'text/html' } })
      );
      if (!res.ok) return null;
      const html = await res.text();
      return html.includes('<head>') && html.includes('</head>') ? html : null;
    } catch {
      return null;
    }
  };
}

/** `/api/og?room=<viewId>` draws the room the view id stands for (the image shows no ids). */
async function withViewIdResolved(request: Request, env: Env): Promise<Request> {
  const url = new URL(request.url);
  const id = (url.searchParams.get('room') || '').trim();
  if (!isViewIdShape(id)) return request;
  const roomId = await resolveViewId(env, id).catch(() => null);
  if (!roomId) return request;
  url.searchParams.set('room', roomId);
  return new Request(url, request);
}

function roomMetaRequest(request: Request, roomId: string): Request {
  const url = new URL('/api/room-meta', request.url);
  url.searchParams.set('room', roomId);
  return new Request(url, { method: 'GET', headers: request.headers });
}

async function routeRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;

  if (url.hostname === `www.${CANONICAL_HOST}`) {
    url.protocol = 'https:';
    url.hostname = CANONICAL_HOST;
    url.port = '';
    // 301 as on Vercel for navigations; 308 keeps the method/body for API writes.
    const status = request.method === 'GET' || request.method === 'HEAD' ? 301 : 308;
    return Response.redirect(url.toString(), status);
  }

  // Agent access (worker/agents): MCP server, /.well-known manifests, llms.txt, Markdown home.
  if (pathname === '/mcp') return handleMcpRequest(request);
  const discovery = await handleAgentDiscovery(request);
  if (discovery) return discovery;

  if (pathname.startsWith('/api/')) {
    const exact = ENDPOINTS[pathname.replace(/\/+$/, '')];
    if (exact) return dispatch(exact, request);

    // /api/strava/* (worker/strava/routes.ts): the Strava runs layer.
    const strava = await handleStravaRequest(request, env, ctx);
    if (strava) return strava;

    // /api/rooms-heatmap/:roomId, /api/heatmap/* and /api/garmin/activity (worker/heatmap/routes.ts).
    // Before the Garmin rewrite below, which would otherwise claim /api/garmin/activity.
    const heatmap = await handleHeatmapRequest(request, env, ctx);
    if (heatmap) return heatmap;

    // vercel.json rewrite: /api/garmin/:action → /api/garmin?action=:action
    const garminMatch = GARMIN_ACTION_RE.exec(pathname);
    if (garminMatch) {
      const rewritten = new URL(request.url);
      rewritten.pathname = '/api/garmin';
      let action: string;
      try {
        action = decodeURIComponent(garminMatch[1]!);
      } catch {
        return json({ error: 'Not found' }, 404);
      }
      rewritten.searchParams.set('action', action);
      return dispatch(garmin, new Request(rewritten, request));
    }

    // /api/avatar and /api/avatar/:owner/:version (worker/avatar/routes.ts)
    const avatar = await handleAvatarRequest(request, env);
    if (avatar) return avatar;

    // /api/me/entitlements and /api/billing/* (worker/billing/routes.ts)
    const billing = await handleBillingRequest(request, env);
    if (billing) return billing;

    // /api/count and /api/visits (worker/visits/routes.ts): the visit counter.
    const visits = await handleVisitsRequest(request, env);
    if (visits) return visits;

    if (pathname.replace(/\/+$/, '') === '/api/preview') {
      // api/preview.ts plus a check that the caller can edit the room (worker/room/preview.ts).
      return request.method === 'POST'
        ? handlePreviewWrite(request, env)
        : json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
    }
    if (pathname === '/api/og') {
      return request.method === 'GET'
        ? handleOgRequest(await withViewIdResolved(request, env), ctx)
        : json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
    }
    if (pathname === '/api/pois') {
      return handlePoisRequest(request, env, productionDeps(env, ctx, request));
    }
    if (pathname === '/api/geocode') return handleGeocodeRequest(request, env);
    if (pathname === '/api/room-meta') {
      return renderRoomMeta(request, assetsIndexLoader(env, request));
    }
    if (pathname === '/api/liveblocks-auth') {
      // Pre-cutover tabs still talk to Liveblocks; fail closed so they reload onto the new transport.
      return json(
        {
          error: 'Liveblocks sync has been retired. Reload the page to reconnect.',
          code: 'TRANSPORT_RETIRED',
        },
        410
      );
    }
    return json({ error: 'Not found' }, 404);
  }

  const roomId = crawlerRoomId(url, request.headers);
  if (roomId !== null) {
    // A read-only link unfurls like its room, but the page names only the view id.
    const ref = await resolveRoomRef(env, roomId).catch(() => null);
    const target = ref?.viaViewLink ? ref.roomId : roomId;
    return renderRoomMeta(
      roomMetaRequest(request, target),
      assetsIndexLoader(env, request),
      ref?.viaViewLink ? roomId : undefined
    );
  }

  if (pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
    if (prefersMarkdown(request.headers.get('accept'))) return markdownResponse(HOME_MARKDOWN);
    return withAgentLinks(await env.ASSETS.fetch(request));
  }

  return env.ASSETS.fetch(request);
}

/** Home page HTML: RFC 8288 Link header pointing agents at the discovery documents. */
function withAgentLinks(response: Response): Response {
  if (!response.ok) return response;
  const copy = new Response(response.body, response);
  copy.headers.append('Link', HOME_LINK_HEADER);
  copy.headers.append('Vary', 'Accept');
  return copy;
}

/** Routes every non-room Worker request (ported api/* endpoints, /r/:roomId crawler meta, asset fall-through). */
export async function handleApiRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  configureWorkerPlatform(env);
  let response: Response;
  try {
    response = await routeRequest(request, env, ctx);
  } catch (err) {
    console.error('Unhandled API error', err);
    response = json({ error: 'Internal error' }, 500);
  }
  return withSecurityHeaders(response);
}
