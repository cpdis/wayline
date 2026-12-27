#!/usr/bin/env node
/**
 * Browser check of the Smart Loop Generator on the Local transport (no Liveblocks, no Worker).
 *
 *   node scripts/e2e-loop-generator.mjs [--screenshots <dir>]
 *
 * Starts `vite` on a free port and drives Chromium with Playwright (resolvable from Node; not a
 * dependency of this repo). Nothing leaves the machine:
 * - `/api/route`, `/api/elevation` and the public Valhalla/Stadia/Mapbox routing endpoints are
 *   answered by a deterministic fake that returns Valhalla-shaped trips for any waypoints
 *   (polyline6 shape, `summary.length` in km, inline `elevation` every 30 m);
 * - the basemap style is replaced by a plain background style, and every other external request
 *   is aborted;
 * - `src/lib/entitlements.ts` is served with its state pinned (Pro, free, or billing absent), and
 *   for the view-only case `src/sync/LocalAdapter.tsx` is served with `role: 'view'`.
 * Real routing is therefore NOT exercised here.
 */
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 5600 + Math.floor(Math.random() * 300);
const BASE = `http://localhost:${PORT}`;
const shotsAt = process.argv.indexOf('--screenshots');
const SHOT_DIR = shotsAt > 0 ? process.argv[shotsAt + 1] : null;
if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });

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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function eventually(fn, label, timeoutMs = 10_000) {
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
    await sleep(100);
  }
}

// --- Fake Valhalla ----------------------------------------------------------------------------------

const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;
function haversine(a, b) {
  const dLat = rad(b[1] - a[1]);
  const dLng = rad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function encodePolyline6(points) {
  let out = '';
  let pLat = 0;
  let pLng = 0;
  const enc = (v) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    while (n >= 0x20) {
      out += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>= 5;
    }
    out += String.fromCharCode(n + 63);
  };
  for (const [lng, lat] of points) {
    const la = Math.round(lat * 1e6);
    const ln = Math.round(lng * 1e6);
    enc(la - pLat);
    enc(ln - pLng);
    pLat = la;
    pLng = ln;
  }
  return out;
}

/** Terrain for the fake: gentle rolling hills, deterministic in lng/lat. */
const heightAt = (lng, lat) => 30 + 18 * Math.sin(lat * 900) + 12 * Math.cos(lng * 700);

/**
 * A leg that bows out sideways (sag 12% of its length): about 4% longer than the straight line,
 * so a loop sized for a 1.3 detour comes back ~20% short and the planner has to rescale once.
 */
function fakeLeg(from, to) {
  const a = [from.lon, from.lat];
  const b = [to.lon, to.lat];
  const n = 24;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const sag = 0.12 * Math.sin(Math.PI * t);
    pts.push([a[0] + dx * t - dy * sag, a[1] + dy * t + dx * sag]);
  }
  let meters = 0;
  for (let i = 1; i < pts.length; i++) meters += haversine(pts[i - 1], pts[i]);
  const samples = Math.max(2, Math.floor(meters / 30) + 1);
  const elevation = [];
  for (let s = 0; s < samples; s++) {
    const t = s / (samples - 1);
    const idx = Math.min(n, Math.floor(t * n));
    elevation.push(Math.round(heightAt(pts[idx][0], pts[idx][1]) * 10) / 10);
  }
  return {
    shape: encodePolyline6(pts),
    summary: { length: meters / 1000, time: meters / 3 },
    elevation,
    elevation_interval: 30,
    maneuvers: [{ instruction: 'Head out', type: 1, begin_shape_index: 0 }],
  };
}

function fakeTrip(body) {
  const locs = body.locations ?? [];
  const legs = [];
  for (let i = 1; i < locs.length; i++) legs.push(fakeLeg(locs[i - 1], locs[i]));
  return { trip: { legs, summary: {} } };
}

const PLAIN_STYLE = {
  version: 8,
  name: 'e2e-plain',
  sources: {},
  layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#e8eee4' } }],
};

const PRO_STATE = {
  loading: false,
  signedIn: true,
  isPro: true,
  planCode: 'founding_999',
  status: 'active',
  renewsAt: null,
  endsAt: null,
  cancelAtPeriodEnd: false,
  savedRouteLimit: null,
  billingAvailable: true,
  activeOffer: { planCode: 'founding_999', priceUsd: 9.99, label: 'Founding Runner', interval: 'year' },
};
const FREE_STATE = { ...PRO_STATE, isPro: false, planCode: 'free', status: 'inactive', savedRouteLimit: 10 };

// --- Page setup --------------------------------------------------------------------------------------

async function openPage(browser, { entitlement, viewOnly = false, viewport = { width: 1280, height: 800 }, room }) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  await context.addInitScript(() => {
    localStorage.setItem(
      'wayline:user_profile_v1',
      JSON.stringify({ userId: 'usr_e2eloop01', name: 'Robin', color: '#0EA5E9' })
    );
    localStorage.setItem(
      'wayline:onboarding_v1',
      JSON.stringify({ profileCompleted: true, routesHintDismissed: true, exportHintDismissed: true })
    );
  });
  const page = await context.newPage();
  const log = { route: [], elevation: [], publicRouting: [], pageErrors: [] };
  page.on('pageerror', (err) => log.pageErrors.push(String(err)));

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (local && url.pathname === '/api/route') {
      const body = JSON.parse(req.postData() ?? '{}');
      log.route.push(body);
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/json', 'X-Wayline-Provider': 'stadia-valhalla' },
        body: JSON.stringify(fakeTrip(body)),
      });
    }
    if (local && url.pathname === '/api/elevation') {
      log.elevation.push(req.postData());
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ height: [] }) });
    }
    if (local && url.pathname.startsWith('/api/')) {
      return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
    }
    if (local && url.pathname === '/src/lib/entitlements.ts' && entitlement) {
      const res = await route.fetch();
      const text = await res.text();
      const pinned = entitlement === 'pro' ? PRO_STATE : FREE_STATE;
      return route.fulfill({
        response: res,
        body: `${text}\nstarted = true;\nstate = ${JSON.stringify(pinned)};\n`,
      });
    }
    if (local && url.pathname === '/src/sync/LocalAdapter.tsx' && viewOnly) {
      const res = await route.fetch();
      const text = await res.text();
      const patched = text.replace('...INERT_ROOM_ACCESS,', "...INERT_ROOM_ACCESS, role: 'view',");
      if (patched === text) log.pageErrors.push('view-only patch did not apply');
      return route.fulfill({ response: res, body: patched });
    }
    if (local) return route.continue();
    if (/openfreemap|stadiamaps\.com\/styles|tile/.test(url.hostname + url.pathname) && url.pathname.includes('styles')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(PLAIN_STYLE) });
    }
    if (/valhalla|stadiamaps|mapbox\.com\/directions/.test(url.href) && req.method() === 'POST') {
      const body = JSON.parse(req.postData() ?? '{}');
      log.publicRouting.push(url.href);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fakeTrip(body)) });
    }
    if (/openfreemap/.test(url.hostname)) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(PLAIN_STYLE) });
    }
    return route.abort();
  });

  await page.goto(`${BASE}/r/${room}`);
  await page.waitForSelector('#course-title-input', { timeout: 30_000 });
  await page.waitForSelector('.maplibregl-canvas', { timeout: 30_000 });
  await sleep(600);
  return { context, page, log };
}

const roomDoc = (page, room) =>
  page.evaluate((id) => JSON.parse(localStorage.getItem(`wayline:room:${id}`) ?? 'null'), room);

async function clickMap(page, x, y) {
  await page.mouse.click(x, y);
  await sleep(250);
}

// --- Scenarios ---------------------------------------------------------------------------------------

async function proDesktop(browser) {
  console.log('\nPro, desktop: generate 10 km, preview, add all');
  const room = `e2eloop${Math.random().toString(36).slice(2, 8)}`;
  const { page, log, context } = await openPage(browser, { entitlement: 'pro', room });

  // A Main route of two waypoints, routed by the fake.
  await clickMap(page, 560, 430);
  await clickMap(page, 760, 470);
  await eventually(async () => (await roomDoc(page, room))?.waypoints?.length === 2, 'main waypoints');
  await sleep(800);
  const mainBefore = JSON.stringify((await roomDoc(page, room)).waypoints);

  await page.locator('#action-more-btn').click();
  check('the loop generator entry is in the More menu', (await page.locator('#loop-generator-btn').count()) === 1);
  await page.locator('#loop-generator-btn').click();
  await page.waitForSelector('#loop-generator-panel');
  check('the start defaults to the route start', (await page.locator('.loop-start-seg .seg-item.active').innerText()).includes('Route start'));
  check('a start marker is shown', (await page.locator('.loop-start-marker').count()) === 1);
  check('distance defaults to 10 km for running', (await page.locator('#loop-distance-input').inputValue()) === '10');
  check('five preference chips', (await page.locator('.loop-pref-groups [id^=loop-pref-]').count()) === 5);

  // Tap-the-map start: must not add a waypoint.
  await page.locator('#loop-pick-start-btn').click();
  check('pick mode shows the tap-the-map banner', (await page.locator('.loop-pick-banner').count()) === 1);
  const markerBox = await page.locator('.loop-start-marker').boundingBox();
  await clickMap(page, 640, 520);
  await eventually(async () => (await page.locator('#loop-generator-panel').count()) === 1, 'panel back');
  check('the picked start is used', (await page.locator('.loop-start-seg .seg-item.active').innerText()).includes('Picked'));
  const markerAfter = await page.locator('.loop-start-marker').boundingBox();
  check('the start marker moved to the tapped point', Math.abs(markerAfter.x + markerAfter.width / 2 - 640) < 3 && Math.abs(markerAfter.y + markerAfter.height / 2 - 520) < 3, JSON.stringify({ markerBox, markerAfter }));
  check('picking the start did not add a waypoint to Main', JSON.stringify((await roomDoc(page, room)).waypoints) === mainBefore);

  if (SHOT_DIR) await page.screenshot({ path: `${SHOT_DIR}/desktop-panel.png` });

  const routeBefore = log.route.length;
  await page.locator('#loop-generate-btn').click();
  const cardsShown = await eventually(async () => (await page.locator('[data-testid=loop-card]').count()) === 3, 'three loop cards', 20_000);
  check('three result cards appear', Boolean(cardsShown));
  const generationCalls = log.route.length - routeBefore;
  check(`generation stayed inside the call bound (${generationCalls} /api/route calls, bound 9)`, generationCalls > 0 && generationCalls <= 9);
  check('the fake forced one rescale per loop (exactly 6 calls)', generationCalls === 6, String(generationCalls));
  check('all three are within tolerance (only a missed target is labelled)', (await page.locator('[data-testid=loop-card-name]').count()) === 3 && (await page.locator('[data-testid=loop-tolerance]').count()) === 0);
  const names = await page.locator('[data-testid=loop-card-name]').allInnerTexts();
  check('names are compass + kind + distance', names.length === 3 && names.every((n) => /^(North|Northeast|East|Southeast|South|Southwest|West|Northwest) Trail Loop \d+\.\d km$/.test(n)), names.join('|'));
  check('names are distinct', new Set(names).size === 3);
  check('no public routing endpoint was called', log.publicRouting.length === 0, log.publicRouting.join());

  await sleep(900); // let the fit-to-results animation finish
  await page.locator('[data-testid=loop-card]').nth(1).hover();
  await sleep(300);
  check('hovering a card highlights it', (await page.locator('.loop-card.highlight').count()) === 1);
  if (SHOT_DIR) await page.screenshot({ path: `${SHOT_DIR}/desktop-results-hover.png` });

  // Basemap switch reloads the style; the preview must survive (no page errors, panel intact).
  await page.locator('#layers-btn').click();
  await page.locator('#basemap-topo-btn').click();
  await sleep(1200);
  await page.locator('#basemap-outdoors-btn').click();
  await sleep(1200);
  check('the preview survives a basemap switch without errors', log.pageErrors.length === 0 && (await page.locator('[data-testid=loop-card]').count()) === 3, log.pageErrors.join(' | '));
  if (SHOT_DIR) await page.screenshot({ path: `${SHOT_DIR}/desktop-after-style-switch.png` });

  const routeBeforeAdd = log.route.length;
  const elevationBeforeAdd = log.elevation.length;
  await page.locator('#loop-add-all-btn').click();
  await eventually(async () => (await roomDoc(page, room))?.variants?.length === 3, 'three variants');
  await sleep(2500);
  const doc = await roomDoc(page, room);
  const variantNames = doc.variants.map((v) => v.name);
  check('three new variants with the suggested names', JSON.stringify(variantNames) === JSON.stringify(names), `${variantNames.join('|')} vs ${names.join('|')}`);
  check('variants carry the Trails prefs explicitly', doc.variants.every((v) => v.preferLaneways === false && v.preferRoads === false && v.preferHills === false));
  check('each variant is a closed loop of 4–5 waypoints', doc.variants.every((v) => v.waypoints.length >= 4 && v.waypoints[0].lng === v.waypoints.at(-1).lng && v.waypoints[0].lat === v.waypoints.at(-1).lat));
  check('Main is unchanged', JSON.stringify(doc.waypoints) === mainBefore);
  check('adding fired no routing requests', log.route.length === routeBeforeAdd && log.elevation.length === elevationBeforeAdd, `${log.route.length - routeBeforeAdd} route, ${log.elevation.length - elevationBeforeAdd} elevation`);
  const chips = await page.locator('.variant-chip').allInnerTexts();
  check('the variant bar shows the new loops', names.every((n) => chips.some((c) => c.includes(n.split(' ')[0]))), chips.join('|'));
  check('cards turn into "Added"', (await page.locator('[data-testid=loop-add-btn]:disabled').count()) === 3);
  if (SHOT_DIR) await page.screenshot({ path: `${SHOT_DIR}/desktop-added.png` });

  // Re-open each variant tab: still no routing (cached legs).
  for (const v of doc.variants) {
    await page.locator('.variant-chip', { hasText: v.name.split(' ')[0] }).first().click();
    await sleep(400);
  }
  check('switching between the new variants routes nothing', log.route.length === routeBeforeAdd);

  await page.locator('[aria-label="Close loop generator"]').click();
  await sleep(300);
  check('closing removes the panel and the start marker', (await page.locator('#loop-generator-panel').count()) === 0 && (await page.locator('.loop-start-marker').count()) === 0);
  check('no page errors', log.pageErrors.length === 0, log.pageErrors.join(' | '));
  await context.close();
}

async function proPhone(browser) {
  console.log('\nPro, phone width: entry in More menu, results sheet');
  const room = `e2eloop${Math.random().toString(36).slice(2, 8)}`;
  const { page, log, context } = await openPage(browser, { entitlement: 'pro', room, viewport: { width: 390, height: 844 } });
  await page.locator('#action-more-btn').click();
  check('phone: the entry is in the More menu', (await page.locator('#loop-generator-btn').count()) === 1);
  // A DOM click: Playwright's own click scrolls the page's Safari runway (scrollY 64 → 204) first.
  await page.evaluate(() => document.getElementById('loop-generator-btn').click());
  await page.waitForSelector('#loop-generator-panel');

  check('phone: no route yet, so the start is the map centre', (await page.locator('.loop-start-seg .seg-item.active').innerText()).includes('Map centre'));
  if (SHOT_DIR) await page.screenshot({ path: `${SHOT_DIR}/phone-panel.png` });
  await page.locator('#loop-pref-flat').click();
  await page.locator('#loop-generate-btn').click();
  await eventually(async () => (await page.locator('[data-testid=loop-card]').count()) === 3, 'three loop cards', 20_000);
  const names = await page.locator('[data-testid=loop-card-name]').allInnerTexts();
  check('phone: Flat keeps 3 of 4 candidates, named Flat Loop', names.length === 3 && names.every((n) => n.includes(' Flat Loop ')), names.join('|'));
  check('phone: Flat stays inside its bound (≤ 12 calls)', log.route.length <= 12, String(log.route.length));
  check('phone: with results, the form folds into a summary line', (await page.locator('[data-testid=loop-summary]').count()) === 1);
  check('phone: the page stays on its Safari runway offset', (await page.evaluate(() => window.scrollY)) === 64);
  await sleep(900); // let the fit-to-results animation finish
  if (SHOT_DIR) await page.screenshot({ path: `${SHOT_DIR}/phone-results.png` });
  await page.evaluate(() => document.querySelector('[data-testid=loop-card] .loop-card-main').click());
  await sleep(600);
  if (SHOT_DIR) await page.screenshot({ path: `${SHOT_DIR}/phone-card-tapped.png` });
  check('phone: no page errors', log.pageErrors.length === 0, log.pageErrors.join(' | '));
  await context.close();
}

async function freeUser(browser) {
  console.log('\nFree user: controls visible, Generate stops at the upgrade prompt');
  const room = `e2eloop${Math.random().toString(36).slice(2, 8)}`;
  const { page, log, context } = await openPage(browser, { entitlement: 'free', room });
  await page.evaluate(() => {
    window.waylineUpgradeEvents = [];
    window.addEventListener('wayline:upgrade', (e) => window.waylineUpgradeEvents.push(e.detail?.feature));
  });
  await page.locator('#action-more-btn').click();
  await page.locator('#loop-generator-btn').click();
  await page.waitForSelector('#loop-generator-panel');
  check('free: distance, preferences and start controls are usable', (await page.locator('.loop-pref-groups [id^=loop-pref-]').count()) === 5 && (await page.locator('#loop-distance-input').isEnabled()));
  check('free: Generate is labelled as an upgrade', (await page.locator('#loop-generate-btn').innerText()).includes('Upgrade to generate'));
  const before = log.route.length;
  await page.locator('#loop-generate-btn').click();
  await sleep(800);
  check('free: the upgrade prompt opens for loop-generator', JSON.stringify(await page.evaluate(() => window.waylineUpgradeEvents)) === '["loop-generator"]');
  check('free: the Wayline Pro dialog is shown', (await page.locator('[aria-label="Wayline Pro"]').count()) === 1);
  check('free: no routing request was made', log.route.length === before);
  if (SHOT_DIR) await page.screenshot({ path: `${SHOT_DIR}/free-upgrade.png` });
  await context.close();
}

async function hiddenCases(browser) {
  console.log('\nHidden: view-only room, and hosts without billing');
  {
    const room = `e2eloop${Math.random().toString(36).slice(2, 8)}`;
    const { page, log, context } = await openPage(browser, { entitlement: 'pro', viewOnly: true, room });
    check('view-only: the room really is view-only (no undo button)', (await page.locator('#action-undo-btn').count()) === 0, log.pageErrors.join());
    check('view-only: no loop generator entry', (await page.locator('#loop-generator-btn').count()) === 0);
    await context.close();
  }
  {
    const room = `e2eloop${Math.random().toString(36).slice(2, 8)}`;
    const { page, context } = await openPage(browser, { entitlement: null, room });
    await sleep(1500);
    await page.locator('#action-more-btn').click();
    check('no billing on this host: no loop generator entry', (await page.locator('#loop-generator-btn').count()) === 0);
    check('…while the other edit tools are there', (await page.locator('#action-undo-btn').count()) === 1);
    await context.close();
  }
}

// --- Main --------------------------------------------------------------------------------------------

const vite = spawn(process.execPath, [path.join(ROOT, 'node_modules/vite/bin/vite.js'), '--port', String(PORT), '--strictPort', '--host', 'localhost'], {
  cwd: ROOT,
  env: { ...process.env, VITE_SYNC_TRANSPORT: '', VITE_LIVEBLOCKS_PUBLIC_KEY: '', VITE_STADIA_API_KEY: '', VITE_MAPBOX_TOKEN: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let viteOut = '';
vite.stdout.on('data', (d) => (viteOut += d));
vite.stderr.on('data', (d) => (viteOut += d));

let browser;
try {
  const up = await eventually(async () => (await fetch(BASE).catch(() => null))?.ok, 'vite', 30_000);
  if (!up) throw new Error(`vite did not start:\n${viteOut}`);
  browser = await chromium.launch();
  await proDesktop(browser);
  await proPhone(browser);
  await freeUser(browser);
  await hiddenCases(browser);
} catch (err) {
  failures.push(String(err?.stack ?? err));
  console.log(`  FAIL  ${String(err?.stack ?? err)}`);
} finally {
  await browser?.close();
  vite.kill('SIGTERM');
}

console.log(`\n${passed} passed, ${failures.length} failed`);
console.log('Note: routing was answered by a local fake; real Valhalla routing was not exercised.');
process.exit(failures.length === 0 ? 0 : 1);
