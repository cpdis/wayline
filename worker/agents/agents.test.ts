import { describe, expect, it } from 'vitest';
import { encodePolyline6 } from '../../src/lib/geo';
import valhallaFixture from './fixtures/valhalla-perth-run.json';
import { ROUTE_PLANNING_SKILL } from './content';
import { handleAgentDiscovery, prefersMarkdown } from './discovery';
import { buildValhallaBody, handleMcpRequest } from './mcp';

const ORIGIN = 'https://wayline.run';

function get(path: string, accept = '*/*') {
  return handleAgentDiscovery(new Request(`${ORIGIN}${path}`, { headers: { Accept: accept } }));
}

function rpc(body: unknown, headers: Record<string, string> = {}) {
  return new Request(`${ORIGIN}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  });
}

/** Fake /api/route: a 2-point straight leg ~1.1 km north with a 30 m climb. */
function fakeRoute(captured: string[] = []) {
  return async (body: string) => {
    captured.push(body);
    const shape = encodePolyline6([
      [115.86, -31.95],
      [115.86, -31.945],
      [115.86, -31.94],
    ]);
    const elevation = Array.from({ length: 38 }, (_, i) => 10 + i);
    return Response.json({ trip: { legs: [{ shape, elevation, summary: { length: 1.112 } }], summary: { length: 1.112 } } });
  };
}

describe('prefersMarkdown', () => {
  it('reads Accept with q-values', () => {
    expect(prefersMarkdown('text/markdown')).toBe(true);
    expect(prefersMarkdown('text/markdown, text/html;q=0.9')).toBe(true);
    expect(prefersMarkdown('text/html,application/xhtml+xml,*/*;q=0.8')).toBe(false);
    expect(prefersMarkdown('text/html, text/markdown;q=0.5')).toBe(false);
    expect(prefersMarkdown(null)).toBe(false);
  });
});

describe('agent discovery', () => {
  it('serves the API catalog as linkset JSON', async () => {
    const res = (await get('/.well-known/api-catalog'))!;
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/linkset+json');
    const body = (await res.json()) as { linkset: { anchor: string }[] };
    expect(body.linkset[0]!.anchor).toBe(`${ORIGIN}/mcp`);
  });

  it('serves an MCP server card listing plan_route', async () => {
    const res = (await get('/.well-known/mcp/server-card.json'))!;
    const card = (await res.json()) as { serverInfo: { name: string }; transport: { endpoint: string }; tools: { name: string }[] };
    expect(card.serverInfo.name).toBeTruthy();
    expect(card.transport.endpoint).toBe(`${ORIGIN}/mcp`);
    expect(card.tools.map((t) => t.name)).toEqual(['plan_route']);
  });

  it('publishes a skills index whose digest matches the served SKILL.md', async () => {
    const index = (await (await get('/.well-known/agent-skills/index.json'))!.json()) as {
      skills: { url: string; digest: string }[];
    };
    const skill = index.skills[0]!;
    const md = await (await get(skill.url))!.text();
    expect(md).toBe(ROUTE_PLANNING_SKILL);
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(md));
    const hex = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
    expect(skill.digest).toBe(`sha256:${hex}`);
  });

  it('serves ai-catalog, llms.txt and the Markdown home', async () => {
    const cat = (await get('/.well-known/ai-catalog.json'))!;
    expect(cat.headers.get('access-control-allow-origin')).toBe('*');
    expect(((await cat.json()) as { entries: unknown[] }).entries.length).toBeGreaterThan(0);
    expect((await get('/llms.txt'))!.headers.get('content-type')).toContain('text/plain');
    const md = (await get('/index.md'))!;
    expect(md.headers.get('content-type')).toContain('text/markdown');
    expect(Number(md.headers.get('x-markdown-tokens'))).toBeGreaterThan(0);
  });

  it('404s unknown well-known paths and ignores other paths', async () => {
    expect((await get('/.well-known/nope'))!.status).toBe(404);
    expect(await get('/terms')).toBeNull();
  });
});

describe('MCP server', () => {
  it('initializes, negotiating the protocol version', async () => {
    const res = await handleMcpRequest(
      rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
    );
    const body = (await res.json()) as { result: { protocolVersion: string; capabilities: object } };
    expect(body.result.protocolVersion).toBe('2025-06-18');
    expect(body.result.capabilities).toHaveProperty('tools');

    const unknown = await handleMcpRequest(rpc({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } }));
    expect(((await unknown.json()) as { result: { protocolVersion: string } }).result.protocolVersion).toBe('2025-11-25');
  });

  it('accepts notifications with 202 and rejects GET', async () => {
    const note = await handleMcpRequest(rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    expect(note.status).toBe(202);
    const getRes = await handleMcpRequest(new Request(`${ORIGIN}/mcp`));
    expect(getRes.status).toBe(405);
  });

  it('lists tools and plans a route with GPX', async () => {
    const list = (await (await handleMcpRequest(rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))).json()) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools[0]!.name).toBe('plan_route');

    const sent: string[] = [];
    const res = await handleMcpRequest(
      rpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'plan_route',
          arguments: { waypoints: [{ lat: -31.95, lon: 115.86 }, { lat: -31.94, lon: 115.86 }], activity: 'ride', include_gpx: true, name: 'A & B' },
        },
      }),
      fakeRoute(sent)
    );
    const { result } = (await res.json()) as {
      result: { isError: boolean; structuredContent: Record<string, unknown> };
    };
    expect(result.isError).toBe(false);
    expect(result.structuredContent.distance_km).toBe(1.11);
    expect(result.structuredContent.ascent_m).toBeGreaterThan(0);
    expect(String(result.structuredContent.gpx)).toContain('<name>A &#38; B</name>');
    expect(JSON.parse(sent[0]!).costing).toBe('bicycle');
  });

  it('returns tool errors for bad input and upstream failures', async () => {
    const bad = await handleMcpRequest(
      rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'plan_route', arguments: { waypoints: [{ lat: 0, lon: 0 }] } } })
    );
    expect(((await bad.json()) as { result: { isError: boolean } }).result.isError).toBe(true);

    const limited = await handleMcpRequest(
      rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'plan_route', arguments: { waypoints: [{ lat: 0, lon: 0 }, { lat: 0, lon: 0.01 }] } } }),
      async () => Response.json({ error: 'Too many requests' }, { status: 429 })
    );
    const body = (await limited.json()) as { result: { isError: boolean; content: { text: string }[] } };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]!.text).toMatch(/Rate limited/);
  });

  it('builds pedestrian bodies for runs', () => {
    const body = buildValhallaBody([{ lat: 1, lon: 2 }, { lat: 1.01, lon: 2 }], 'run', 'direct');
    expect(body.costing).toBe('pedestrian');
    expect(body.elevation_interval).toBe(30);
  });
});

describe('MCP plan_route with a real Valhalla response', () => {
  it('parses shape and inline elevation (FOSSGIS, Perth CBD → Kings Park, run)', async () => {
    const fixture = JSON.stringify(valhallaFixture);
    const res = await handleMcpRequest(
      rpc({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'plan_route',
          arguments: { waypoints: [{ lat: -31.9523, lon: 115.8613 }, { lat: -31.96, lon: 115.845 }], include_gpx: true },
        },
      }),
      async () => new Response(fixture, { headers: { 'Content-Type': 'application/json' } })
    );
    const { result } = (await res.json()) as { result: { isError: boolean; structuredContent: Record<string, number | string> } };
    expect(result.isError).toBe(false);
    expect(result.structuredContent.distance_km).toBe(3.05);
    expect(result.structuredContent.max_elevation_m).toBe(84);
    expect(result.structuredContent.ascent_m).toBeGreaterThan(60);
    expect(result.structuredContent.ascent_m).toBeLessThan(140);
    expect(String(result.structuredContent.gpx).match(/<trkpt /g)!.length).toBeGreaterThan(50);
  });
});
