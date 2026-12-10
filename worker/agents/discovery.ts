/**
 * Agent discovery endpoints: /.well-known/* manifests, /llms.txt, /index.md and Markdown
 * negotiation on `/`. Runs before static assets (wrangler.jsonc run_worker_first), so an unknown
 * /.well-known path gets a real 404 instead of the SPA shell.
 */
import {
  HOME_MARKDOWN,
  LLMS_TXT,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  ROUTE_PLANNING_SKILL,
  SITE_ORIGIN,
} from './content';
import { MCP_PROTOCOL_VERSIONS, TOOL_DEFINITIONS } from './mcp';

const SKILL_NAME = 'wayline-route-planning';
const SKILL_PATH = `/.well-known/agent-skills/${SKILL_NAME}/SKILL.md`;
const CACHE = 'public, max-age=3600';

/** RFC 8288 Link header for the home page: what an agent can fetch next. */
export const HOME_LINK_HEADER = [
  '</.well-known/api-catalog>; rel="api-catalog"',
  '</.well-known/mcp/server-card.json>; rel="service-desc"; type="application/json"',
  '</llms.txt>; rel="service-doc"; type="text/plain"',
  '</index.md>; rel="alternate"; type="text/markdown"',
  '</.well-known/ai-catalog.json>; rel="ai-catalog"; type="application/json"',
  '</sitemap.xml>; rel="sitemap"; type="application/xml"',
].join(', ');

function text(body: string, contentType: string, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': CACHE,
      'Access-Control-Allow-Origin': '*',
      ...extra,
    },
  });
}

function jsonDoc(body: unknown, contentType = 'application/json'): Response {
  return text(JSON.stringify(body, null, 2), `${contentType}; charset=utf-8`);
}

/** Rough token count for `x-markdown-tokens` (about four characters per token). */
function approxTokens(markdown: string): string {
  return String(Math.ceil(markdown.length / 4));
}

export function markdownResponse(markdown: string): Response {
  return text(markdown, 'text/markdown; charset=utf-8', {
    'x-markdown-tokens': approxTokens(markdown),
    Vary: 'Accept',
  });
}

/** True when the client ranks text/markdown above text/html (agents send `Accept: text/markdown`). */
export function prefersMarkdown(accept: string | null): boolean {
  if (!accept) return false;
  let markdown = -1;
  let html = -1;
  for (const part of accept.split(',')) {
    const [rawType, ...params] = part.trim().split(';');
    const type = rawType?.trim().toLowerCase();
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    const q = qParam ? Number(qParam.slice(2)) : 1;
    const weight = Number.isFinite(q) ? q : 0;
    if (type === 'text/markdown' || type === 'text/x-markdown') markdown = Math.max(markdown, weight);
    if (type === 'text/html') html = Math.max(html, weight);
  }
  return markdown > 0 && markdown >= html;
}

let skillDigest: Promise<string> | null = null;
function sha256Hex(input: string): Promise<string> {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(input)).then((buf) =>
    [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
  );
}

export function serverCard() {
  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/mcp-server-card/v1.json',
    version: '1.0',
    protocolVersion: MCP_PROTOCOL_VERSIONS[0],
    serverInfo: {
      name: MCP_SERVER_NAME,
      title: 'Wayline route planner',
      version: MCP_SERVER_VERSION,
    },
    description:
      'Plan running, walking and cycling routes on OpenStreetMap: distance, elevation gain, finish-time estimates and GPX.',
    documentationUrl: `${SITE_ORIGIN}/llms.txt`,
    websiteUrl: SITE_ORIGIN,
    iconUrl: `${SITE_ORIGIN}/apple-touch-icon.png`,
    transport: { type: 'streamable-http', endpoint: `${SITE_ORIGIN}/mcp` },
    remotes: [{ type: 'streamable-http', url: `${SITE_ORIGIN}/mcp` }],
    authentication: { required: false, schemes: [] },
    capabilities: { tools: { listChanged: false } },
    tools: TOOL_DEFINITIONS.map(({ name, title, description }) => ({ name, title, description })),
  };
}

async function skillsIndex() {
  skillDigest ??= sha256Hex(ROUTE_PLANNING_SKILL);
  return {
    $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
    skills: [
      {
        name: SKILL_NAME,
        type: 'skill-md',
        description:
          'Use when someone wants a running, walking or cycling route between coordinates, with distance, climb, finish time or GPX, via Wayline’s public MCP server.',
        url: SKILL_PATH,
        digest: `sha256:${await skillDigest}`,
      },
    ],
  };
}

function apiCatalog() {
  return {
    linkset: [
      {
        anchor: `${SITE_ORIGIN}/mcp`,
        'service-desc': [
          { href: `${SITE_ORIGIN}/.well-known/mcp/server-card.json`, type: 'application/json' },
        ],
        'service-doc': [
          { href: `${SITE_ORIGIN}/llms.txt`, type: 'text/plain' },
          { href: `${SITE_ORIGIN}${SKILL_PATH}`, type: 'text/markdown' },
        ],
      },
    ],
  };
}

function aiCatalog() {
  return {
    specVersion: '1.0',
    host: { displayName: 'Wayline', identifier: 'did:web:wayline.run', url: SITE_ORIGIN },
    entries: [
      {
        identifier: 'urn:air:wayline.run:mcp:route-planner',
        displayName: 'Wayline route planner (MCP)',
        description:
          'Public MCP server: plan running, walking and cycling routes, with distance, climb, finish-time estimates and GPX.',
        type: 'application/mcp-server-card+json',
        url: `${SITE_ORIGIN}/.well-known/mcp/server-card.json`,
        representativeQueries: [
          'plan a 10 km running loop from these coordinates',
          'how much climbing is on a bike ride between these two points',
          'make a GPX file for a trail run through these waypoints',
          'how long will this hilly half marathon take at 5:30 per km',
        ],
      },
      {
        identifier: 'urn:air:wayline.run:skill:wayline-route-planning',
        displayName: 'Wayline route planning skill',
        type: 'text/markdown',
        url: `${SITE_ORIGIN}${SKILL_PATH}`,
        representativeQueries: [
          'how do I plan a run route with Wayline',
          'get a GPX for a cycling route',
        ],
      },
    ],
  };
}

/**
 * Serves agent discovery paths. Returns null for paths it does not own (the caller falls through
 * to assets). `/` is handled by the caller via prefersMarkdown + HOME_LINK_HEADER.
 */
export async function handleAgentDiscovery(request: Request): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const isWellKnown = pathname.startsWith('/.well-known/');
  if (!isWellKnown && pathname !== '/llms.txt' && pathname !== '/index.md') return null;

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Max-Age': '86400',
      },
    });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  }

  switch (pathname) {
    case '/llms.txt':
      return text(LLMS_TXT, 'text/plain; charset=utf-8');
    case '/index.md':
      return markdownResponse(HOME_MARKDOWN);
    case '/.well-known/api-catalog':
      return jsonDoc(apiCatalog(), 'application/linkset+json');
    case '/.well-known/mcp/server-card.json':
    case '/.well-known/mcp.json':
      return jsonDoc(serverCard());
    case '/.well-known/mcp/server-cards.json':
      return jsonDoc([serverCard()]);
    case '/.well-known/agent-skills/index.json':
      return jsonDoc(await skillsIndex());
    case SKILL_PATH:
      return text(ROUTE_PLANNING_SKILL, 'text/markdown; charset=utf-8');
    case '/.well-known/ai-catalog.json':
      return jsonDoc(aiCatalog());
    case '/.well-known/security.txt':
      return text(
        `Contact: mailto:hello@wayline.run\nExpires: 2027-12-01T00:00:00.000Z\nPreferred-Languages: en\nCanonical: ${SITE_ORIGIN}/.well-known/security.txt\n`,
        'text/plain; charset=utf-8'
      );
  }
  // Unknown /.well-known/* paths: a real 404, never the SPA shell (agents read 200 HTML as a soft 404).
  return new Response('Not found', {
    status: 404,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': CACHE },
  });
}
