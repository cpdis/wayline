#!/usr/bin/env node
/**
 * Smoke test of the heatmap endpoints against a local `wrangler dev`.
 *
 *   node --experimental-strip-types scripts/e2e-heatmap.mjs
 *
 * Runs the Worker twice on free ports: once with GARMIN_ACTIVITY_SYNC_ENABLED unset (the Garmin
 * sync endpoints must answer 404) and once with it on, against a fake Supabase (JWKS, PostgREST)
 * and a fake Garmin, both on loopback. Talks to nothing but localhost: SUPABASE_URL points at the
 * fake, and GARMIN_TEST_BASE (honoured only for a loopback URL) redirects the Worker's Garmin
 * calls to it.
 *
 * The fake Garmin follows the shapes worker/heatmap/garminSync.ts assumes. It cannot show that
 * those assumptions match the real Activity API; it shows what the Worker does when they hold:
 * whose token it pulls with, what it stores, and what it refuses to believe from a pushed body.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { sealAccountTokens } from '../api/_garminCrypto.ts';
import { decodeParts, encodePolyline5 } from '../shared/heatmap/polyline.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8787 + Math.floor(Math.random() * 1000);
const FAKE_PORT = PORT + 1000;
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = `http://localhost:${PORT}`;
const FAKE = `http://127.0.0.1:${FAKE_PORT}`;
const TOKEN_SECRET = 'e2e-garmin-token-secret';
const ROOM = 'crew-e2e-room';

/** Pro, shares in ROOM, Garmin connected. */
const ALICE = { id: randomUUID(), garminUserId: 'garmin-alice-001', accessToken: 'alice-access-token' };
/** Pro, Garmin connected, does not share and has not opted in to sync. */
const BOB = { id: randomUUID(), garminUserId: 'garmin-bob-002', accessToken: 'bob-access-token' };
/** Free plan. */
const CAROL = { id: randomUUID() };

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

async function eventually(fn, timeoutMs = 8000) {
  const start = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - start > timeoutMs) return false;
    await sleep(100);
  }
}

function metres(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLng = (b[0] - a[0]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_008.8 * Math.asin(Math.sqrt(h));
}

// --- Fake Supabase + Garmin --------------------------------------------------------------------------

const HOME = [115.842, -31.956];
/** A run that leaves home heading east: one sample every ~11 m for about 4.4 km. */
const samples = Array.from({ length: 400 }, (_, i) => ({
  startTimeInSeconds: 1_790_000_000 + i * 4,
  latitudeInDegree: HOME[1] + Math.sin(i / 40) * 0.0004,
  longitudeInDegree: HOME[0] + i * 0.000118,
  heartRate: 150,
  elevationInMeters: 12,
}));

const state = {
  subscriptions: new Map(),
  shares: new Set(),
  connections: new Map(),
  settings: new Map(),
  tracks: [],
  aggregateCalls: 0,
  shareChecks: 0,
  settingsFail: false,
  garmin: {
    calls: [],
    /** Access tokens Garmin no longer accepts. */
    revoked: new Set(),
    permissions: ['ACTIVITY_EXPORT', 'COURSE_IMPORT'],
    detailsDelayMs: 0,
  },
  evilCalls: 0,
};

const proRow = () => ({
  tier: 'pro',
  plan_code: 'founding_999',
  status: 'active',
  renews_at: new Date(Date.now() + 200 * 86_400_000).toISOString(),
  ends_at: null,
  cancel_at_period_end: false,
  revoked_at: null,
});

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : undefined);
      } catch {
        resolve(undefined);
      }
    });
  });
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

const eq = (url, key) => (url.searchParams.get(key) ?? '').replace(/^eq\./, '');

async function startFakes(jwks) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, FAKE);
    const body = await readBody(req);

    if (url.pathname === '/evil') {
      state.evilCalls += 1;
      return send(res, 200, []);
    }

    // Supabase Auth + PostgREST
    if (url.pathname === '/auth/v1/.well-known/jwks.json') return send(res, 200, jwks);
    if (url.pathname.startsWith('/rest/v1/')) {
      if (req.headers.apikey !== 'e2e-service-role') return send(res, 401, { message: 'bad key' });
      const table = url.pathname.slice('/rest/v1/'.length);

      if (table === 'subscriptions') {
        const row = state.subscriptions.get(eq(url, 'user_id'));
        return send(res, 200, row ? [row] : []);
      }
      if (table === 'room_heatmap_shares') {
        state.shareChecks += 1;
        return send(res, 200, state.shares.has(`${eq(url, 'room_id')}|${eq(url, 'user_id')}`) ? [{ room_id: eq(url, 'room_id') }] : []);
      }
      if (table === 'rpc/room_heatmap_tracks') {
        state.aggregateCalls += 1;
        // What the SQL function returns, plus fields it never would: the Worker must drop them.
        return send(res, 200, {
          sharers: 2,
          contributors: 2,
          truncated: false,
          tracks: [
            { s: 'run', p: encodePolyline5([[115.85, -31.95], [115.86, -31.95]]), user_id: ALICE.id, started_at: '2026-01-01' },
            { s: 'bike', p: encodePolyline5([[115.85, -31.96], [115.87, -31.96]]) },
          ],
          user_ids: [ALICE.id, BOB.id],
        });
      }
      if (table === 'garmin_connections') {
        const byUser = eq(url, 'user_id');
        const byGarmin = eq(url, 'garmin_user_id');
        const rows = [...state.connections.values()].filter(
          (row) => (!byUser || row.user_id === byUser) && (!byGarmin || row.garmin_user_id === byGarmin)
        );
        if (req.method === 'GET') return send(res, 200, rows);
        if (req.method === 'PATCH') {
          for (const row of rows) Object.assign(row, body);
          return send(res, 200, rows);
        }
        if (req.method === 'DELETE') {
          for (const row of rows) state.connections.delete(row.user_id);
          return send(res, 200, rows);
        }
      }
      if (table === 'heatmap_settings') {
        if (state.settingsFail) return send(res, 500, { message: 'boom' });
        const row = state.settings.get(eq(url, 'user_id'));
        return send(res, 200, row ? [row] : []);
      }
      if (table === 'heatmap_tracks' && req.method === 'POST') {
        for (const row of body) {
          const at = state.tracks.findIndex((t) => t.user_id === row.user_id && t.external_activity_id === row.external_activity_id);
          if (at >= 0) state.tracks[at] = row;
          else state.tracks.push(row);
        }
        return send(res, 201);
      }
      return send(res, 404, { message: `unexpected ${req.method} ${table}` });
    }

    // Garmin
    if (url.pathname.startsWith('/wellness-api/') || url.pathname.startsWith('/partner-gateway/')) {
      const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      state.garmin.calls.push({ path: url.pathname, query: url.search, token });
      if (state.garmin.revoked.has(token)) return send(res, 401, { errorMessage: 'Unauthorized' });
      const owner = [ALICE, BOB].find((u) => u.accessToken === token);
      if (!owner) return send(res, 401, { errorMessage: 'Unauthorized' });
      if (url.pathname === '/partner-gateway/rest/user/id') return send(res, 200, { userId: owner.garminUserId });
      if (url.pathname === '/partner-gateway/rest/user/permissions') return send(res, 200, { permissions: state.garmin.permissions });
      if (url.pathname === '/wellness-api/rest/activityDetails') {
        if (state.garmin.detailsDelayMs) await sleep(state.garmin.detailsDelayMs);
        return send(res, 200, [
          {
            summaryId: '91000001-detail',
            activityId: 91000001,
            summary: { activityType: 'RUNNING', startTimeInSeconds: 1_790_000_000, averageHeartRateInBeatsPerMinute: 150 },
            samples,
          },
          // Indoor: no positions, so nothing to store.
          { activityId: 91000002, summary: { activityType: 'INDOOR_CYCLING', startTimeInSeconds: 1_790_050_000 }, samples: [{ heartRate: 120 }] },
        ]);
      }
    }
    send(res, 404, { error: 'not found' });
  });
  await new Promise((resolve) => server.listen(FAKE_PORT, '127.0.0.1', resolve));
  return server;
}

// --- Worker ------------------------------------------------------------------------------------------

async function startWorker(vars) {
  const persistDir = mkdtempSync(path.join(tmpdir(), 'wayline-heatmap-e2e-'));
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

  // Only this script's own process group is signalled.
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

async function call(method, pathname, { token, body, origin = ORIGIN } = {}) {
  const started = Date.now();
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      ...(origin ? { Origin: origin } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    // not JSON
  }
  return { status: res.status, json, ms: Date.now() - started };
}

/** Garmin's servers send no Origin header. */
const notify = (body) => call('POST', '/api/garmin/activity', { origin: null, body });

const SUPABASE_VARS = {
  SUPABASE_URL: FAKE,
  SUPABASE_PUBLISHABLE_KEY: 'e2e-publishable',
  SUPABASE_SERVICE_ROLE_KEY: 'e2e-service-role',
};

// --- Runs --------------------------------------------------------------------------------------------

async function flagOffRun(tokens) {
  console.log('\nGARMIN_ACTIVITY_SYNC_ENABLED unset');
  const worker = await startWorker(SUPABASE_VARS);
  try {
    let res = await call('GET', '/api/heatmap/garmin-sync', { token: tokens.alice });
    check('GET /api/heatmap/garmin-sync → 404', res.status === 404, `${res.status}`);
    res = await call('POST', '/api/heatmap/garmin-sync', { token: tokens.alice, body: { enabled: true } });
    check('POST /api/heatmap/garmin-sync → 404', res.status === 404, `${res.status}`);
    res = await call('GET', '/api/garmin/activity', { origin: null });
    check('GET /api/garmin/activity → 404', res.status === 404, `${res.status}`);
    const before = state.garmin.calls.length;
    res = await notify({ activityDetails: [{ userId: ALICE.garminUserId }] });
    check('POST /api/garmin/activity → 404', res.status === 404, `${res.status}`);
    await sleep(800);
    check('and nothing is pulled or stored', state.garmin.calls.length === before && state.tracks.length === 0);
    res = await call('GET', `/api/rooms-heatmap/${ROOM}`);
    check('crew endpoint exists without the flag (signed out → 401)', res.status === 401, `${res.status}`);
    res = await call('GET', '/api/garmin/webhook', { origin: null });
    check('the existing /api/garmin/webhook still answers', res.status === 200, `${res.status}`);
  } finally {
    await worker.stop();
  }
}

async function flagOnRun(tokens) {
  console.log('\nGARMIN_ACTIVITY_SYNC_ENABLED=1 (fake Supabase and fake Garmin on loopback)');
  const worker = await startWorker({
    ...SUPABASE_VARS,
    GARMIN_ACTIVITY_SYNC_ENABLED: '1',
    GARMIN_CLIENT_ID: 'e2e-client',
    GARMIN_CLIENT_SECRET: 'e2e-client-secret',
    GARMIN_TOKEN_SECRET: TOKEN_SECRET,
    GARMIN_TEST_BASE: FAKE,
  });
  try {
    console.log(' Crew heatmap');
    let res = await call('GET', `/api/rooms-heatmap/${ROOM}`);
    check('signed out → 401', res.status === 401, `${res.status}`);
    res = await call('GET', `/api/rooms-heatmap/${ROOM}`, { token: tokens.carol });
    check('free plan → 402', res.status === 402, `${res.status} ${JSON.stringify(res.json)}`);
    res = await call('GET', `/api/rooms-heatmap/${ROOM}`, { token: tokens.bob });
    check('Pro but not sharing in this room → 403', res.status === 403, `${res.status} ${JSON.stringify(res.json)}`);
    check('a refused request never runs the aggregation', state.aggregateCalls === 0, `${state.aggregateCalls}`);
    res = await call('GET', '/api/rooms-heatmap/bad%20room!', { token: tokens.alice });
    check('invalid room id → 400', res.status === 400, `${res.status}`);
    res = await call('GET', `/api/rooms-heatmap/${ROOM}`, { token: tokens.alice });
    check('Pro sharer → 200 with merged tracks', res.status === 200 && res.json?.tracks?.length === 2, `${res.status} ${JSON.stringify(res.json)?.slice(0, 200)}`);
    const text = JSON.stringify(res.json);
    check(
      'response carries sport and geometry only: no user ids, no dates',
      Object.keys(res.json ?? {}).sort().join(',') === 'contributors,sharers,tracks,truncated' &&
        res.json.tracks.every((t) => Object.keys(t).sort().join(',') === 'p,s') &&
        !text.includes(ALICE.id) &&
        !text.includes(BOB.id) &&
        !text.includes('2026-01-01'),
      text.slice(0, 300)
    );
    check('contributor count is reported (for the fewer-than-three note)', res.json?.contributors === 2 && res.json?.sharers === 2);
    const checksBefore = state.shareChecks;
    res = await call('GET', `/api/rooms-heatmap/${ROOM}`, { token: tokens.alice });
    check('a second request is served from the per-room cache', res.status === 200 && state.aggregateCalls === 1, `${state.aggregateCalls} aggregations`);
    check('but membership is checked again', state.shareChecks === checksBefore + 1);
    state.shares.delete(`${ROOM}|${ALICE.id}`);
    res = await call('GET', `/api/rooms-heatmap/${ROOM}`, { token: tokens.alice });
    check('after un-sharing → 403 at once, cache or not', res.status === 403, `${res.status}`);
    state.shares.add(`${ROOM}|${ALICE.id}`);
    res = await call('POST', `/api/rooms-heatmap/${ROOM}`, { token: tokens.alice, body: {} });
    check('POST → 405', res.status === 405, `${res.status}`);

    console.log(' Garmin sync switch');
    res = await call('GET', '/api/heatmap/garmin-sync');
    check('signed out → 401', res.status === 401, `${res.status}`);
    res = await call('GET', '/api/heatmap/garmin-sync', { token: tokens.carol });
    check('no Garmin connection → connected false', res.status === 200 && res.json?.connected === false && res.json?.enabled === false, JSON.stringify(res.json));
    res = await call('GET', '/api/heatmap/garmin-sync', { token: tokens.alice });
    check('connected, off by default', res.status === 200 && res.json?.connected === true && res.json?.enabled === false, JSON.stringify(res.json));
    res = await call('POST', '/api/heatmap/garmin-sync', { token: tokens.carol, body: { enabled: true } });
    check('free plan cannot turn it on → 402', res.status === 402, `${res.status}`);

    console.log(' Notifications before opting in');
    res = await call('GET', '/api/garmin/activity', { origin: null });
    check('GET probe → 200', res.status === 200, `${res.status}`);
    let garminBefore = state.garmin.calls.length;
    res = await notify({ activityDetails: [{ userId: ALICE.garminUserId, samples, activityId: 5 }] });
    check('push for a user who has not opted in → 200', res.status === 200, `${res.status}`);
    await sleep(1200);
    check('and is ignored: no Garmin call, nothing stored', state.garmin.calls.length === garminBefore && state.tracks.length === 0, `${state.garmin.calls.length - garminBefore} calls, ${state.tracks.length} tracks`);

    console.log(' Opting in');
    state.garmin.permissions = ['COURSE_IMPORT'];
    res = await call('POST', '/api/heatmap/garmin-sync', { token: tokens.alice, body: { enabled: true } });
    check('refused while Garmin reports no activity permission → 409', res.status === 409 && res.json?.code === 'garmin_permission_missing', `${res.status} ${JSON.stringify(res.json)}`);
    state.garmin.permissions = ['ACTIVITY_EXPORT', 'COURSE_IMPORT'];
    res = await call('POST', '/api/heatmap/garmin-sync', { token: tokens.alice, body: { enabled: true } });
    check('turned on once Garmin confirms it', res.status === 200 && res.json?.enabled === true && state.connections.get(ALICE.id).activity_sync_enabled === true, `${res.status} ${JSON.stringify(res.json)}`);

    console.log(' Notifications after opting in');
    res = await notify('this is not json');
    check('unreadable body → 200', res.status === 200, `${res.status}`);
    res = await notify({ activityDetails: [{ userId: 'someone-unknown' }, { userId: BOB.garminUserId }] });
    await sleep(1200);
    check('unknown user and a user who has not opted in: nothing pulled', state.garmin.calls.filter((c) => c.path.includes('activityDetails')).length === 0 && state.tracks.length === 0);

    // The body claims to be Bob's data sent under Alice's Garmin id, carries its own samples, and
    // points the callback at another host. Only the Garmin user id is believed.
    state.settings.set(ALICE.id, { privacy_zones: [{ lat: HOME[1], lng: HOME[0], radiusM: 500 }], trim_ends_m: 0 });
    state.garmin.detailsDelayMs = 1500;
    garminBefore = state.garmin.calls.length;
    res = await notify({
      activityDetails: [
        {
          userId: ALICE.garminUserId,
          userAccessToken: BOB.accessToken,
          activityId: 666,
          summary: { activityType: 'CYCLING' },
          samples: [
            { latitudeInDegree: 48.85, longitudeInDegree: 2.35 },
            { latitudeInDegree: 48.86, longitudeInDegree: 2.36 },
          ],
          callbackURL: `${FAKE}/evil?uploadStartTimeInSeconds=1&uploadEndTimeInSeconds=2`,
        },
      ],
    });
    check('push answered 200 before the pull finished', res.status === 200 && res.ms < 1200, `${res.status} in ${res.ms} ms, pull takes 1500 ms`);
    check('a track is stored after the response', await eventually(() => state.tracks.length === 1), `${state.tracks.length} tracks`);
    state.garmin.detailsDelayMs = 0;
    const pulls = state.garmin.calls.slice(garminBefore).filter((c) => c.path === '/wellness-api/rest/activityDetails');
    check('the Worker pulled from Garmin with the account owner’s stored token', pulls.length === 1 && pulls[0].token === ALICE.accessToken, JSON.stringify(pulls));
    check('the callback URL in the body was never fetched', state.evilCalls === 0, `${state.evilCalls} calls`);
    const pulledWindow = new URLSearchParams(pulls[0]?.query ?? '');
    const span = Number(pulledWindow.get('uploadEndTimeInSeconds')) - Number(pulledWindow.get('uploadStartTimeInSeconds'));
    check('and its window was not used (default last 24 h instead)', span === 86_400 && Number(pulledWindow.get('uploadStartTimeInSeconds')) > 1_000_000, pulls[0]?.query);
    const row = state.tracks[0];
    check('stored for the matched Wayline account, keyed by Garmin’s activity id', row?.user_id === ALICE.id && row?.external_activity_id === 'garmin-91000001' && row?.source === 'garmin_webhook', JSON.stringify({ ...row, encoded_polyline: undefined }));
    check('pushed samples and ids were ignored (stored track is the pulled one)', row?.sport === 'run' && !state.tracks.some((t) => t.external_activity_id === 'garmin-666'));
    check(
      'only geometry, sport and the date are stored',
      Object.keys(row ?? {}).sort().join(',') === 'bbox,distance_meters,encoded_polyline,external_activity_id,source,sport,started_at,user_id' &&
        /T00:00:00/.test(row?.started_at ?? ''),
      Object.keys(row ?? {}).join(',')
    );
    const stored = decodeParts(row?.encoded_polyline ?? '').flat();
    const nearest = Math.min(...stored.map((p) => metres(p, HOME)));
    check('the privacy zone was applied before the insert', stored.length > 1 && nearest >= 500, `${stored.length} points, nearest ${nearest.toFixed(0)} m from home (zone 500 m)`);

    // A callback on Garmin's own host supplies the window; the URL itself is still not fetched.
    garminBefore = state.garmin.calls.length;
    const end = Math.floor(Date.now() / 1000) - 600;
    res = await notify({
      activities: [
        { userId: ALICE.garminUserId, callbackURL: `https://apis.garmin.com/wellness-api/rest/activityDetails?uploadStartTimeInSeconds=${end - 3600}&uploadEndTimeInSeconds=${end}&token=ignored` },
      ],
    });
    await eventually(() => state.garmin.calls.length > garminBefore);
    await sleep(500);
    const second = state.garmin.calls.slice(garminBefore).filter((c) => c.path === '/wellness-api/rest/activityDetails');
    check('a window from an apis.garmin.com callback is used', second.length === 1 && second[0].query === `?uploadStartTimeInSeconds=${end - 3600}&uploadEndTimeInSeconds=${end}`, JSON.stringify(second));
    check('the same Garmin activity is not stored twice', state.tracks.length === 1, `${state.tracks.length} tracks`);

    state.tracks.length = 0;
    state.settingsFail = true;
    garminBefore = state.garmin.calls.length;
    await notify({ activityDetails: [{ userId: ALICE.garminUserId }] });
    await eventually(() => state.garmin.calls.length > garminBefore);
    await sleep(1000);
    check('if privacy settings cannot be read, nothing is stored', state.tracks.length === 0, `${state.tracks.length} tracks`);
    state.settingsFail = false;

    // Subscription rows are cached per isolate for 30 s (worker/lib/auth.ts); wait that out.
    state.subscriptions.delete(ALICE.id);
    console.log('  (waiting 31 s for the entitlement cache to expire)');
    await sleep(31_000);
    garminBefore = state.garmin.calls.length;
    await notify({ activityDetails: [{ userId: ALICE.garminUserId }] });
    await sleep(1200);
    check('a lapsed account gets nothing pulled', state.garmin.calls.length === garminBefore && state.tracks.length === 0);
    state.subscriptions.set(ALICE.id, proRow());

    console.log(' Permission changes and deregistration');
    await notify({ userPermissionsChange: [{ userId: ALICE.garminUserId, permissions: [] }] });
    await sleep(1200);
    check('a forged permission change does nothing while Garmin still reports the permission', state.connections.get(ALICE.id)?.activity_sync_enabled === true);
    state.garmin.permissions = ['COURSE_IMPORT'];
    await notify({ userPermissionsChange: [{ userId: ALICE.garminUserId, permissions: ['COURSE_IMPORT'] }] });
    check('sync is switched off once Garmin itself reports the permission gone', await eventually(() => state.connections.get(ALICE.id)?.activity_sync_enabled === false));

    await notify({ deregistrations: [{ userId: ALICE.garminUserId }] });
    await sleep(1200);
    check('a forged deregistration leaves a healthy connection alone', state.connections.has(ALICE.id));
    state.garmin.revoked.add(ALICE.accessToken);
    await notify({ deregistrations: [{ userId: ALICE.garminUserId }] });
    check('the connection is removed once Garmin rejects its token', await eventually(() => !state.connections.has(ALICE.id)));
    check('another user’s connection is untouched', state.connections.has(BOB.id));
  } finally {
    await worker.stop();
  }
}

// --- Main --------------------------------------------------------------------------------------------

const keys = await generateKeyPair('ES256', { extractable: true });
const jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'e2e', alg: 'ES256', use: 'sig' }] };
const sign = (userId) =>
  new SignJWT({ email: 'runner@example.com', role: 'authenticated' })
    .setProtectedHeader({ alg: 'ES256', kid: 'e2e' })
    .setIssuer(`${FAKE}/auth/v1`)
    .setAudience('authenticated')
    .setSubject(userId)
    .setExpirationTime('10m')
    .sign(keys.privateKey);
const tokens = { alice: await sign(ALICE.id), bob: await sign(BOB.id), carol: await sign(CAROL.id) };

state.subscriptions.set(ALICE.id, proRow());
state.subscriptions.set(BOB.id, proRow());
state.shares.add(`${ROOM}|${ALICE.id}`);
for (const user of [ALICE, BOB]) {
  state.connections.set(user.id, {
    user_id: user.id,
    garmin_user_id: user.garminUserId,
    encrypted_tokens: await sealAccountTokens(
      {
        connId: randomUUID(),
        accessToken: user.accessToken,
        refreshToken: `${user.accessToken}-refresh`,
        expiresAt: Date.now() + 6 * 3_600_000,
        refreshExpiresAt: Date.now() + 60 * 86_400_000,
      },
      TOKEN_SECRET,
      user.id
    ),
    permissions: ['COURSE_IMPORT'],
    token_version: 1,
    activity_sync_enabled: false,
  });
}

const fakes = await startFakes(jwks);
try {
  await flagOffRun(tokens);
  await flagOnRun(tokens);
} finally {
  fakes.close();
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  for (const name of failures) console.log(`  - ${name}`);
  process.exit(1);
}
