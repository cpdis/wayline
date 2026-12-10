#!/usr/bin/env node
/**
 * Smoke test of profile photos against a local `wrangler dev`.
 *
 *   node scripts/e2e-avatar.mjs
 *
 * Starts the Worker on a free port with wrangler's local R2 stand-in and a fake Supabase on
 * loopback (JWKS for the sign-in check, canned answers for everything else). Talks to nothing but
 * localhost, and never touches a real bucket.
 *
 * With --browser it also drives the SPA in headless Chromium: a signed-in tab adds a photo in
 * Settings, a guest in the same room sees it, and removing it brings the initials back. That part
 * needs a build that points at the fake Supabase, and Playwright resolvable from Node (it is not
 * a dependency of this repo):
 *
 *   VITE_SYNC_TRANSPORT=cloudflare VITE_SUPABASE_URL=http://127.0.0.1:8899 \
 *     VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_test npx vite build
 *   NODE_PATH=$(npm root -g) node scripts/e2e-avatar.mjs --browser [--screenshots <dir>]
 *
 * No basemap host is contacted: the map style is replaced by a flat background.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8787 + Math.floor(Math.random() * 1000);
/** Fixed, because the --browser build has it baked in as VITE_SUPABASE_URL. */
const FAKE_PORT = 8899;
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const FAKE = `http://127.0.0.1:${FAKE_PORT}`;
const BROWSER = process.argv.includes('--browser');
const SHOT_DIR = process.argv.includes('--screenshots')
  ? process.argv[process.argv.indexOf('--screenshots') + 1]
  : null;

const USER_A = randomUUID();
const USER_B = randomUUID();
const MAX_BYTES = 256 * 1024;

/** A real 16 px JPEG as Chrome encodes it, colour profile segment included. */
const TINY_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAQABADASIAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAABQAD/8QAFhABAQEAAAAAAAAAAAAAAAAAAwBh/8QAFAEBAAAAAAAAAAAAAAAAAAAABP/EABcRAQADAAAAAAAAAAAAAAAAAAUAITH/2gAMAwEAAhEDEQA/ANnaPdtp22Odtmkk5UYijtz/2Q==',
  'base64'
);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);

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

// --- Fake Supabase ------------------------------------------------------------------------------------

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
};

function userJson(userId) {
  return { id: userId, aud: 'authenticated', role: 'authenticated', email: 'runner@example.invalid', app_metadata: {}, user_metadata: {} };
}

/** JWKS for the Worker; for the browser's supabase-js, just enough to stay signed in and quiet. */
async function startFakeSupabase(jwks) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, FAKE);
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...CORS });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    req.resume();
    if (req.method === 'OPTIONS') return send(204);
    if (url.pathname === '/auth/v1/.well-known/jwks.json') return send(200, jwks);
    if (url.pathname === '/auth/v1/user') return send(200, userJson(USER_A));
    if (url.pathname === '/auth/v1/logout') return send(204);
    if (url.pathname.startsWith('/auth/v1/')) return send(400, { error: 'unsupported in this fake' });
    if (url.pathname.startsWith('/rest/v1/rpc/')) return send(200, null);
    if (url.pathname.startsWith('/rest/v1/')) return send(req.method === 'GET' ? 200 : 201, []);
    return send(404, { error: 'not found' });
  });
  await new Promise((resolve) => server.listen(FAKE_PORT, '127.0.0.1', resolve));
  return server;
}

// --- Worker ------------------------------------------------------------------------------------------

async function startWorker(vars) {
  const persistDir = mkdtempSync(path.join(tmpdir(), 'wayline-avatar-e2e-'));
  if (!existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
    writeFileSync(path.join(ROOT, 'dist', 'index.html'), '<!doctype html><title>Wayline</title>');
  }
  const args = ['wrangler', 'dev', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', persistDir];
  for (const [key, value] of Object.entries(vars)) args.push('--var', `${key}:${value}`);
  const child = spawn('npx', args, {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
  });
  let log = '';
  child.stdout.on('data', (chunk) => (log += chunk));
  child.stderr.on('data', (chunk) => (log += chunk));

  const stop = async () => {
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
      if (res.status === 410) return { stop, log: () => log };
    } catch {
      // not up yet
    }
    await sleep(500);
  }
  await stop();
  throw new Error(`wrangler dev did not start:\n${log.slice(-2000)}`);
}

// --- Requests ----------------------------------------------------------------------------------------

async function call(method, pathname, { token, body, origin = ORIGIN, headers = {} } = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      ...(origin ? { Origin: origin } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body,
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  let json = null;
  try {
    json = JSON.parse(bytes.toString('utf8'));
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, bytes, json };
}

const REF_RE = /^[0-9a-f]{32}\/[0-9a-f]{16}$/;

async function apiRun(tokenA, tokenB) {
  console.log('\nAPI (wrangler dev, local R2)');
  let res = await call('GET', '/api/avatar');
  check('own photo without sign-in → 401 sign_in_required', res.status === 401 && res.json?.code === 'sign_in_required', `${res.status}`);
  res = await call('PUT', '/api/avatar', { body: TINY_JPEG });
  check('upload without sign-in → 401', res.status === 401, `${res.status}`);
  res = await call('GET', '/api/avatar', { token: 'not-a-jwt' });
  check('a made-up token is not a sign-in', res.status === 401, `${res.status}`);

  res = await call('GET', '/api/avatar', { token: tokenA });
  check('signed in, no photo yet → { avatar: null }', res.status === 200 && res.json?.avatar === null, `${res.status} ${JSON.stringify(res.json)}`);

  res = await call('PUT', '/api/avatar', { token: tokenA, body: PNG_SIGNATURE, headers: { 'Content-Type': 'image/jpeg' } });
  check('a PNG labelled as JPEG → 415', res.status === 415 && res.json?.code === 'unsupported_image', `${res.status}`);
  const big = Buffer.alloc(MAX_BYTES + 1);
  TINY_JPEG.copy(big);
  res = await call('PUT', '/api/avatar', { token: tokenA, body: big });
  check('one byte over the cap → 413', res.status === 413 && res.json?.code === 'too_large', `${res.status}`);

  res = await call('PUT', '/api/avatar', { token: tokenA, body: TINY_JPEG, headers: { 'Content-Type': 'image/jpeg' } });
  const ref = res.json?.avatar;
  check('upload a JPEG → a ref', res.status === 200 && REF_RE.test(ref ?? ''), `${res.status} ${JSON.stringify(res.json)}`);
  check('the ref does not contain the account id', !String(ref).includes(USER_A.replaceAll('-', '').slice(0, 12)));

  res = await call('GET', '/api/avatar', { token: tokenA });
  check('own photo now reports the same ref', res.json?.avatar === ref, JSON.stringify(res.json));

  res = await call('GET', `/api/avatar/${ref}`);
  check('anyone can fetch the image, byte for byte', res.status === 200 && res.bytes.equals(TINY_JPEG), `${res.status} ${res.bytes.length} bytes`);
  check('served as image/jpeg, cacheable for good', res.headers.get('content-type') === 'image/jpeg' && res.headers.get('cache-control') === 'public, max-age=31536000, immutable', `${res.headers.get('content-type')} / ${res.headers.get('cache-control')}`);
  check('with nosniff and a locked-down CSP', res.headers.get('x-content-type-options') === 'nosniff' && (res.headers.get('content-security-policy') ?? '').includes("default-src 'none'"));
  const etag = res.headers.get('etag');
  res = await call('GET', `/api/avatar/${ref}`, { headers: { 'If-None-Match': etag ?? '' } });
  check('If-None-Match → 304 with no body', res.status === 304 && res.bytes.length === 0, `${res.status} ${res.bytes.length} bytes`);

  res = await call('PUT', '/api/avatar', { token: tokenB, body: TINY_JPEG });
  const refB = res.json?.avatar;
  check('a second account gets its own owner id', res.status === 200 && refB !== ref && refB?.split('/')[1] === ref?.split('/')[1], JSON.stringify(res.json));

  const changed = Buffer.concat([TINY_JPEG, Buffer.from([0])]);
  res = await call('PUT', '/api/avatar', { token: tokenA, body: changed });
  const ref2 = res.json?.avatar;
  check('replacing the photo gives a new version for the same owner', res.status === 200 && ref2 !== ref && ref2?.split('/')[0] === ref?.split('/')[0], JSON.stringify(res.json));
  res = await call('GET', `/api/avatar/${ref}`);
  check('the old ref is gone', res.status === 404, `${res.status}`);
  res = await call('GET', `/api/avatar/${ref2}`);
  check('the new ref serves the new bytes', res.status === 200 && res.bytes.equals(changed), `${res.status}`);

  res = await call('DELETE', '/api/avatar', { token: tokenA });
  check('remove → { avatar: null }', res.status === 200 && res.json?.avatar === null, `${res.status}`);
  res = await call('GET', `/api/avatar/${ref2}`);
  check('removed photo → 404', res.status === 404, `${res.status}`);
  res = await call('GET', `/api/avatar/${refB}`);
  check("the other account's photo is untouched", res.status === 200, `${res.status}`);
  res = await call('PUT', '/api/avatar', { token: tokenA, body: TINY_JPEG, origin: 'https://evil.example' });
  check('another site cannot upload with a stolen token → 403', res.status === 403, `${res.status}`);
  await call('DELETE', '/api/avatar', { token: tokenB });
}

// --- Browser -----------------------------------------------------------------------------------------

const STYLE = {
  version: 8,
  glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
  sources: {},
  layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#e4ebe4' } }],
};

async function openPage(browser, { session, profile }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  await context.addInitScript(
    (seed) => {
      if (seed.session) localStorage.setItem('sb-127-auth-token', JSON.stringify(seed.session));
      if (!localStorage.getItem('wayline:user_profile_v1')) {
        localStorage.setItem('wayline:user_profile_v1', JSON.stringify(seed.profile));
      }
      localStorage.setItem(
        'wayline:onboarding_v1',
        JSON.stringify({ profileCompleted: true, routesHintDismissed: true, exportHintDismissed: true })
      );
    },
    { session, profile }
  );
  // No basemap, font or analytics host is contacted.
  await context.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (route) => {
    const url = route.request().url();
    if (/\/styles\//.test(url) && !/\.(png|pbf|jpg|webp)/.test(url)) {
      return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(STYLE) });
    }
    return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*' }, body: '' });
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  return { context, page, errors };
}

/** A 1200 x 800 picture (wider than tall) with an off-centre mark, drawn in the browser. */
async function samplePhoto(browser) {
  const page = await browser.newPage();
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1200;
    canvas.height = 800;
    const ctx = canvas.getContext('2d');
    const sky = ctx.createLinearGradient(0, 0, 0, 800);
    sky.addColorStop(0, '#7dd3fc');
    sky.addColorStop(1, '#fde68a');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, 1200, 800);
    ctx.fillStyle = '#166534';
    ctx.beginPath();
    ctx.moveTo(150, 800);
    ctx.lineTo(600, 260);
    ctx.lineTo(1050, 800);
    ctx.fill();
    ctx.fillStyle = '#f8fafc';
    ctx.beginPath();
    ctx.moveTo(520, 356);
    ctx.lineTo(600, 260);
    ctx.lineTo(680, 356);
    ctx.fill();
    // Far left: must be cropped away by the centre square.
    ctx.fillStyle = '#dc2626';
    ctx.fillRect(0, 0, 120, 800);
    return canvas.toDataURL('image/png');
  });
  await page.close();
  return Buffer.from(dataUrl.split(',')[1], 'base64');
}

/** State of the photo inside an avatar circle: 'photo' once it has loaded, else 'initials'. */
const face = (locator) =>
  locator.evaluate((el) => {
    const img = el.querySelector('img.avatar-img');
    return img && img.complete && img.naturalWidth > 0 ? `photo:${img.naturalWidth}x${img.naturalHeight}` : 'initials';
  });

async function waitForFace(locator, wanted, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let last = '';
  while (Date.now() < deadline) {
    last = await face(locator).catch(() => 'missing');
    if (last.startsWith(wanted)) return last;
    await sleep(150);
  }
  return last;
}

async function openSettings(page) {
  await page.locator('#open-menu-btn').click();
  await page.locator('#menu-settings-btn').click();
  await page.locator('#profile-name-input').waitFor();
}

async function shot(page, name) {
  if (!SHOT_DIR) return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`) });
}

async function browserRun(tokenA) {
  console.log('\nBrowser (signed-in tab and a guest in one room)');
  const assets = existsSync(path.join(ROOT, 'dist', 'assets')) ? readdirSync(path.join(ROOT, 'dist', 'assets')) : [];
  const builtForFake = assets.some((file) => file.endsWith('.js') && readFileSync(path.join(ROOT, 'dist', 'assets', file), 'utf8').includes(FAKE));
  if (!builtForFake) {
    check('dist is built against the fake Supabase (see the header of this script)', false);
    return;
  }
  const require = createRequire(import.meta.url);
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  try {
    const photo = await samplePhoto(browser);
    const room = `avatar-e2e-${Math.random().toString(36).slice(2, 8)}`;
    const session = {
      access_token: tokenA,
      refresh_token: 'e2e-refresh',
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: userJson(USER_A),
    };
    const owner = await openPage(browser, { session, profile: { userId: 'usr_owner01', name: 'Colin', color: '#E8772E' } });
    const guest = await openPage(browser, { session: null, profile: { userId: 'usr_guest01', name: 'Sam Guest', color: '#2563EB' } });
    await owner.page.goto(`${BASE}/r/${room}`);
    await owner.page.waitForSelector('#course-title-input');
    await guest.page.goto(`${BASE}/r/${room}`);
    await guest.page.waitForSelector('#course-title-input');

    const ownerSelf = owner.page.locator('.avatar-chip.self');
    const guestSeesOwner = guest.page.locator('button.avatar-chip');
    await guestSeesOwner.waitFor({ timeout: 15000 });
    check('before: both tabs show initials', (await face(ownerSelf)) === 'initials' && (await face(guestSeesOwner)) === 'initials');

    await openSettings(owner.page);
    const addButton = owner.page.locator('#profile-photo-btn');
    await addButton.waitFor({ timeout: 8000 });
    check('signed in: Settings offers "Add photo"', (await addButton.innerText()).trim() === 'Add photo', await addButton.innerText());
    await shot(owner.page, 'settings-before');

    const upload = owner.page.waitForResponse((res) => res.url().endsWith('/api/avatar') && res.request().method() === 'PUT');
    await owner.page.locator('#profile-photo-input').setInputFiles({ name: 'summit.png', mimeType: 'image/png', buffer: photo });
    const put = await upload;
    const sent = put.request().postDataBuffer();
    check('the browser uploads a small JPEG, not the 1200 px original', put.status() === 200 && sent[0] === 0xff && sent[1] === 0xd8 && sent.length < 60_000, `${put.status()} ${sent.length} bytes`);
    await owner.page.locator('#profile-photo-remove-btn').waitFor({ timeout: 8000 });
    const preview = await waitForFace(owner.page.locator('.profile-avatar-preview'), 'photo');
    check('Settings preview shows the 256 px square', preview === 'photo:256x256', preview);
    check('button now reads "Change photo"', (await addButton.innerText()).trim() === 'Change photo');
    // The red bar on the far left of the source must have been cropped away.
    const corner = await owner.page.locator('.profile-avatar-preview img').evaluate((img) => {
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return Array.from(ctx.getImageData(2, 128, 1, 1).data.slice(0, 3));
    });
    check('centre crop: the left edge of the source is not in the photo', !(corner[0] > 180 && corner[1] < 90 && corner[2] < 90), corner.join(','));
    await shot(owner.page, 'settings-with-photo');
    await owner.page.keyboard.press('Escape');

    check('own avatar in the top bar shows the photo', (await waitForFace(ownerSelf, 'photo')) === 'photo:256x256');
    check('the guest sees it on the collaborator avatar, without signing in', (await waitForFace(guestSeesOwner, 'photo')) === 'photo:256x256');
    await owner.page.locator('#open-menu-btn').click();
    check('the menu shows it too', (await waitForFace(owner.page.locator('.app-menu-avatar'), 'photo')) === 'photo:256x256');
    await shot(owner.page, 'menu-with-photo');
    await owner.page.keyboard.press('Escape');
    await shot(guest.page, 'guest-sees-photo');

    const stored = await owner.page.evaluate(() => JSON.parse(localStorage.getItem('wayline:user_profile_v1')).avatar);
    check('the ref is kept with the local profile for the next load', REF_RE.test(stored ?? ''), String(stored));

    await openSettings(guest.page);
    const hint = guest.page.locator('.profile-photo-hint');
    check('signed out: Settings says to sign in, and offers no upload', (await hint.count()) === 1 && (await guest.page.locator('#profile-photo-btn').count()) === 0);
    await shot(guest.page, 'settings-signed-out');
    await guest.page.keyboard.press('Escape');

    await owner.page.reload();
    await owner.page.waitForSelector('#course-title-input');
    check('after a reload the photo is still on the avatar', (await waitForFace(owner.page.locator('.avatar-chip.self'), 'photo')) === 'photo:256x256');
    check('and the guest still sees it once the owner is back', (await waitForFace(guest.page.locator('button.avatar-chip'), 'photo', 15000)) === 'photo:256x256');

    await openSettings(owner.page);
    await owner.page.locator('#profile-photo-remove-btn').click();
    await owner.page.locator('#profile-photo-remove-btn').waitFor({ state: 'detached', timeout: 8000 });
    await owner.page.keyboard.press('Escape');
    check('remove: own avatar is initials again', (await waitForFace(owner.page.locator('.avatar-chip.self'), 'initials')) === 'initials');
    check('remove: the guest sees initials again', (await waitForFace(guest.page.locator('button.avatar-chip'), 'initials')) === 'initials');
    const after = await owner.page.evaluate(() => 'avatar' in JSON.parse(localStorage.getItem('wayline:user_profile_v1')));
    check('remove: the local profile no longer has a ref', after === false);
    check('no page errors', owner.errors.length === 0 && guest.errors.length === 0, [...owner.errors, ...guest.errors].join(' | '));
  } finally {
    await browser.close();
  }
}

// --- Main --------------------------------------------------------------------------------------------

const keys = await generateKeyPair('ES256', { extractable: true });
const jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'e2e', alg: 'ES256', use: 'sig' }] };
const sign = (userId) =>
  new SignJWT({ email: 'runner@example.invalid', role: 'authenticated' })
    .setProtectedHeader({ alg: 'ES256', kid: 'e2e' })
    .setIssuer(`${FAKE}/auth/v1`)
    .setAudience('authenticated')
    .setSubject(userId)
    .setExpirationTime('1h')
    .sign(keys.privateKey);

const fake = await startFakeSupabase(jwks);
let worker = null;
try {
  worker = await startWorker({ SUPABASE_URL: FAKE, SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test' });
  await apiRun(await sign(USER_A), await sign(USER_B));
  if (BROWSER) await browserRun(await sign(USER_A));
} finally {
  await worker?.stop();
  fake.close();
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  for (const name of failures) console.log(`  - ${name}`);
  process.exit(1);
}
