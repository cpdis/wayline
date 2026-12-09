#!/usr/bin/env node
/**
 * Smoke test of GET /api/pois against a local `wrangler dev`.
 *
 *   node scripts/e2e-pois.mjs
 *
 * Talks to nothing but localhost: a fake Postpass/Overpass on loopback (POI_TEST_UPSTREAM_URL),
 * `Bearer test:<id>:<pro|free>` auth (ROOM_TEST_AUTH, loopback only) and a 2-second freshness
 * window (POI_TEST_FRESH_SECONDS, loopback only) so stale-on-error can be exercised.
 * Covers: 403 origin, 401/402, validation, miss → hit through caches.default, Overpass
 * fallback, stale-on-error and 503 + Retry-After with nothing cached.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8787 + Math.floor(Math.random() * 1000);
const FAKE_PORT = PORT + 1000;
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = `http://localhost:${PORT}`;
const PRO = 'Bearer test:e2e_pro_user:pro';
const FREE = 'Bearer test:e2e_free_user:free';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
const failures = [];
function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ok    ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// --- Fake upstreams ----------------------------------------------------------------------------------

const upstream = { postpass: 'ok', overpass: 'ok', calls: { postpass: 0, overpass: 0 } };

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });
}

async function startFake() {
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    const query = new URLSearchParams(body).get('data') ?? '';
    if (req.url === '/postpass') {
      upstream.calls.postpass += 1;
      if (upstream.postpass !== 'ok') {
        res.writeHead(429, { 'content-type': 'text/plain' });
        return res.end('Too Many Requests');
      }
      const m = /ST_MakeEnvelope\(([-\d.]+), ([-\d.]+),/.exec(query);
      const lng = Number(m?.[1]) + 0.012;
      const lat = Number(m?.[2]) + 0.021;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          type: 'FeatureCollection',
          features: [
            { type: 'Feature', geometry: { type: 'Point', coordinates: [lng, lat] }, properties: { amenity: 'drinking_water', name: null } },
            { type: 'Feature', geometry: { type: 'Point', coordinates: [lng + 0.01, lat] }, properties: { amenity: 'cafe', name: 'Fake Cafe' } },
          ],
        })
      );
    }
    if (req.url === '/overpass') {
      upstream.calls.overpass += 1;
      if (upstream.overpass !== 'ok') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<html><body>rate_limited</body></html>');
      }
      const m = /\(([-\d.]+),([-\d.]+),/.exec(query);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          elements: [{ type: 'node', id: 7, lat: Number(m?.[1]) + 0.01, lon: Number(m?.[2]) + 0.01, tags: { amenity: 'toilets', name: 'Fake WC' } }],
        })
      );
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(FAKE_PORT, '127.0.0.1', resolve));
  return server;
}

// --- Worker ------------------------------------------------------------------------------------------

async function startWorker(vars) {
  const persistDir = mkdtempSync(path.join(tmpdir(), 'wayline-pois-e2e-'));
  if (!existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
    writeFileSync(path.join(ROOT, 'dist', 'index.html'), '<!doctype html><title>Wayline</title>');
  }
  const args = ['wrangler', 'dev', '--port', String(PORT), '--ip', '127.0.0.1', '--inspector-port', String(PORT + 2000), '--persist-to', persistDir];
  for (const [k, v] of Object.entries(vars)) args.push('--var', `${k}:${v}`);
  const child = spawn('npx', args, {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
  });
  let log = '';
  child.stdout.on('data', (c) => (log += c));
  child.stderr.on('data', (c) => (log += c));
  const stop = async () => {
    // Stop the wrangler process group we started, by PID.
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      // already gone
    }
    await sleep(1500);
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // already gone
    }
    rmSync(persistDir, { recursive: true, force: true });
  };
  for (let i = 0; i < 120; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/liveblocks-auth`);
      if (res.status === 410) return { stop, log: () => log, pid: child.pid };
    } catch {
      // not up yet
    }
    await sleep(500);
  }
  await stop();
  throw new Error(`wrangler dev did not start:\n${log.slice(-2000)}`);
}

async function get(query, { auth = PRO, origin = ORIGIN, ip } = {}) {
  const res = await fetch(`${BASE}/api/pois?${query}`, {
    headers: {
      ...(origin ? { Origin: origin } : {}),
      ...(auth ? { Authorization: auth } : {}),
      ...(ip ? { 'CF-Connecting-IP': ip } : {}),
    },
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, body };
}

// --- Run ---------------------------------------------------------------------------------------------

const fake = await startFake();
const worker = await startWorker({
  ROOM_TEST_AUTH: '1',
  POI_TEST_UPSTREAM_URL: `http://127.0.0.1:${FAKE_PORT}`,
  POI_TEST_FRESH_SECONDS: '2',
});
console.log(`wrangler dev on ${BASE} (pid ${worker.pid}), fake upstream on ${FAKE_PORT}`);

try {
  const TILE_A = 'bbox=115.851,-31.949,115.899,-31.901&types=water,toilet,cafe';

  let r = await get(TILE_A, { origin: 'https://evil.example' });
  check('foreign origin → 403', r.status === 403, String(r.status));

  r = await get(TILE_A, { auth: null });
  check('no token → 401', r.status === 401, String(r.status));
  r = await get(TILE_A, { auth: FREE });
  check('free user → 402 pro_required', r.status === 402 && r.body?.code === 'pro_required', JSON.stringify(r.body));
  check('401/402 not cacheable', r.headers.get('cache-control') === 'no-store');

  r = await get('bbox=115.8,-32,116.0,-31.8');
  check('oversized bbox → 400', r.status === 400 && /too large/.test(r.body?.error ?? ''), JSON.stringify(r.body));
  r = await get('bbox=115.8,-32,115.9');
  check('malformed bbox → 400', r.status === 400, JSON.stringify(r.body));
  r = await get(`${TILE_A}&types=beer`.replace('&types=water,toilet,cafe', ''));
  check('unknown type → 400', r.status === 400, JSON.stringify(r.body));
  check('validation made no upstream call', upstream.calls.postpass === 0 && upstream.calls.overpass === 0);

  r = await get(TILE_A);
  check('Pro, cold → 200', r.status === 200, JSON.stringify(r.body));
  check('cold: one tile miss', r.headers.get('x-wayline-poi-cache') === 'hit=0;miss=1;stale=0;failed=0', r.headers.get('x-wayline-poi-cache'));
  check('features + OSM attribution', r.body?.features?.length === 2 && /OpenStreetMap/.test(r.body?.attribution ?? ''), JSON.stringify(r.body));
  check('upstream called once', upstream.calls.postpass === 1);
  await sleep(300);

  r = await get(TILE_A);
  check('second call is a cache hit', r.headers.get('x-wayline-poi-cache') === 'hit=1;miss=0;stale=0;failed=0', r.headers.get('x-wayline-poi-cache'));
  check('no new upstream call on hit', upstream.calls.postpass === 1, String(upstream.calls.postpass));

  // Overpass fallback on a fresh tile.
  upstream.postpass = 'fail';
  r = await get('bbox=115.951,-31.949,115.999,-31.901&types=toilet');
  check('Postpass 429 → Overpass fallback 200', r.status === 200 && r.body?.features?.[0]?.name === 'Fake WC', JSON.stringify(r.body));

  // Stale-on-error: tile A is now older than the 2 s test freshness and both upstreams fail.
  upstream.overpass = 'fail';
  await sleep(2500);
  const before = upstream.calls.postpass;
  r = await get(TILE_A);
  check('stale tile served when upstreams fail', r.status === 200 && r.body?.stale === true && r.body?.features?.length === 2, JSON.stringify(r.body));
  check('stale counted in header', r.headers.get('x-wayline-poi-cache') === 'hit=0;miss=0;stale=1;failed=0', r.headers.get('x-wayline-poi-cache'));
  check('stale path did try upstream', upstream.calls.postpass === before + 1);

  // Nothing cached + upstream down → 503 with Retry-After, and the failure is not cached.
  r = await get('bbox=116.051,-31.949,116.099,-31.901');
  check('uncached + upstream down → 503', r.status === 503 && r.body?.code === 'upstream_unavailable', JSON.stringify(r.body));
  check('503 has Retry-After', r.headers.get('retry-after') === '60', r.headers.get('retry-after'));
  upstream.postpass = 'ok';
  upstream.overpass = 'ok';
  r = await get('bbox=116.051,-31.949,116.099,-31.901');
  check('failure was not cached: recovers with a miss', r.status === 200 && r.headers.get('x-wayline-poi-cache') === 'hit=0;miss=1;stale=0;failed=0', r.headers.get('x-wayline-poi-cache'));
} finally {
  await worker.stop();
  fake.close();
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) process.exit(1);
