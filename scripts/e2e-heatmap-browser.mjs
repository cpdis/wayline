#!/usr/bin/env node
/**
 * Browser check of the personal heatmap: import, privacy trimming, rendering, delete-all.
 *
 *   VITE_SUPABASE_URL=https://heatmap-e2e.supabase.co VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_test \
 *     npx vite --port 5199 --strictPort
 *   node --experimental-strip-types scripts/e2e-heatmap-browser.mjs [http://localhost:5199] \
 *     [--tracks 300] [--screenshots <dir>] [--profile]
 *
 * Nothing real is contacted: every request to the Supabase host is answered by an in-memory fake
 * in this script (page.route), `/api/me/entitlements` is answered as a Pro account (then as a
 * lapsed one, then as a host with no billing at all), and the crew
 * and Garmin endpoints are stubbed. The archive is ~300 synthetic GPX files in one ZIP, built with
 * the same test kit the unit tests use.
 *
 * No basemap host is contacted either: the map style is replaced by a flat background.
 *
 * The timings it prints come from headless Chromium's software GL, where drawing the map is the
 * slow part (MapLibre's own render call is a few milliseconds; the rest of each frame is the
 * software rasteriser). Read them as relative numbers. With --tracks 1000 the frame-gap check
 * fails there for that reason alone. --profile prints main-thread self time during the import.
 *
 * Needs Playwright resolvable from Node (it is not a dependency of this repo), e.g.
 * NODE_PATH=$(npm root -g).
 */
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildZip, seededRandom, syntheticGpx } from '../src/lib/heatmap/testKit.ts';
import { decodeParts } from '../shared/heatmap/polyline.ts';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = process.argv.find((a) => a.startsWith('http')) ?? 'http://localhost:5199';
const argAfter = (flag) => {
  const at = process.argv.indexOf(flag);
  return at > 0 ? process.argv[at + 1] : null;
};
const TRACK_COUNT = Number(argAfter('--tracks') ?? 300);
const SHOT_DIR = argAfter('--screenshots');
const SUPABASE = 'https://heatmap-e2e.supabase.co';
const USER_ID = '11111111-2222-4333-8444-555555555555';
const ROOM = 'heatmap-e2e-room';
// The app's default map centre (Perth); the privacy zone is placed by clicking the map centre.
const CENTER = [115.842, -31.956];

let passed = 0;
const failures = [];
function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ok    ${name}${detail ? ` (${detail})` : ''}`);
  } else {
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/** Closest approach of segment a-b to point c, in metres (flat approximation, fine at this scale). */
function segmentMetres(a, b, c) {
  const kx = 111_195 * Math.cos((c[1] * Math.PI) / 180);
  const ax = (a[0] - c[0]) * kx, ay = (a[1] - c[1]) * 111_195;
  const bx = (b[0] - c[0]) * kx, by = (b[1] - c[1]) * 111_195;
  const dx = bx - ax, dy = by - ay;
  const len = dx * dx + dy * dy;
  const t = len === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len));
  return Math.hypot(ax + t * dx, ay + t * dy);
}

function metres(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLng = (b[0] - a[0]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_008.8 * Math.asin(Math.sqrt(h));
}

// --- The archive ---------------------------------------------------------------------------------

async function buildArchive() {
  const rand = seededRandom(20261208);
  const files = [];
  let rawBytes = 0;
  const day = 86_400_000;
  for (let i = 0; i < TRACK_COUNT; i++) {
    const bike = i % 3 === 0;
    // Every activity starts within ~250 m of the centre (a home), like a real export.
    const gpx = syntheticGpx({
      lng: CENTER[0] + (rand() - 0.5) * 0.004,
      lat: CENTER[1] + (rand() - 0.5) * 0.004,
      meters: bike ? 12_000 + rand() * 18_000 : 4_000 + rand() * 8_000,
      speed: bike ? 7 : 3,
      startMs: Date.UTC(2023, 0, 1, 6, 30) + i * day + Math.floor(rand() * 3600) * 1000,
      seed: 1000 + i,
      type: bike ? 'cycling' : 'running',
    });
    const data = new TextEncoder().encode(gpx);
    rawBytes += data.length;
    files.push({ name: `activities/${String(i).padStart(4, '0')}.gpx`, data });
  }
  // Two members that must be skipped or reported, never fatal.
  files.push({ name: 'activities.csv', data: new TextEncoder().encode('id,name\n1,Morning run\n') });
  files.push({ name: 'activities/broken.gpx', data: new TextEncoder().encode('this is not a gpx file') });
  const zip = await buildZip(files);
  return { zip, rawBytes };
}

// --- A fake Supabase, in memory ------------------------------------------------------------------

function makeFakeSupabase() {
  const db = {
    tracks: new Map(),
    settings: null,
    shares: new Set(),
    upserts: 0,
    patches: 0,
    nextId: 1,
    log: [],
  };
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'access-control-expose-headers': 'content-range',
  };
  const json = (route, status, body, headers = {}) =>
    route.fulfill({ status, headers: { ...cors, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const pick = (row, select) => {
    if (!select || select === '*') return row;
    const out = {};
    for (const col of select.split(',')) out[col] = row[col];
    return out;
  };

  async function handle(route) {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const q = url.searchParams;
    const wantsObject = (req.headers().accept ?? '').includes('vnd.pgrst.object');

    if (url.pathname === '/auth/v1/user') return json(route, 200, { id: USER_ID, aud: 'authenticated', email: 'e2e@example.invalid' });
    if (url.pathname.startsWith('/auth/v1/')) return json(route, 200, {});

    if (url.pathname === '/rest/v1/heatmap_tracks') {
      const all = () => [...db.tracks.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
      if (method === 'GET') {
        const rows = all();
        if (q.get('select') === 'updated_at') {
          const latest = rows.map((r) => r.updated_at).sort().pop();
          return json(route, 200, latest ? [{ updated_at: latest }] : [], {
            'content-range': rows.length ? `0-0/${rows.length}` : `*/0`,
          });
        }
        const offset = Number(q.get('offset') ?? 0);
        const limit = Number(q.get('limit') ?? 1000);
        return json(route, 200, rows.slice(offset, offset + limit).map((r) => pick(r, q.get('select'))));
      }
      if (method === 'POST') {
        db.upserts += 1;
        const rows = JSON.parse(req.postData() ?? '[]');
        const stored = rows.map((row) => {
          const key = `${row.user_id}|${row.source}|${row.external_activity_id}`;
          const existing = db.tracks.get(key);
          const next = {
            ...existing,
            ...row,
            id: existing?.id ?? `00000000-0000-4000-8000-${String(db.nextId++).padStart(12, '0')}`,
            updated_at: new Date().toISOString(),
          };
          db.tracks.set(key, next);
          return next;
        });
        return json(route, 201, stored.map((r) => pick(r, q.get('select'))));
      }
      if (method === 'PATCH') {
        db.patches += 1;
        const id = (q.get('id') ?? '').replace(/^eq\./, '');
        const patch = JSON.parse(req.postData() ?? '{}');
        for (const [key, row] of db.tracks) if (row.id === id) db.tracks.set(key, { ...row, ...patch, updated_at: new Date().toISOString() });
        return json(route, 204, null);
      }
      if (method === 'DELETE') {
        const idFilter = q.get('id');
        if (idFilter?.startsWith('in.')) {
          const ids = new Set(idFilter.slice(4, -1).split(',').map((s) => s.replace(/"/g, '')));
          for (const [key, row] of db.tracks) if (ids.has(row.id)) db.tracks.delete(key);
        } else if (q.get('user_id') === `eq.${USER_ID}`) {
          db.tracks.clear();
        }
        return json(route, 204, null);
      }
    }

    if (url.pathname === '/rest/v1/heatmap_settings') {
      if (method === 'GET') return json(route, 200, wantsObject ? db.settings : db.settings ? [db.settings] : []);
      if (method === 'POST') {
        const body = JSON.parse(req.postData() ?? '{}');
        db.settings = Array.isArray(body) ? body[0] : body;
        return json(route, 201, null);
      }
      if (method === 'DELETE') {
        db.settings = null;
        return json(route, 204, null);
      }
    }

    if (url.pathname === '/rest/v1/room_heatmap_shares') {
      if (method === 'GET') {
        const rows = [...db.shares].map((room_id) => ({ room_id }));
        return json(route, 200, wantsObject ? (rows[0] ?? null) : rows);
      }
      if (method === 'POST') {
        const body = JSON.parse(req.postData() ?? '{}');
        db.shares.add((Array.isArray(body) ? body[0] : body).room_id);
        return json(route, 201, null);
      }
      if (method === 'DELETE') {
        db.shares.clear();
        return json(route, 204, null);
      }
    }

    // Everything else the app reads (profiles, saved routes...): an empty result.
    db.log.push(`${method} ${url.pathname}`);
    return json(route, 200, wantsObject ? null : []);
  }
  return { db, handle };
}

// --- Page helpers --------------------------------------------------------------------------------

/** Finds the live MapLibre map by wrapping a prototype method on the module the app itself imports. */
async function captureMap(page) {
  await page.evaluate(async () => {
    // The exact URL the app loaded, so this import resolves to the same module instance.
    const url = performance
      .getEntriesByType('resource')
      .map((entry) => entry.name)
      .find((name) => /maplibre-gl\.m?js(\?v=|$)/.test(name));
    if (!url) throw new Error('maplibre module not found among the loaded resources');
    const mod = await import(/* @vite-ignore */ url);
    const MapClass = mod.Map ?? mod.default?.Map;
    for (const name of Object.getOwnPropertyNames(MapClass.prototype)) {
      const original = MapClass.prototype[name];
      if (name === 'constructor' || typeof Object.getOwnPropertyDescriptor(MapClass.prototype, name).value !== 'function') continue;
      MapClass.prototype[name] = function patched(...args) {
        (window.heatmapE2eMaps ??= new Set()).add(this);
        MapClass.prototype[name] = original;
        return original.apply(this, args);
      };
    }
  });
  // Any call will do; moving the pointer over the canvas makes several.
  const box = await page.locator('.maplibregl-canvas').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.move(box.x + box.width / 2 + 5, box.y + box.height / 2 + 5);
  await page.waitForFunction(() => {
    // The main map is the one that owns the import ghost layer (thumbnails and previews do not).
    for (const map of window.heatmapE2eMaps ?? []) if (map.style && map.getLayer('import-ghost-line')) window.heatmapE2eMap = map;
    return Boolean(window.heatmapE2eMap);
  }, null, { timeout: 10_000 });
}

const mapInfo = (page) =>
  page.evaluate(() => {
    const map = window.heatmapE2eMap;
    const style = map.getStyle();
    const order = style.layers.map((l) => l.id);
    const describe = (id) => {
      const data = style.sources[id]?.data;
      const features = data?.features ?? [];
      return {
        present: Boolean(style.sources[id]),
        features: features.length,
        tracks: features.reduce((sum, f) => sum + (f.properties?.tracks ?? 0), 0),
        bySport: features.reduce((acc, f) => {
          acc[f.properties?.sport] = (acc[f.properties?.sport] ?? 0) + (f.properties?.tracks ?? 0);
          return acc;
        }, {}),
        lines: features.reduce((sum, f) => sum + (f.geometry?.coordinates?.length ?? 0), 0),
        zoneFeatures: features.filter((f) => f.geometry?.type === 'Polygon').length,
      };
    };
    const at = (id) => order.indexOf(id);
    return {
      personal: describe('heatmap-personal'),
      crew: describe('heatmap-crew'),
      zones: describe('heatmap-zones'),
      layers: order.filter((id) => id.startsWith('heatmap-')),
      visibility: Object.fromEntries(
        order.filter((id) => id.startsWith('heatmap-')).map((id) => [id, map.getLayoutProperty(id, 'visibility') ?? 'visible'])
      ),
      belowRoute: at('heatmap-personal-core') >= 0 && at('heatmap-personal-core') < at('import-ghost-line'),
      above: order.slice(at('heatmap-personal-core') + 1).filter((id) => !id.startsWith('heatmap-')).length,
    };
  });

/** Frame intervals over a two second animated pan and zoom. */
const measurePan = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        const map = window.heatmapE2eMap;
        const times = [];
        let last = performance.now();
        // Time spent in MapLibre's own render call on the main thread, as opposed to waiting for the GPU process.
        const RENDER = '_render';
        let inRender = 0;
        const render = map[RENDER];
        map[RENDER] = function timed(...args) {
          const t = performance.now();
          try {
            return render.apply(this, args);
          } finally {
            inRender += performance.now() - t;
          }
        };
        const onRender = () => {
          const now = performance.now();
          times.push(now - last);
          last = now;
        };
        map.on('render', onRender);
        map.once('moveend', () => {
          map.off('render', onRender);
          map[RENDER] = render;
          times.sort((a, b) => a - b);
          resolve({ renderMs: inRender / Math.max(1, times.length), frames: times.length, median: times[Math.floor(times.length / 2)], p95: times[Math.floor(times.length * 0.95)], max: times[times.length - 1] });
        });
        map.easeTo({ center: [map.getCenter().lng + 0.03, map.getCenter().lat + 0.02], zoom: 12, duration: 2000 });
      })
  );

async function eventually(fn, label, timeoutMs = 15_000) {
  const start = Date.now();
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    if (Date.now() - start > timeoutMs) {
      console.log(`  (timed out waiting for ${label}; last = ${String(last)})`);
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function openPage(browser, viewport, fake, crewBody, plan = 'pro', background = '#e4ebe4') {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const session = {
    access_token: `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub: USER_ID, role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600 })
    ).toString('base64url')}.e2e`,
    refresh_token: 'e2e-refresh',
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: { id: USER_ID, aud: 'authenticated', role: 'authenticated', email: 'e2e@example.invalid', app_metadata: {}, user_metadata: {} },
  };
  await context.addInitScript((value) => {
    localStorage.setItem('sb-heatmap-e2e-auth-token', value);
    localStorage.setItem(
      'wayline:onboarding_v1',
      JSON.stringify({ profileCompleted: true, routesHintDismissed: true, exportHintDismissed: true })
    );
  }, JSON.stringify(session));
  // Registered first, so the specific routes below win. No basemap, font or analytics host is
  // contacted: the style is a flat background and every tile or glyph request gets an empty answer.
  await context.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (route) => {
    const url = route.request().url();
    if (/\/styles\//.test(url) && !/\.(png|pbf|jpg|webp)/.test(url)) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({
          version: 8,
          glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
          sources: {},
          layers: [{ id: 'background', type: 'background', paint: { 'background-color': background } }],
        }),
      });
    }
    return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*' }, body: '' });
  });
  await context.route(`${SUPABASE}/**`, fake.handle);
  const offer = { planCode: 'founding_999', priceUsd: 9.99, label: 'Founding member' };
  await context.route('**/api/me/entitlements', (route) =>
    plan === 'none'
      ? // A host without billing (the Vercel deployment): the endpoint does not exist.
        route.fulfill({ status: 404, contentType: 'text/html', body: '<!doctype html><title>Not found</title>' })
      : route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            plan === 'pro'
              ? { isPro: true, planCode: 'founding_999', status: 'active', renewsAt: '2027-12-01T00:00:00Z', endsAt: null, cancelAtPeriodEnd: false, savedRouteLimit: null, activeOffer: offer }
              : { isPro: false, planCode: 'free', status: 'canceled', renewsAt: null, endsAt: '2026-11-01T00:00:00Z', cancelAtPeriodEnd: false, savedRouteLimit: 10, activeOffer: offer }
          ),
        })
  );
  await context.route('**/api/heatmap/garmin-sync', (route) => route.fulfill({ status: 404, body: 'Not found' }));
  await context.route('**/api/rooms-heatmap/**', (route) =>
    fake.db.shares.has(ROOM)
      ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(crewBody) })
      : route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ code: 'not_sharing' }) })
  );
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await page.goto(`${BASE}/r/${ROOM}`);
  await page.waitForSelector('.maplibregl-canvas', { timeout: 30_000 });
  return { context, page, errors };
}

// --- The run -------------------------------------------------------------------------------------

console.log(`Building a ZIP of ${TRACK_COUNT} synthetic GPX activities...`);
const { zip, rawBytes } = await buildArchive();
const work = join(tmpdir(), `wayline-heatmap-e2e-${process.pid}`);
mkdirSync(work, { recursive: true });
const zipPath = join(work, 'export.zip');
writeFileSync(zipPath, zip);
console.log(`  ${(zip.length / 1048576).toFixed(1)} MiB zipped, ${(rawBytes / 1048576).toFixed(1)} MiB of GPX`);
if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });

const crewBody = {
  sharers: 2,
  contributors: 2,
  truncated: false,
  tracks: [],
};

const browser = await chromium.launch({ args: ['--enable-precise-memory-info'] });
const fake = makeFakeSupabase();
let exitCode = 0;
try {
  const { context, page, errors } = await openPage(browser, { width: 1280, height: 800 }, fake, crewBody);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  const heapMb = async () => {
    const { metrics } = await cdp.send('Performance.getMetrics');
    return metrics.find((m) => m.name === 'JSHeapUsedSize').value / 1048576;
  };

  console.log('\nLauncher and panel');
  await page.click('#layers-btn');
  check('heatmap is in Layers for a billing-enabled host', await eventually(() => page.locator('#heatmap-open-btn').isVisible(), 'launcher'));
  await captureMap(page);
  await page.click('#heatmap-open-btn');
  await page.waitForSelector('#heatmap-panel');
  check('panel opens with an empty heatmap', await eventually(() => page.locator('#heatmap-add-zone').isVisible(), 'panel body') && (await page.locator('#heatmap-count').count()) === 0);
  check('no upgrade prompt for a Pro account', (await page.locator('#heatmap-upgrade-btn').count()) === 0);
  check('Garmin auto-sync section is absent while the server flag is off', (await page.locator('#heatmap-garmin-sync').count()) === 0);
  if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, 'heatmap-desktop-empty.png') });

  console.log('\nPrivacy zone, set before importing');
  await page.click('#heatmap-add-zone');
  const canvasBox = await page.locator('.maplibregl-canvas').boundingBox();
  const centrePx = await page.evaluate((c) => {
    const p = window.heatmapE2eMap.project(c);
    return { x: p.x, y: p.y };
  }, CENTER);
  await page.mouse.click(canvasBox.x + centrePx.x, canvasBox.y + centrePx.y);
  check('map click placed a draft zone', await eventually(async () => (await mapInfo(page)).zones.zoneFeatures === 1, 'zone feature'));
  await page.click('#heatmap-apply-zones');
  check('zone saved to heatmap_settings', await eventually(() => fake.db.settings?.privacy_zones?.length === 1, 'settings saved'));
  const zone = fake.db.settings?.privacy_zones?.[0];
  check('saved zone is at the clicked point', Boolean(zone) && metres([zone.lng, zone.lat], CENTER) < 30, zone ? `${metres([zone.lng, zone.lat], CENTER).toFixed(1)} m off, radius ${zone.radiusM} m` : 'none');
  check('route was not edited by the zone click', (await page.evaluate(() => window.heatmapE2eMap.getStyle().sources['route-waypoints']?.data?.features?.length ?? 0)) === 0);

  await page.evaluate((c) => window.heatmapE2eMap.jumpTo({ center: c, zoom: 13 }), CENTER);
  const baseline = await measurePan(page);
  await page.evaluate((c) => window.heatmapE2eMap.jumpTo({ center: c, zoom: 13 }), CENTER);

  console.log('\nImport');
  await page.evaluate(() => {
    const probe = { maxGap: 0, last: performance.now(), frames: 0, peakHeap: 0, running: true, longestTask: 0, longTasks: 0, renderMs: 0, renders: 0 };
    window.heatmapE2eProbe = probe;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!probe.running) return;
        probe.longTasks += 1;
        probe.longestTask = Math.max(probe.longestTask, entry.duration);
      }
    }).observe({ entryTypes: ['longtask'] });
    const tick = (now) => {
      probe.maxGap = Math.max(probe.maxGap, now - probe.last);
      probe.last = now;
      probe.frames += 1;
      if (performance.memory) probe.peakHeap = Math.max(probe.peakHeap, performance.memory.usedJSHeapSize);
      if (probe.running) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const heapBefore = await heapMb();
  let heapPeak = heapBefore;
  const sampler = setInterval(() => void heapMb().then((v) => (heapPeak = Math.max(heapPeak, v))).catch(() => {}), 100);
  const profiling = process.argv.includes('--profile');
  if (profiling) {
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.start');
  }
  const started = Date.now();
  await page.setInputFiles('#heatmap-file-input', zipPath);
  const phases = new Set();
  const done = await eventually(
    async () => {
      const phase = await page.locator('#heatmap-import-status').getAttribute('data-phase').catch(() => null);
      if (phase) phases.add(phase);
      return phase === 'done' || phase === 'error' || phase === 'cancelled';
    },
    'import to finish',
    180_000
  );
  const wallMs = Date.now() - started;
  clearInterval(sampler);
  if (profiling) {
    // Main-thread self time by function, to see what a long task is made of.
    const { profile } = await cdp.send('Profiler.stop');
    const self = new Map();
    const byId = new Map(profile.nodes.map((node) => [node.id, node]));
    profile.samples.forEach((id, i) => {
      const frame = byId.get(id).callFrame;
      const key = `${frame.functionName || '(anonymous)'} ${frame.url.split('/').pop().split('?')[0]}:${frame.lineNumber}`;
      self.set(key, (self.get(key) ?? 0) + (profile.timeDeltas[i] ?? 0) / 1000);
    });
    console.log('  main-thread self time during import (ms):');
    for (const [key, ms] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 14)) console.log(`    ${ms.toFixed(0).padStart(6)}  ${key}`);
  }
  const probe = await page.evaluate(() => {
    window.heatmapE2eProbe.running = false;
    return window.heatmapE2eProbe;
  });
  const statusText = (await page.locator('#heatmap-import-status').innerText()).replace(/\s+/g, ' ');
  check('import finished', done && (await page.locator('#heatmap-import-status').getAttribute('data-phase')) === 'done', statusText);
  console.log(`  import wall time: ${wallMs} ms for ${TRACK_COUNT} activities (phases seen: ${[...phases].join(', ')})`);
  console.log(`  main-thread JS heap: ${heapBefore.toFixed(1)} MiB before, ${heapPeak.toFixed(1)} MiB peak (CDP), ${(probe.peakHeap / 1048576).toFixed(1)} MiB peak (performance.memory); the import worker's heap is not included`);
  console.log(`  longest gap between animation frames during import: ${probe.maxGap.toFixed(0)} ms over ${probe.frames} frames`);
  console.log(`  main-thread long tasks (over 50 ms) during import: ${probe.longTasks}, longest ${probe.longestTask.toFixed(0)} ms`);
  check('UI stayed responsive during the import (no frame gap over 500 ms)', probe.maxGap < 500, `${probe.maxGap.toFixed(0)} ms`);
  check(`all ${TRACK_COUNT} activities were stored`, fake.db.tracks.size === TRACK_COUNT, `${fake.db.tracks.size} rows in ${fake.db.upserts} upserts`);
  check('the broken member is reported, not fatal', /1 (file|could not)|couldn.t be read|skipped|failed/i.test(statusText), statusText);

  const rows = [...fake.db.tracks.values()];
  const columns = new Set(rows.flatMap((r) => Object.keys(r)));
  check('uploaded rows carry only the expected columns',
    [...columns].every((c) => ['id', 'user_id', 'source', 'external_activity_id', 'sport', 'started_at', 'encoded_polyline', 'bbox', 'distance_meters', 'updated_at'].includes(c)),
    [...columns].join(','));
  check('start time is stored as a date only', rows.every((r) => /^\d{4}-\d{2}-\d{2}(T00:00:00(\.000)?(Z|\+00:00))?$/.test(r.started_at ?? '')), rows[0]?.started_at);
  check('source is zip_import', rows.every((r) => r.source === 'zip_import'));
  const sportCount = rows.reduce((acc, r) => ((acc[r.sport] = (acc[r.sport] ?? 0) + 1), acc), {});
  check('sports are classified', sportCount.bike === Math.ceil(TRACK_COUNT / 3) && sportCount.run === TRACK_COUNT - Math.ceil(TRACK_COUNT / 3), JSON.stringify(sportCount));

  let inside = 0;
  let nearest = Infinity;
  let nearestLine = Infinity;
  let points = 0;
  let chars = 0;
  for (const row of rows) {
    chars += row.encoded_polyline.length;
    for (const part of decodeParts(row.encoded_polyline)) {
      part.forEach((p, i) => {
        points += 1;
        const d = metres(p, [zone.lng, zone.lat]);
        nearest = Math.min(nearest, d);
        if (d < zone.radiusM) inside += 1;
        if (i > 0) nearestLine = Math.min(nearestLine, segmentMetres(part[i - 1], p, [zone.lng, zone.lat]));
      });
    }
  }
  check('no stored point lies inside the privacy zone', inside === 0, `${points} points, nearest ${nearest.toFixed(1)} m from the centre, radius ${zone.radiusM} m`);
  check('no drawn line passes through the privacy zone', nearestLine >= zone.radiusM, `closest line ${nearestLine.toFixed(1)} m from the centre`);
  console.log(`  stored geometry: ${points} points, ${(chars / 1024).toFixed(0)} KiB of polyline for ${rows.length} tracks`);

  console.log('\nRendering');
  await eventually(async () => (await mapInfo(page)).personal.tracks === TRACK_COUNT, 'tracks on the map');
  let info = await mapInfo(page);
  check('personal source holds every track', info.personal.tracks === TRACK_COUNT, `${info.personal.features} features, ${info.personal.lines} line parts, ${JSON.stringify(info.personal.bySport)}`);
  check('heatmap layers exist', ['heatmap-personal-glow', 'heatmap-personal-core', 'heatmap-crew-glow', 'heatmap-crew-core'].every((id) => info.layers.includes(id)), info.layers.join(','));
  check('heatmap is drawn below the route layers', info.belowRoute, `${info.above} route layers above it`);
  check('personal layers are visible after an import', info.visibility['heatmap-personal-core'] === 'visible');
  const rendered = await eventually(
    () => page.evaluate(() => window.heatmapE2eMap.queryRenderedFeatures({ layers: ['heatmap-personal-core'] }).length),
    'rendered features'
  );
  check('tracks are actually rendered in the viewport', rendered > 0, `${rendered} rendered features`);
  check('panel count matches', await eventually(async () => (await page.locator('#heatmap-count').innerText()).replace(/[,.\s]/g, '').includes(String(TRACK_COUNT)), 'count text'),
    (await page.locator('#heatmap-count').innerText()).replace(/\s+/g, ' '));

  const frame = await measurePan(page);
  console.log(`  2 s pan/zoom with ${TRACK_COUNT} tracks: ${frame.frames} frames, median ${frame.median.toFixed(1)} ms, p95 ${frame.p95.toFixed(1)} ms, max ${frame.max.toFixed(1)} ms, of which ${frame.renderMs.toFixed(1)} ms per frame is MapLibre's render call on the main thread\n  same pan before the import: ${baseline.frames} frames, median ${baseline.median.toFixed(1)} ms, p95 ${baseline.p95.toFixed(1)} ms, ${baseline.renderMs.toFixed(1)} ms in render (software GL in headless Chromium)`);
  await page.evaluate(() => window.heatmapE2eMap.setLayoutProperty('heatmap-personal-glow', 'visibility', 'none'));
  const coreOnly = await measurePan(page);
  console.log(`  same pan with the glow layer hidden: ${coreOnly.frames} frames, median ${coreOnly.median.toFixed(1)} ms`);
  await page.evaluate(() => window.heatmapE2eMap.setLayoutProperty('heatmap-personal-glow', 'visibility', 'visible'));
  await page.evaluate((c) => window.heatmapE2eMap.jumpTo({ center: c, zoom: 12.5 }), CENTER);
  await page.waitForTimeout(1500);
  if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, 'heatmap-desktop-imported.png') });

  console.log('\nFilters and style reloads');
  await page.click('#heatmap-panel [data-sport="bike"]');
  const renderedSports = () =>
    page.evaluate(() => [...new Set(window.heatmapE2eMap.queryRenderedFeatures({ layers: ['heatmap-personal-core'] }).map((f) => f.properties.sport))].sort().join(','));
  check('sport filter stops rides being drawn', await eventually(async () => (await renderedSports()) === 'run', 'ride filter'), `rendered: ${await renderedSports()}`);
  await page.click('#heatmap-panel [data-sport="bike"]');
  check('and draws them again when switched back on', await eventually(async () => (await renderedSports()) === 'bike,run', 'ride filter off'));

  await page.evaluate(() => {
    const map = window.heatmapE2eMap;
    window.heatmapE2eStyleLoads = 0;
    map.on('style.load', () => (window.heatmapE2eStyleLoads += 1));
    // A full style reload, as a basemap switch does.
    map.setStyle(map.getStyle(), { diff: false });
  });
  await eventually(() => page.evaluate(() => window.heatmapE2eStyleLoads > 0), 'style reload');
  check('layers and data survive a style reload', await eventually(async () => {
    const i = await mapInfo(page);
    return i.personal.tracks === TRACK_COUNT && i.layers.includes('heatmap-personal-core') && i.belowRoute;
  }, 'layers after reload'));

  await page.click('#heatmap-toggle-personal');
  check('toggle hides the personal layers', await eventually(async () => (await mapInfo(page)).visibility['heatmap-personal-core'] === 'none' || (await mapInfo(page)).personal.tracks === 0, 'hidden'));
  await page.click('#heatmap-toggle-personal');
  await eventually(async () => (await mapInfo(page)).personal.tracks === TRACK_COUNT, 'shown again');

  console.log('\nRe-import and reload');
  const before = fake.db.tracks.size;
  await page.click('#heatmap-import-dismiss').catch(() => {});
  await page.setInputFiles('#heatmap-file-input', zipPath);
  await eventually(async () => (await page.locator('#heatmap-import-status').getAttribute('data-phase').catch(() => null)) === 'done', 're-import', 180_000);
  check('importing the same archive again adds no duplicates', fake.db.tracks.size === before, `${fake.db.tracks.size} rows`);

  const cached = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const open = indexedDB.open('wayline-heatmap');
        open.onsuccess = () => {
          const idb = open.result;
          if (!idb.objectStoreNames.contains('tracks')) return resolve(-1);
          const get = idb.transaction('tracks').objectStore('tracks').getAll();
          get.onsuccess = () => resolve(get.result.reduce((n, entry) => n + (entry?.tracks?.length ?? 0), 0));
          get.onerror = () => resolve(-2);
        };
        open.onerror = () => resolve(-3);
      })
  );
  check('the set is cached in IndexedDB', cached === TRACK_COUNT, `${cached} cached tracks`);

  console.log('\nCrew');
  crewBody.tracks = rows.slice(0, 40).map((r) => ({ s: r.sport, p: r.encoded_polyline }));
  await page.click('#heatmap-toggle-share');
  check('sharing writes room_heatmap_shares', await eventually(() => fake.db.shares.has(ROOM), 'share row'));
  if (!(await page.locator('#heatmap-toggle-crew').isChecked().catch(() => false))) await page.click('#heatmap-toggle-crew');
  check('crew tracks reach the map', await eventually(async () => (await mapInfo(page)).crew.tracks === 40, 'crew tracks'), `${(await mapInfo(page)).crew.tracks} tracks`);
  check('fewer than three sharers is called out', await eventually(() => page.locator('#heatmap-crew-few').isVisible(), 'few-sharers note'),
    (await page.locator('#heatmap-crew-few').innerText().catch(() => '')).replace(/\s+/g, ' '));
  const panelText = (await page.locator('#heatmap-panel').innerText()).toLowerCase();
  check('group copy says people may recognise you and never claims anonymity',
    panelText.includes('they may recognise you') && !panelText.includes('anonym'));
  await page.locator('#heatmap-panel').evaluate((el) => el.querySelector('.heatmap-body, .heatmap-panel-body')?.scrollTo(0, 0));
  if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, 'heatmap-desktop-crew.png') });

  console.log('\nDelete all');
  await page.locator('#heatmap-delete-all').scrollIntoViewIfNeeded();
  if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, 'heatmap-desktop-bottom.png') });
  await page.click('#heatmap-delete-all');
  await page.click('#heatmap-delete-confirm');
  check('server rows are gone', await eventually(() => fake.db.tracks.size === 0 && fake.db.settings === null && fake.db.shares.size === 0, 'deleted rows'),
    `${fake.db.tracks.size} tracks, settings ${fake.db.settings ? 'present' : 'gone'}, ${fake.db.shares.size} shares`);
  check('map sources are empty', await eventually(async () => {
    const i = await mapInfo(page);
    return i.personal.tracks === 0 && i.zones.zoneFeatures === 0;
  }, 'empty sources'));
  const cachedAfter = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const open = indexedDB.open('wayline-heatmap');
        open.onsuccess = () => {
          const idb = open.result;
          if (!idb.objectStoreNames.contains('tracks')) return resolve(0);
          const get = idb.transaction('tracks').objectStore('tracks').getAll();
          get.onsuccess = () => resolve(get.result.reduce((n, entry) => n + (entry?.tracks?.length ?? 0), 0));
        };
        open.onerror = () => resolve(-1);
      })
  );
  check('IndexedDB cache is cleared', cachedAfter === 0, `${cachedAfter} cached tracks`);
  check('no uncaught page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  if (fake.db.log.length) console.log(`  (other Supabase requests answered empty: ${[...new Set(fake.db.log)].join(', ')})`);
  await context.close();

  console.log('\nPhone');
  const phoneFake = makeFakeSupabase();
  const phone = await openPage(browser, { width: 390, height: 844 }, phoneFake, crewBody);
  await phone.page.click('#layers-btn');
  await eventually(() => phone.page.locator('#heatmap-open-btn').isVisible(), 'launcher');
  if (SHOT_DIR) await phone.page.screenshot({ path: join(SHOT_DIR, 'heatmap-phone-closed.png') });
  await phone.page.click('#heatmap-open-btn');
  await phone.page.waitForSelector('#heatmap-panel');
  await phone.page.setInputFiles('#heatmap-file-input', zipPath);
  check('import works at phone width', await eventually(async () => (await phone.page.locator('#heatmap-import-status').getAttribute('data-phase').catch(() => null)) === 'done', 'phone import', 180_000),
    `${phoneFake.db.tracks.size} rows`);
  const panelBox = await phone.page.locator('#heatmap-panel').boundingBox();
  check('panel fits the phone viewport', panelBox.x >= 0 && panelBox.x + panelBox.width <= 390.5 && panelBox.y >= 0 && panelBox.y + panelBox.height <= 844.5,
    JSON.stringify(panelBox));
  await phone.page.waitForTimeout(1500);
  if (SHOT_DIR) await phone.page.screenshot({ path: join(SHOT_DIR, 'heatmap-phone-open.png') });
  await phone.page.locator('#heatmap-panel button[aria-label="Close heatmap"]').click();
  await phone.page.waitForTimeout(1200);
  if (SHOT_DIR) await phone.page.screenshot({ path: join(SHOT_DIR, 'heatmap-phone-map.png') });
  check('no uncaught page errors on phone', phone.errors.length === 0, phone.errors.slice(0, 3).join(' | '));
  await phone.context.close();
  console.log('\nLapsed plan: view and delete, no import');
  const lapsedFake = makeFakeSupabase();
  for (const row of rows) lapsedFake.db.tracks.set(`${row.user_id}|${row.source}|${row.external_activity_id}`, row);
  const lapsed = await openPage(browser, { width: 1280, height: 800 }, lapsedFake, crewBody, 'lapsed');
  await lapsed.page.click('#layers-btn');
  check('heatmap is still in Layers', await eventually(() => lapsed.page.locator('#heatmap-open-btn').isVisible(), 'launcher'));
  await lapsed.page.click('#heatmap-open-btn');
  check('stored tracks are still listed', await eventually(async () => (await lapsed.page.locator('#heatmap-count').innerText()).replace(/[,.\s]/g, '').includes(String(TRACK_COUNT)), 'count'),
    (await lapsed.page.locator('#heatmap-count').innerText()).replace(/\s+/g, ' '));
  check('import is replaced by an upgrade prompt', await lapsed.page.locator('#heatmap-upgrade-btn').isVisible());
  await lapsed.page.setInputFiles('#heatmap-file-input', zipPath);
  await lapsed.page.waitForTimeout(2500);
  check('choosing a file uploads nothing', lapsedFake.db.upserts === 0 && (await lapsed.page.locator('#heatmap-import-status').count()) === 0, `${lapsedFake.db.upserts} upserts`);
  check('and opens the upgrade dialog instead', await lapsed.page.locator('.modal-backdrop').isVisible());
  if (SHOT_DIR) await lapsed.page.screenshot({ path: join(SHOT_DIR, 'heatmap-lapsed-upgrade.png') });
  await lapsed.page.keyboard.press('Escape');
  check('Escape closes the dialog and leaves the panel open', await eventually(async () => (await lapsed.page.locator('.modal-backdrop').count()) === 0, 'dialog closed') && (await lapsed.page.locator('#heatmap-panel').isVisible()));
  await lapsed.page.locator('#heatmap-delete-all').scrollIntoViewIfNeeded();
  await lapsed.page.click('#heatmap-delete-all');
  await lapsed.page.click('#heatmap-delete-confirm');
  check('delete-all still works', await eventually(() => lapsedFake.db.tracks.size === 0, 'deleted rows'), `${lapsedFake.db.tracks.size} tracks left`);
  check('no uncaught page errors (lapsed)', lapsed.errors.length === 0, lapsed.errors.slice(0, 3).join(' | '));
  await lapsed.context.close();

  console.log('\nHost without billing');
  const noBilling = await openPage(browser, { width: 1280, height: 800 }, makeFakeSupabase(), crewBody, 'none');
  await noBilling.page.waitForTimeout(3000);
  await noBilling.page.click('#layers-btn');
  check('no heatmap in Layers', (await noBilling.page.locator('#heatmap-open-btn').count()) === 0);
  await noBilling.context.close();
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  await browser.close();
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) console.log(failures.map((f) => `  - ${f}`).join('\n'));
process.exit(failures.length || exitCode ? 1 : 0);
