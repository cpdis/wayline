#!/usr/bin/env node
/**
 * End-to-end check of route edit history against a local `wrangler dev` (~5 min: it waits out
 * the real 2-minute idle that closes an edit session, twice).
 *
 *   node scripts/e2e-history.mjs
 *
 * Starts its own Worker on a free port with a throwaway persistence directory. Talks only to
 * localhost. Requires Node 22.18+ (imports the TypeScript protocol module directly).
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as P from '../shared/protocol.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 9787 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = `http://localhost:${PORT}`;
const IDLE_WAIT_MS = 2 * 60_000 + 15_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`  ok    ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

let child = null;
async function startWorker(persistDir) {
  if (!existsSync(path.join(ROOT, 'dist'))) {
    mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
    writeFileSync(path.join(ROOT, 'dist', 'index.html'), '<!doctype html><title>Wayline</title>');
  }
  child = spawn('npx', ['wrangler', 'dev', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', persistDir], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
  });
  let log = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`wrangler dev did not start:\n${log}`)), 90_000);
    const onData = (chunk) => {
      log += chunk.toString();
      if (log.includes('Ready on')) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
  });
}
function stopWorker() {
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    // gone
  }
}

class Client {
  constructor(roomId, uid) {
    this.doc = new Y.Doc();
    this.gotStep2 = false;
    this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/rooms/${roomId}/ws?uid=${uid}`, { headers: { Origin: ORIGIN } });
    this.ws.binaryType = 'arraybuffer';
    this.opened = new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      const frame = P.decodeServerFrame(new Uint8Array(data));
      if (frame?.type !== 'sync') return;
      if (frame.subType === P.SYNC_STEP1) {
        this.ws.send(P.encodeSyncFrame(P.SYNC_STEP2, Y.encodeStateAsUpdate(this.doc, frame.payload)));
      } else {
        if (frame.subType === P.SYNC_STEP2) this.gotStep2 = true;
        Y.applyUpdate(this.doc, frame.payload, this);
      }
    });
    this.doc.on('update', (update, origin) => {
      if (origin !== this && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(P.encodeSyncFrame(P.SYNC_UPDATE, update));
      }
    });
  }
  async ready(name) {
    await this.opened;
    this.ws.send(P.encodeSyncFrame(P.SYNC_STEP1, Y.encodeStateVector(this.doc)));
    this.ws.send(P.encodePresenceFrame(JSON.stringify({ userId: 'x', name, color: '#EA580C' })));
    for (let i = 0; i < 100 && !this.gotStep2; i++) await sleep(50);
    return this;
  }
  close() {
    this.ws.close();
  }
}

const fmt = (w) => `${w.lng.toFixed(5)},${w.lat.toFixed(5)}`;
/** Same format as src/lib/routing.buildLegKey for 'direct' legs with default preferences. */
function legKey(wps, i) {
  const prev = i > 0 ? fmt(wps[i - 1]) : '_';
  const next = wps[i + 2] ? fmt(wps[i + 2]) : '_';
  return `v5|${prev}|${fmt(wps[i])}->${fmt(wps[i + 1])}|${next}|direct|run`;
}
function segment(wps, i, encodedPath, distanceMeters) {
  return {
    key: legKey(wps, i),
    fromId: wps[i].id,
    toId: wps[i + 1].id,
    mode: 'direct',
    sport: 'run',
    encodedPath,
    encodedElevations: '',
    distanceMeters,
    ascentMeters: 3,
    descentMeters: 3,
    durationSeconds: 60,
    provider: 'stadia-valhalla',
    maneuvers: [],
  };
}

async function history(roomId, version) {
  const url = `${BASE}/api/rooms/${roomId}/history${version ? `?version=${version}` : ''}`;
  const res = await fetch(url, { headers: { Origin: ORIGIN } });
  return { status: res.status, body: await res.json() };
}

const persistDir = mkdtempSync(path.join(tmpdir(), 'wayline-history-'));
try {
  await startWorker(persistDir);
  const room = `hist-${Math.random().toString(36).slice(2, 8)}`;
  const wps = [
    { id: 'a', lng: 115.76, lat: -31.91, modeFromPrev: 'direct' },
    { id: 'b', lng: 115.77, lat: -31.91, modeFromPrev: 'direct' },
    { id: 'c', lng: 115.78, lat: -31.92, modeFromPrev: 'direct' },
  ];

  console.log('\nFirst session: draw a route');
  const a = await new Client(room, 'anon-colin').ready('Colin');
  a.doc.transact(() => {
    const byId = a.doc.getMap('waypointsById');
    for (const w of wps) byId.set(w.id, w);
    a.doc.getArray('waypointOrder').push(wps.map((w) => w.id));
    const cache = a.doc.getMap('segmentCache');
    cache.set(legKey(wps, 0), segment(wps, 0, 'ab-original', 1000));
    cache.set(legKey(wps, 1), segment(wps, 1, 'bc-original', 1500));
  });
  await sleep(500);
  let h = await history(room);
  check('no version while the session is open', h.body.versions.length === 0 && h.body.editing === true, JSON.stringify(h.body));
  await sleep(IDLE_WAIT_MS);
  h = await history(room);
  check('one version after the idle', h.body.versions.length === 1, JSON.stringify(h.body));
  const first = h.body.versions[0];
  check('attributed to the presence name', first?.authors?.[0]?.name === 'Colin', JSON.stringify(first?.authors));
  check('summary has the routed distance', first?.summary?.distanceM === 2500, JSON.stringify(first?.summary));

  console.log('\nSecond session: re-route one leg, no point moved');
  a.doc.getMap('segmentCache').set(legKey(wps, 1), segment(wps, 1, 'bc-rerouted', 2400));
  await sleep(IDLE_WAIT_MS);
  h = await history(room);
  check('second version', h.body.versions.length === 2, JSON.stringify(h.body));
  const second = h.body.versions[0];
  check('reads as a re-route', second?.summary?.rerouted === 1 && second?.summary?.moved === 0, JSON.stringify(second?.summary));
  check('distance delta +900 m', second?.summary?.distanceDeltaM === 900, JSON.stringify(second?.summary));

  const old = await history(room, first.id);
  check('old version keeps the original line', old.body.snapshot?.legs?.[1]?.encodedPath === 'bc-original');

  console.log('\nRestore announcement');
  const res = await fetch(`${BASE}/api/rooms/${room}/history`, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ restore: first.id }),
  });
  check('restore accepted', res.status === 200, String(res.status));
  a.close();
} catch (err) {
  failures.push(String(err?.stack ?? err));
  console.log(err);
} finally {
  stopWorker();
  await sleep(1000);
  rmSync(persistDir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
