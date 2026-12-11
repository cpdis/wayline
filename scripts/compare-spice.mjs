#!/usr/bin/env node
/**
 * Compares Spice (laneways / trails) between two deployments, e.g. production and staging.
 *
 *   node scripts/compare-spice.mjs https://wayline.run https://wayline-staging.<sub>.workers.dev
 *
 * Runs the app's own enhanceRouteWaypoints (bundled from src/lib/routeEnhancer.ts with esbuild)
 * on a fixed set of real routes, with `/api/discover` pointed at each host in turn, and prints the
 * raw candidate counts, the detours picked and whether they match. Each route is then spiced a
 * second time on the second host to show whether its discover cache answered.
 *
 * Calls are paced (~2.5 s apart) to stay under /api/discover's 30/min per-IP limit.
 */
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const [hostA, hostB] = process.argv.slice(2);
if (!hostA || !hostB) {
  console.error('usage: node scripts/compare-spice.mjs <hostA> <hostB>');
  process.exit(2);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = mkdtempSync(path.join(tmpdir(), 'spice-compare-'));
const outFile = path.join(outDir, 'enhancer.mjs');
await build({
  entryPoints: [path.join(ROOT, 'src/lib/routeEnhancer.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: outFile,
  logLevel: 'error',
  define: { 'import.meta.env': '{}' },
});
writeFileSync(path.join(outDir, 'package.json'), '{"type":"module"}');
const { enhanceRouteWaypoints } = await import(pathToFileURL(outFile).href);

/** Real routes as waypoint lists [lng, lat]; legs are straight lines (same for both hosts). */
const ROUTES = [
  { name: 'Perth CBD loop', mode: 'laneways', pts: [[115.8540, -31.9520], [115.8640, -31.9530], [115.8660, -31.9580], [115.8560, -31.9585], [115.8540, -31.9520]] },
  { name: 'Melbourne CBD', mode: 'laneways', pts: [[144.9560, -37.8180], [144.9700, -37.8140], [144.9730, -37.8100], [144.9600, -37.8090]] },
  { name: 'London Soho to Covent Garden', mode: 'laneways', pts: [[-0.1400, 51.5150], [-0.1310, 51.5120], [-0.1230, 51.5110], [-0.1250, 51.5150]] },
  { name: 'Kings Park, Perth', mode: 'trails', pts: [[115.8400, -31.9600], [115.8300, -31.9620], [115.8250, -31.9680], [115.8380, -31.9700]] },
  { name: 'Hampstead Heath', mode: 'trails', pts: [[-0.1650, 51.5550], [-0.1600, 51.5640], [-0.1700, 51.5700], [-0.1780, 51.5620]] },
  { name: 'Golden Gate Park', mode: 'trails', pts: [[-122.5050, 37.7690], [-122.4800, 37.7700], [-122.4600, 37.7710], [-122.4800, 37.7680]] },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waypointsFor = (pts) => pts.map(([lng, lat], i) => ({ id: `w${i}`, lng, lat }));

async function spice(host, route) {
  const raw = { status: null, source: null, cache: null, stale: false, fallback: false, count: null };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (url !== '/api/discover') throw new Error(`unexpected fetch ${url}`);
    const res = await realFetch(`${host}/api/discover`, {
      ...init,
      headers: { ...(init?.headers ?? {}), Origin: host },
    });
    const text = await res.text();
    raw.status = res.status;
    try {
      const j = JSON.parse(text);
      raw.source = j.source ?? null;
      raw.cache = j.cache ?? null;
      raw.stale = Boolean(j.stale);
      raw.fallback = Boolean(j.fallback);
      raw.count = Array.isArray(j.candidates) ? j.candidates.length : null;
    } catch {
      // keep nulls
    }
    return new Response(text, { status: res.status, headers: res.headers });
  };
  const t0 = Date.now();
  try {
    const r = await enhanceRouteWaypoints(route.mode, waypointsFor(route.pts), [], {});
    const original = new Set(route.pts.map(([lng, lat]) => `${lat},${lng}`));
    const added = r.waypoints
      .filter((w) => !original.has(`${w.lat},${w.lng}`))
      .map((w) => `${w.lat.toFixed(5)},${w.lng.toFixed(5)}`);
    return { ...raw, ms: Date.now() - t0, ok: true, summary: r.summary, added };
  } catch (err) {
    return { ...raw, ms: Date.now() - t0, ok: false, summary: String(err?.message ?? err), added: [] };
  } finally {
    globalThis.fetch = realFetch;
  }
}

const fmt = (h, r) =>
  `  ${h.padEnd(5)} ${String(r.status).padEnd(4)} src=${r.source ?? '-'} cache=${r.cache ?? '-'}${r.stale ? ' STALE' : ''}${r.fallback ? ' FALLBACK' : ''} raw=${r.count ?? '-'} ${r.ms}ms\n        ${r.summary}\n        picks: ${r.added.join(' | ') || '(none)'}`;

let same = 0;
for (const route of ROUTES) {
  console.log(`\n${route.name} [${route.mode}]`);
  const a = await spice(hostA, route);
  await sleep(Number(process.env.SPICE_PACE_MS ?? 2500));
  const b = await spice(hostB, route);
  await sleep(Number(process.env.SPICE_PACE_MS ?? 2500));
  const b2 = await spice(hostB, route);
  await sleep(Number(process.env.SPICE_PACE_MS ?? 2500));
  console.log(fmt('A', a));
  console.log(fmt('B', b));
  console.log(fmt('B#2', b2));
  const match = a.ok === b.ok && a.added.join() === b.added.join();
  if (match) same += 1;
  console.log(`  picks match: ${match ? 'yes' : 'NO'}; repeat on B ${b2.cache === 'hit' ? 'hit the cache' : 'did not hit the cache'}`);
}
console.log(`\n${same}/${ROUTES.length} routes picked identical detours on both hosts.`);
