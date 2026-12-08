#!/usr/bin/env node
/**
 * End-to-end check of the room Durable Object against a local `wrangler dev`.
 *
 *   node scripts/e2e-room.mjs            # full run (~1.5 min; includes a real hibernation wait)
 *   node scripts/e2e-room.mjs --quick    # skips the hibernation and bridge-timeout waits
 *
 * Starts its own Worker on a free port with a throwaway persistence directory and local-only
 * test vars. Talks to nothing but localhost (the Liveblocks bridge is pointed at a fake server).
 * Requires Node 22.18+ (imports the TypeScript protocol module directly).
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as P from '../shared/protocol.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QUICK = process.argv.includes('--quick');
const PORT = 8787 + Math.floor(Math.random() * 1000);
const FAKE_LB_PORT = PORT + 1000;
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = `http://localhost:${PORT}`;
const ADMIN_TOKEN = 'e2e-admin-token';
const ADMIN = { Authorization: `Bearer ${ADMIN_TOKEN}` };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rid = (prefix) => `${prefix}-${Math.random().toString(36).slice(2, 10)}`;

/** Room ids handed from one section to a later one. */
const shared = { compactRoom: '', importRoom: '' };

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

async function section(title, fn) {
  console.log(`\n${title}`);
  try {
    await fn();
  } catch (err) {
    failures.push(`${title}: ${err?.message ?? err}`);
    console.log(`  FAIL  threw: ${err?.stack ?? err}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Worker process

let worker = null;

async function startWorker(persistDir, vars) {
  if (!existsSync(path.join(ROOT, 'dist'))) {
    // wrangler needs the assets directory to exist; the room engine itself serves no assets.
    mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
    writeFileSync(path.join(ROOT, 'dist', 'index.html'), '<!doctype html><title>Wayline</title>');
  }
  const args = ['wrangler', 'dev', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', persistDir];
  for (const [key, value] of Object.entries(vars)) args.push('--var', `${key}:${value}`);
  const child = spawn('npx', args, {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
  });
  let log = '';
  const ready = new Promise((resolve, reject) => {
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
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`wrangler dev exited early (${code}):\n${log}`));
    });
  });
  worker = { child, getLog: () => log };
  await ready;
}

async function stopWorker() {
  if (!worker) return;
  const { child } = worker;
  worker = null;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    // Already gone.
  }
  await Promise.race([exited, sleep(8000)]);
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
  await sleep(500);
}

// ---------------------------------------------------------------------------------------------
// Test client

class Client {
  constructor(roomId, { role, uid = 'usr_e2e1', origin = ORIGIN, autoSync = true, replyStep2 = true } = {}) {
    this.doc = new Y.Doc();
    this.frames = [];
    this.texts = [];
    this.hello = null;
    this.closed = null;
    this.sentUpdates = true;
    this.replyStep2 = replyStep2;
    this.gotServerStep1 = false;
    this.gotStep2 = false;
    this.peers = new Map();
    this.events = [];
    this.errors = [];
    const query = new URLSearchParams({ uid });
    if (role) query.set('role', role);
    this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/rooms/${roomId}/ws?${query}`, {
      headers: origin ? { Origin: origin } : {},
    });
    this.ws.binaryType = 'arraybuffer';
    this.opened = new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
      this.ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    });
    this.ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        this.texts.push(data.toString());
        return;
      }
      this.onFrame(new Uint8Array(data));
    });
    this.ws.on('close', (code, reason) => {
      this.closed = { code, reason: reason.toString() };
    });
    this.ws.on('error', () => {});
    this.doc.on('update', (update, origin2) => {
      if (origin2 === this || !this.sentUpdates) return;
      if (this.ws.readyState === WebSocket.OPEN) this.ws.send(P.encodeSyncFrame(P.SYNC_UPDATE, update));
    });
    if (autoSync) {
      this.opened.then(() => this.sendStep1()).catch(() => {});
    }
  }

  onFrame(bytes) {
    const frame = P.decodeServerFrame(bytes);
    this.frames.push(frame);
    if (!frame) return;
    if (frame.type === 'sync') {
      if (frame.subType === P.SYNC_STEP1) {
        this.gotServerStep1 = true;
        if (this.replyStep2) {
          this.ws.send(P.encodeSyncFrame(P.SYNC_STEP2, Y.encodeStateAsUpdate(this.doc, frame.payload)));
        }
      } else {
        if (frame.subType === P.SYNC_STEP2) this.gotStep2 = true;
        Y.applyUpdate(this.doc, frame.payload, this);
      }
    } else if (frame.type === 'presence') {
      this.peers.set(frame.connId, JSON.parse(frame.json));
      this.events.push({ kind: 'presence', connId: frame.connId });
    } else if (frame.type === 'control') {
      const m = frame.message;
      this.events.push(m);
      if (m.kind === 'hello') this.hello = m;
      if (m.kind === 'peer-leave') this.peers.delete(m.connId);
      if (m.kind === 'error') this.errors.push(m);
    }
  }

  sendStep1() {
    this.ws.send(P.encodeSyncFrame(P.SYNC_STEP1, Y.encodeStateVector(this.doc)));
  }

  sendPresence(presence) {
    this.ws.send(P.encodePresenceFrame(JSON.stringify(presence)));
  }

  get meta() {
    return this.doc.getMap('meta');
  }

  async ready() {
    await this.opened;
    await waitFor(() => this.hello && this.gotStep2, 'hello + first SyncStep2');
    return this;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // Already closed.
    }
  }
}

async function waitFor(predicate, label, timeoutMs = 5000) {
  const start = Date.now();
  for (;;) {
    if (predicate()) return true;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(15);
  }
}

async function settles(predicate, label, timeoutMs = 5000) {
  try {
    await waitFor(predicate, label, timeoutMs);
    return true;
  } catch {
    return false;
  }
}

async function exportRoom(roomId) {
  const res = await fetch(`${BASE}/api/admin/rooms/${roomId}/export`, { headers: ADMIN });
  return { status: res.status, body: await res.json() };
}

async function importRoom(roomId, storage, headers = ADMIN) {
  const res = await fetch(`${BASE}/api/admin/rooms/${roomId}/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(storage),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function wsHandshakeStatus(roomId, opts) {
  const client = new Client(roomId, { autoSync: false, ...opts });
  try {
    await client.opened;
    client.close();
    return 101;
  } catch (err) {
    return Number(String(err.message).replace('HTTP ', '')) || err.message;
  }
}

const SAMPLE_STORAGE = {
  liveblocksType: 'LiveObject',
  data: {
    title: 'Imported Loop',
    sport: 'bike',
    defaultMode: 'direct',
    chaosMode: false,
    waypointOrder: { liveblocksType: 'LiveList', data: ['wp_a', 'ghost', 'wp_b', 'wp_a'] },
    waypointsById: {
      liveblocksType: 'LiveMap',
      data: {
        wp_a: { id: 'wp_a', lng: 115.83, lat: -31.96, modeFromPrev: 'trail' },
        wp_b: { id: 'wp_b', lng: 115.84, lat: -31.95, modeFromPrev: 'direct' },
      },
    },
    comments: { liveblocksType: 'LiveMap', data: {} },
  },
};

// ---------------------------------------------------------------------------------------------
// Fake Liveblocks REST API (loopback only) for the lazy bridge

const fakeLiveblocks = { requests: [], behaviour: new Map(), roomList: [] };
const fakeServer = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://fake');
  const json = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.headers.authorization !== 'Bearer sk_test_fake') return json(401, { error: 'UNAUTHORIZED' });

  if (url.pathname === '/v2/rooms') {
    // Two rooms per page, cursor = index of the next room, like Liveblocks' nextCursor.
    const start = Number(url.searchParams.get('startingAfter') ?? 0);
    const data = fakeLiveblocks.roomList.slice(start, start + 2).map((id) => ({ type: 'room', id }));
    const next = start + 2 < fakeLiveblocks.roomList.length ? String(start + 2) : null;
    fakeLiveblocks.requests.push({ room: '', url: req.url, auth: req.headers.authorization });
    return json(200, { nextCursor: next, data });
  }

  const match = /^\/v2\/rooms\/([^/]+)\/storage$/.exec(url.pathname);
  const room = match ? decodeURIComponent(match[1]) : '';
  fakeLiveblocks.requests.push({ room, url: req.url, auth: req.headers.authorization });
  if (!match || url.searchParams.get('format') !== 'json') return json(400, { error: 'BAD_REQUEST' });
  const behaviour = fakeLiveblocks.behaviour.get(room) ?? { status: 404 };
  if (behaviour.hang) return undefined; // never answer: the bridge must time out on its own
  return json(behaviour.status, behaviour.body ?? { error: 'ROOM_NOT_FOUND' });
});

function runMigration(extraArgs, env = {}) {
  return new Promise((resolve) => {
    const child = spawn('node', [path.join(ROOT, 'scripts', 'migrate-liveblocks.mjs'), ...extraArgs], {
      env: {
        ...process.env,
        LIVEBLOCKS_SECRET_KEY: 'sk_test_fake',
        LIVEBLOCKS_API_BASE: `http://127.0.0.1:${FAKE_LB_PORT}`,
        WAYLINE_ORIGIN: BASE,
        ADMIN_TOKEN,
        ...env,
      },
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('exit', (code) => resolve({ code, output }));
  });
}

const tallyOf = (output, label) => Number(new RegExp(`${label}:\\s+(\\d+)`).exec(output)?.[1] ?? -1);

// ---------------------------------------------------------------------------------------------

async function phaseCore(persistDir) {
  const roomA = rid('core');

  await section('HTTP guard on the WebSocket route', async () => {
    check('no Origin → 403', (await wsHandshakeStatus(roomA, { origin: null })) === 403);
    check('foreign Origin → 403', (await wsHandshakeStatus(roomA, { origin: 'https://evil.example' })) === 403);
    check(
      'someone else\'s workers.dev Origin → 403',
      (await wsHandshakeStatus(roomA, { origin: 'https://wayline.attacker.workers.dev' })) === 403
    );
    check('production Origin accepted', (await wsHandshakeStatus(rid('origin'), { origin: 'https://wayline.run' })) === 101);
    check('invalid room id → 400', (await wsHandshakeStatus('a!b', {})) === 400);
    check('room id too short → 400', (await wsHandshakeStatus('abc', {})) === 400);
    check('non-upgrade GET → 426', (await fetch(`${BASE}/api/rooms/${roomA}/ws`, { headers: { Origin: ORIGIN } })).status === 426);
    check('unknown room route → 404', (await fetch(`${BASE}/api/rooms/${roomA}/nope`)).status === 404);
    check(
      'guards did not initialise the room',
      (await exportRoom(roomA)).body.initialized === false
    );
  });

  let a;
  let b;
  await section('New room: defaults seeded server-side, two clients converge', async () => {
    a = await new Client(roomA, { uid: 'usr_alice' }).ready();
    check('hello carries edit role and a connection id', a.hello.role === 'edit' && a.hello.connId > 0);
    check('first client sees no peers', a.hello.peers.length === 0);
    await waitFor(() => a.gotServerStep1, 'server SyncStep1');
    check('editor is sent SyncStep1', a.gotServerStep1);
    check(
      'defaults match LiveblocksRoomShell initialStorage',
      JSON.stringify(a.meta.toJSON()) ===
        JSON.stringify({ title: 'Untitled Course', sport: 'run', defaultMode: 'trail', chaosMode: false, preferLaneways: false, preferRoads: false }),
      JSON.stringify(a.meta.toJSON())
    );

    b = await new Client(roomA, { uid: 'usr_bob' }).ready();
    check('second client is told about the first', b.hello.peers.length === 1 && b.hello.peers[0] === a.hello.connId);
    check('connection ids differ', a.hello.connId !== b.hello.connId);

    a.meta.set('title', 'From A');
    a.doc.getMap('waypointsById').set('wp_1', { id: 'wp_1', lng: 1, lat: 2, modeFromPrev: 'trail' });
    a.doc.getArray('waypointOrder').push(['wp_1']);
    await waitFor(() => b.meta.get('title') === 'From A' && b.doc.getArray('waypointOrder').length === 1, 'A → B');
    check('A\'s edit reaches B', true);

    b.meta.set('sport', 'bike');
    b.doc.getArray('waypointOrder').push(['wp_2']);
    b.doc.getMap('waypointsById').set('wp_2', { id: 'wp_2', lng: 3, lat: 4, modeFromPrev: 'direct' });
    await waitFor(() => a.meta.get('sport') === 'bike' && a.doc.getArray('waypointOrder').length === 2, 'B → A');
    check('B\'s edit reaches A', true);

    // Concurrent edits to different keys and the same array converge.
    a.meta.set('chaosMode', true);
    b.meta.set('preferRoads', true);
    a.doc.getArray('waypointOrder').push(['wp_a3']);
    b.doc.getArray('waypointOrder').push(['wp_b3']);
    await waitFor(
      () => JSON.stringify(a.doc.toJSON()) === JSON.stringify(b.doc.toJSON()) && a.doc.getArray('waypointOrder').length === 4,
      'concurrent convergence'
    );
    check('concurrent edits converge to one document', true);
    check('sender does not get its own update echoed', !a.frames.some((f) => f?.type === 'sync' && f.subType === P.SYNC_UPDATE && Y.decodeUpdate(f.payload).structs.every((s) => s.id.client === a.doc.clientID)));
  });

  await section('Late joiner gets full state; offline edits merge on connect', async () => {
    const offline = new Y.Doc();
    offline.getMap('comments').set('cmt_offline', { id: 'cmt_offline', lng: 0, lat: 0, resolved: false, createdAt: 1, messages: [] });
    const c = new Client(roomA, { uid: 'usr_carol' });
    Y.applyUpdate(c.doc, Y.encodeStateAsUpdate(offline));
    await c.ready();
    check('late joiner receives the whole document', c.meta.get('title') === 'From A' && c.doc.getArray('waypointOrder').length === 4);
    await waitFor(() => a.doc.getMap('comments').has('cmt_offline') && b.doc.getMap('comments').has('cmt_offline'), 'offline merge');
    check('late joiner\'s offline edit (sent as SyncStep2) reaches everyone', true);
    const exported = await exportRoom(roomA);
    check('server export matches the clients', exported.body.doc.title === 'From A' && exported.body.doc.comments.cmt_offline?.id === 'cmt_offline');
    check('export reports 3 connections', exported.body.connections === 3, String(exported.body.connections));
    c.close();
    await waitFor(() => a.events.some((e) => e.kind === 'peer-leave' && e.connId === c.hello.connId), 'carol leave');
  });

  await section('Presence: join, relay with server-stamped id, request on join, leave', async () => {
    a.events.length = 0;
    b.events.length = 0;
    a.sendPresence({ name: 'Alice', cursor: { lng: 1, lat: 2 } });
    await waitFor(() => b.peers.get(a.hello.connId)?.name === 'Alice', 'presence relay');
    check('presence is relayed under the sender\'s connection id', true);
    check('presence is not echoed to the sender', !a.events.some((e) => e.kind === 'presence'));

    // A client cannot choose the id: even a server-format frame is not relayed as another peer.
    a.ws.send(P.encodePresenceRelayFrame(b.hello.connId, new TextEncoder().encode('{"name":"spoof"}')));
    a.sendPresence({ name: 'Alice2' });
    await waitFor(() => b.peers.get(a.hello.connId)?.name === 'Alice2', 'second presence');
    check('spoofed connection id is not accepted', ![...b.peers.values()].some((p) => p.name === 'spoof') && !a.peers.has(b.hello.connId));

    const d = await new Client(roomA, { uid: 'usr_dave' }).ready();
    await waitFor(() => a.events.some((e) => e.kind === 'peer-join' && e.connId === d.hello.connId), 'peer-join');
    check('existing peers get peer-join', b.events.some((e) => e.kind === 'peer-join' && e.connId === d.hello.connId));
    check('existing peers get presence-request', a.events.some((e) => e.kind === 'presence-request') && b.events.some((e) => e.kind === 'presence-request'));
    check('the joiner itself is not asked', !d.events.some((e) => e.kind === 'presence-request' || e.kind === 'peer-join'));
    check('joiner hello lists both peers', d.hello.peers.length === 2);

    a.ws.send(P.encodePresenceFrame('x'.repeat(P.MAX_PRESENCE_BYTES + 10)));
    a.sendPresence({ name: 'Alice3' });
    await waitFor(() => d.peers.get(a.hello.connId)?.name === 'Alice3', 'presence after oversize');
    check('oversized presence is dropped, socket stays up', a.ws.readyState === WebSocket.OPEN && d.events.filter((e) => e.kind === 'presence').length === 1);

    d.close();
    await waitFor(() => a.events.some((e) => e.kind === 'peer-leave' && e.connId === d.hello.connId) && b.events.some((e) => e.kind === 'peer-leave' && e.connId === d.hello.connId), 'peer-leave');
    check('peer-leave is broadcast on close', true);

    const e = await new Client(roomA, { uid: 'usr_erin' }).ready();
    e.ws.terminate(); // abrupt drop, no close handshake
    await waitFor(() => a.events.some((ev) => ev.kind === 'peer-leave' && ev.connId === e.hello.connId), 'abrupt leave', 8000);
    check('peer-leave is broadcast on an abrupt disconnect', true);
  });

  await section('Keepalive', async () => {
    a.ws.send('ping');
    await waitFor(() => a.texts.includes('pong'), 'pong');
    check('"ping" is answered with "pong"', true);
  });

  await section('View role: reads allowed, SyncStep2 and Update both dropped', async () => {
    const before = JSON.stringify((await exportRoom(roomA)).body.doc);
    const v = new Client(roomA, { role: 'view', uid: 'usr_viewer', replyStep2: false });
    v.sentUpdates = false;
    await v.ready();
    check('hello carries view role', v.hello.role === 'view');
    check('viewer receives the document', v.meta.get('title') === 'From A');
    await sleep(300);
    check('viewer is never sent SyncStep1', v.gotServerStep1 === false);

    // Write attempt 1: an incremental Update.
    const evil = new Y.Doc();
    Y.applyUpdate(evil, Y.encodeStateAsUpdate(v.doc));
    const sv = Y.encodeStateVector(evil);
    evil.getMap('meta').set('title', 'VIEWER WAS HERE');
    evil.getMap('waypointsById').clear();
    const diff = Y.encodeStateAsUpdate(evil, sv);
    v.ws.send(P.encodeSyncFrame(P.SYNC_UPDATE, diff));
    // Write attempt 2: the same change dressed up as SyncStep2.
    v.ws.send(P.encodeSyncFrame(P.SYNC_STEP2, diff));
    v.ws.send(P.encodeSyncFrame(P.SYNC_STEP2, Y.encodeStateAsUpdate(evil)));
    await waitFor(() => v.errors.filter((e) => e.code === P.ERROR_READ_ONLY).length === 3, 'read_only errors');
    check('each write attempt is answered with read_only', true);

    // Prove ordering: an editor's later edit arrives, the viewer's never does.
    b.meta.set('title', 'Editor after viewer');
    await waitFor(() => a.meta.get('title') === 'Editor after viewer' && v.meta.get('title') === 'Editor after viewer', 'editor edit after viewer attempts');
    check('viewer still receives live updates', true);
    check('editors never saw the viewer\'s write', a.doc.getMap('waypointsById').size === 2 && b.doc.getMap('waypointsById').size === 2);
    const after = (await exportRoom(roomA)).body.doc;
    check('server document unchanged by the viewer', JSON.stringify({ ...after, title: 'From A' }) === before, JSON.stringify(after).slice(0, 200));

    v.sendPresence({ name: 'Viewer' });
    await waitFor(() => a.peers.get(v.hello.connId)?.name === 'Viewer', 'viewer presence');
    check('viewer presence is relayed', true);
    v.gotStep2 = false;
    v.sendStep1();
    check('viewer can still read via SyncStep1', await settles(() => v.gotStep2, 'viewer step2'));
    v.close();

    const notView = await new Client(roomA, { uid: 'usr_plain' }).ready();
    check('without ?role=view the socket is edit', notView.hello.role === 'edit');
    notView.close();
  });

  await section('Frame limits', async () => {
    const big = rid('big');
    const c = await new Client(big, { uid: 'usr_big1' }).ready();
    const watcher = await new Client(big, { uid: 'usr_big2' }).ready();

    c.doc.getMap('segmentCache').set('legal', { encodedPath: 'x'.repeat(900_000) });
    await waitFor(() => watcher.doc.getMap('segmentCache').has('legal'), '900 KB update', 10_000);
    check('a 900 KB update is accepted and relayed', true);

    c.sentUpdates = false;
    c.ws.send(P.encodeSyncFrame(P.SYNC_UPDATE, new Uint8Array(P.MAX_FRAME_BYTES + 1)));
    await waitFor(() => c.closed, 'close after oversize', 8000);
    check('oversized frame → error frame', c.errors.some((e) => e.code === P.ERROR_FRAME_TOO_LARGE));
    check('oversized frame → close 1009', c.closed.code === 1009, JSON.stringify(c.closed));
    await waitFor(() => watcher.events.some((e) => e.kind === 'peer-leave' && e.connId === c.hello.connId), 'leave after oversize');
    check('the room survives and announces the leave', watcher.ws.readyState === WebSocket.OPEN);

    watcher.ws.send(new Uint8Array([P.FRAME_SYNC, P.SYNC_UPDATE, 250, 1, 2]));
    watcher.ws.send(P.encodeSyncFrame(P.SYNC_UPDATE, new Uint8Array([255, 255, 255, 255, 9, 9])));
    watcher.ws.send(new Uint8Array([P.FRAME_VOTE, 1]));
    watcher.ws.send('not a keepalive');
    watcher.meta.set('title', 'still alive');
    await waitFor(() => watcher.errors.some((e) => e.code === P.ERROR_BAD_FRAME), 'bad_frame');
    const exported = await exportRoom(big);
    check('malformed frames are ignored without breaking the room', exported.body.doc.title === 'still alive' && watcher.ws.readyState === WebSocket.OPEN);
    watcher.close();
  });

  await section('Compaction and chunked snapshots in real SQLite', async () => {
    const room = rid('compact');
    const c = await new Client(room, { uid: 'usr_cmp1' }).ready();
    for (let i = 0; i < 130; i++) c.meta.set('title', `title ${i}`);
    await sleep(400);
    let exported = await exportRoom(room);
    check('document has the last write', exported.body.doc.title === 'title 129', exported.body.doc.title);
    check('log was compacted past 100 rows', exported.body.persistence.logRows <= 100 && exported.body.persistence.snapshotChunks >= 1, JSON.stringify(exported.body.persistence));

    for (let i = 0; i < 3; i++) c.doc.getMap('segmentCache').set(`s${i}`, { encodedPath: Math.random().toString(36).repeat(60_000).slice(0, 600_000) });
    await sleep(800);
    exported = await exportRoom(room);
    const stats = exported.body.persistence;
    check('snapshot is split into several ≤512 KB rows', stats.snapshotChunks >= 3 && stats.snapshotChunks === Math.ceil(stats.snapshotBytes / (512 * 1024)), JSON.stringify(stats));
    const late = await new Client(room, { uid: 'usr_cmp2' }).ready();
    check('late joiner rebuilds the chunked document', late.doc.getMap('segmentCache').size === 3 && late.meta.get('title') === 'title 129');
    late.close();
    c.close();
    shared.compactRoom = room;
  });

  await section('Admin import / export', async () => {
    const room = rid('import');
    check('export without token → 401', (await fetch(`${BASE}/api/admin/rooms/${room}/export`)).status === 401);
    check('export with wrong token → 401', (await fetch(`${BASE}/api/admin/rooms/${room}/export`, { headers: { Authorization: 'Bearer nope' } })).status === 401);
    check('import with wrong token → 401', (await importRoom(room, SAMPLE_STORAGE, { Authorization: 'Bearer e2e-admin-toke' })).status === 401);
    check('import must be POST', (await fetch(`${BASE}/api/admin/rooms/${room}/import`, { headers: ADMIN })).status === 405);
    check('non-object body → 400', (await importRoom(room, [1, 2, 3])).status === 400);
    check('rejected imports leave the room uninitialised', (await exportRoom(room)).body.initialized === false);

    const first = await importRoom(room, SAMPLE_STORAGE);
    check('first import → 200 imported', first.status === 200 && first.body.imported === true && first.body.waypoints === 2, JSON.stringify(first));
    const second = await importRoom(room, { ...SAMPLE_STORAGE, data: { ...SAMPLE_STORAGE.data, title: 'Clobbered' } });
    check('second import → 409 and refused', second.status === 409 && second.body.imported === false, JSON.stringify(second));

    const exported = (await exportRoom(room)).body;
    check('export shows the imported room', exported.initialized && exported.migratedFromLiveblocks && exported.doc.title === 'Imported Loop' && exported.doc.sport === 'bike');
    check('import normalised order (ghost + duplicate dropped)', JSON.stringify(exported.doc.waypointOrder) === '["wp_a","wp_b"]');
    check('legacy fields defaulted', exported.doc.preferLaneways === false && JSON.stringify(exported.doc.variants) === '{}');

    const c = await new Client(room, { uid: 'usr_imp1' }).ready();
    check('a client joining gets the imported document', c.meta.get('title') === 'Imported Loop' && c.doc.getArray('waypointOrder').toJSON().join() === 'wp_a,wp_b');
    c.close();

    const live = await importRoom(roomA, SAMPLE_STORAGE);
    check('import into a room created by a user → 409', live.status === 409);
    check('that room is untouched', (await exportRoom(roomA)).body.doc.title === 'Editor after viewer');
    shared.importRoom = room;
  });

  if (!QUICK) {
    await section('Hibernation: object evicted with sockets open, state and attachments survive', async () => {
      const before = (await exportRoom(roomA)).body;
      a.events.length = 0;
      b.events.length = 0;
      console.log('  …idling 25 s so workerd hibernates the Durable Object');
      await sleep(25_000);
      a.ws.send('ping'); // must not wake the object
      await sleep(300);
      const after = (await exportRoom(roomA)).body;
      check('the object was evicted and re-constructed', after.instanceStartedAt !== before.instanceStartedAt, `${before.instanceStartedAt} → ${after.instanceStartedAt}`);
      check('both sockets survived hibernation', after.connections === 2 && a.ws.readyState === WebSocket.OPEN && b.ws.readyState === WebSocket.OPEN, String(after.connections));
      check('document reloaded from SQLite', JSON.stringify(after.doc) === JSON.stringify(before.doc));

      a.meta.set('title', 'After hibernation');
      await waitFor(() => b.meta.get('title') === 'After hibernation', 'edit after wake');
      check('edits relay after wake', true);
      a.sendPresence({ name: 'Alice-woke' });
      await waitFor(() => b.peers.get(a.hello.connId)?.name === 'Alice-woke', 'presence after wake');
      check('connection id restored from the socket attachment', true);
      const late = await new Client(roomA, { uid: 'usr_late2' }).ready();
      check('joiner after wake sees both peers and the document', late.hello.peers.length === 2 && late.meta.get('title') === 'After hibernation');
      late.close();
    });
  }

  const finalDoc = (await exportRoom(roomA)).body.doc;
  a.close();
  b.close();
  await sleep(300);

  await section('Restart: state reloads from SQLite on disk', async () => {
    await stopWorker();
    await startWorker(persistDir, CORE_VARS);
    const exported = (await exportRoom(roomA)).body;
    check('room is still initialised', exported.initialized === true);
    check('document identical after restart', JSON.stringify(exported.doc) === JSON.stringify(finalDoc));
    check('no stale connections', exported.connections === 0);
    const c = await new Client(roomA, { uid: 'usr_restart' }).ready();
    check('client after restart gets the document', c.meta.get('title') === finalDoc.title && c.doc.getArray('waypointOrder').length === 4);
    check('room was not re-seeded', c.meta.get('sport') === 'bike');
    c.close();
    const chunked = await new Client(shared.compactRoom, { uid: 'usr_restart2' }).ready();
    check('chunked snapshot survives restart', chunked.doc.getMap('segmentCache').size === 3);
    chunked.close();
    check('imported room still refuses a re-import', (await importRoom(shared.importRoom, SAMPLE_STORAGE)).status === 409);
  });
}

const CORE_VARS = { ADMIN_TOKEN, ROOM_TEST_VIEW_ROLE: '1' };

async function phaseProductionGating(persistDir) {
  await section('Without the test vars: no view sockets, no admin API', async () => {
    await stopWorker();
    await startWorker(persistDir, {});
    const room = rid('prod');
    const c = await new Client(room, { role: 'view', uid: 'usr_prod1' }).ready();
    check('?role=view is ignored (edit) when ROOM_TEST_VIEW_ROLE is unset', c.hello.role === 'edit');
    c.close();
    check('admin export → 404 when ADMIN_TOKEN is unset', (await fetch(`${BASE}/api/admin/rooms/${room}/export`, { headers: ADMIN })).status === 404);
    check('admin import → 404 when ADMIN_TOKEN is unset', (await importRoom(room, SAMPLE_STORAGE)).status === 404);
  });
}

async function phaseBridge(persistDir) {
  await new Promise((resolve) => fakeServer.listen(FAKE_LB_PORT, '127.0.0.1', resolve));
  await stopWorker();
  await startWorker(persistDir, {
    ADMIN_TOKEN,
    LIVEBLOCKS_SECRET_KEY: 'sk_test_fake',
    ROOM_TEST_LIVEBLOCKS_BASE: `http://127.0.0.1:${FAKE_LB_PORT}`,
  });

  await section('Lazy Liveblocks bridge (against a local fake API)', async () => {
    const found = rid('lbfound');
    fakeLiveblocks.behaviour.set(`wayline:${found}`, { status: 200, body: SAMPLE_STORAGE.data });
    // Two simultaneous first connections must trigger exactly one fetch.
    const [c1, c2] = await Promise.all([
      new Client(found, { uid: 'usr_lb1' }).ready(),
      new Client(found, { uid: 'usr_lb2' }).ready(),
    ]);
    check('existing Liveblocks room is imported on first open', c1.meta.get('title') === 'Imported Loop' && c2.meta.get('title') === 'Imported Loop');
    const calls = fakeLiveblocks.requests.filter((r) => r.room === `wayline:${found}`);
    check('bridge fetched once, with format=json and the bearer key', calls.length === 1 && calls[0].auth === 'Bearer sk_test_fake' && calls[0].url.endsWith('/storage?format=json'), JSON.stringify(calls));
    c1.close();
    c2.close();
    await new Client(found, { uid: 'usr_lb3' }).ready().then((c) => c.close());
    check('never fetched again once initialised', fakeLiveblocks.requests.filter((r) => r.room === `wayline:${found}`).length === 1);
    const exported = (await exportRoom(found)).body;
    check('marked migrated_from_liveblocks', exported.migratedFromLiveblocks === true);

    const missing = rid('lbnew');
    const n = await new Client(missing, { uid: 'usr_lb4' }).ready();
    check('404 → brand-new room with defaults', n.meta.get('title') === 'Untitled Course');
    n.close();
    check('new room is not marked migrated', (await exportRoom(missing)).body.migratedFromLiveblocks === false);

    const broken = rid('lberr');
    fakeLiveblocks.behaviour.set(`wayline:${broken}`, { status: 500, body: { error: 'boom' } });
    check('Liveblocks 500 → connection refused with 503', (await wsHandshakeStatus(broken, {})) === 503);
    check('room left uninitialised (not served empty)', (await exportRoom(broken)).body.initialized === false);
    fakeLiveblocks.behaviour.set(`wayline:${broken}`, { status: 401, body: { error: 'unauthorized' } });
    check('Liveblocks 401 → 503 too', (await wsHandshakeStatus(broken, {})) === 503);
    const imported = await importRoom(broken, SAMPLE_STORAGE);
    check('bulk import still succeeds afterwards', imported.status === 200 && imported.body.imported === true);
    const ok = await new Client(broken, { uid: 'usr_lb5' }).ready();
    check('and the room then opens with the imported data', ok.meta.get('title') === 'Imported Loop');
    ok.close();

    const retry = rid('lbretry');
    fakeLiveblocks.behaviour.set(`wayline:${retry}`, { status: 502 });
    check('first attempt refused', (await wsHandshakeStatus(retry, {})) === 503);
    fakeLiveblocks.behaviour.set(`wayline:${retry}`, { status: 200, body: SAMPLE_STORAGE.data });
    const r = await new Client(retry, { uid: 'usr_lb6' }).ready();
    check('retry after Liveblocks recovers imports the room', r.meta.get('title') === 'Imported Loop');
    r.close();

    if (!QUICK) {
      const slow = rid('lbslow');
      fakeLiveblocks.behaviour.set(`wayline:${slow}`, { hang: true });
      console.log('  …waiting for the 10 s bridge timeout');
      const started = Date.now();
      const status = await wsHandshakeStatus(slow, {});
      const elapsed = Date.now() - started;
      check('hung Liveblocks → 503 after ~10 s', status === 503 && elapsed > 9000 && elapsed < 15000, `${status} after ${elapsed} ms`);
      check('still uninitialised after the timeout', (await exportRoom(slow)).body.initialized === false);
    }
  });
}

async function phaseMigrationScript() {
  await section('scripts/migrate-liveblocks.mjs (against the fake Liveblocks API)', async () => {
    const ids = [rid('mig'), rid('mig'), rid('mig'), rid('mig'), rid('mig')];
    const [m1, m2, m3, existing, broken] = ids;
    for (const id of [m1, m2, m3, existing]) {
      fakeLiveblocks.behaviour.set(`wayline:${id}`, { status: 200, body: { ...SAMPLE_STORAGE.data, title: `Migrated ${id}` } });
    }
    fakeLiveblocks.behaviour.set(`wayline:${broken}`, { status: 500, body: { error: 'boom' } });
    // Five wayline rooms across three pages, plus rooms the script must ignore or skip.
    fakeLiveblocks.roomList = [`wayline:${m1}`, 'other-app:room', `wayline:${m2}`, `wayline:${existing}`, 'wayline:bad id!', `wayline:${m3}`, `wayline:${broken}`];

    // A room users already created on Cloudflare must never be overwritten.
    fakeLiveblocks.behaviour.delete(`wayline:${existing}`);
    const pre = await new Client(existing, { uid: 'usr_mig0' }).ready();
    pre.meta.set('title', 'Edited on Cloudflare');
    await sleep(200);
    pre.close();
    fakeLiveblocks.behaviour.set(`wayline:${existing}`, { status: 200, body: { ...SAMPLE_STORAGE.data, title: 'Stale Liveblocks copy' } });

    const dry = await runMigration(['--dry-run']);
    check('dry run lists what it would do', tallyOf(dry.output, 'would import') === 3 && tallyOf(dry.output, 'skipped') === 2 && tallyOf(dry.output, 'imported') === 0, dry.output);
    check('dry run imported nothing', (await exportRoom(m1)).body.initialized === false);
    check('dry run exits 1 because one room failed', dry.code === 1 && tallyOf(dry.output, 'failed') === 1);

    const real = await runMigration(['--concurrency', '2']);
    check('real run: 3 imported, 2 skipped, 1 failed', tallyOf(real.output, 'imported') === 3 && tallyOf(real.output, 'skipped') === 2 && tallyOf(real.output, 'failed') === 1, real.output);
    check('paginated through all three pages', /7 Liveblocks rooms seen, 1 without/.test(real.output), real.output);
    check('failed room is named and the exit code is 1', real.code === 1 && real.output.includes(`wayline:${broken}: Liveblocks storage HTTP 500`));
    const exported = (await exportRoom(m3)).body;
    check('imported rooms are on Cloudflare', exported.initialized && exported.migratedFromLiveblocks && exported.doc.title === `Migrated ${m3}` && exported.doc.waypointOrder.length === 2);
    check('existing Cloudflare room was not overwritten', (await exportRoom(existing)).body.doc.title === 'Edited on Cloudflare');
    check('failed room stays uninitialised for a retry', (await exportRoom(broken)).body.initialized === false);

    fakeLiveblocks.behaviour.set(`wayline:${broken}`, { status: 200, body: SAMPLE_STORAGE.data });
    const again = await runMigration([]);
    check('re-run is safe: only the previously failed room is imported', again.code === 0 && tallyOf(again.output, 'imported') === 1 && tallyOf(again.output, 'skipped') === 5 && tallyOf(again.output, 'failed') === 0, again.output);

    const single = await runMigration(['--room', m1]);
    check('--room targets one room (already there → skipped)', single.code === 0 && tallyOf(single.output, 'skipped') === 1 && tallyOf(single.output, 'imported') === 0, single.output);

    const unauthorised = rid('mig');
    fakeLiveblocks.behaviour.set(`wayline:${unauthorised}`, { status: 200, body: SAMPLE_STORAGE.data });
    const badToken = await runMigration(['--room', unauthorised], { ADMIN_TOKEN: 'wrong' });
    check('wrong ADMIN_TOKEN is reported as a failure', badToken.code === 1 && tallyOf(badToken.output, 'failed') === 1 && badToken.output.includes('HTTP 401'), badToken.output);
    check('…and nothing was imported', (await exportRoom(unauthorised)).body.initialized === false);
    const noKey = await runMigration([], { LIVEBLOCKS_SECRET_KEY: '' });
    check('missing LIVEBLOCKS_SECRET_KEY aborts with usage error', noKey.code === 2 && noKey.output.includes('LIVEBLOCKS_SECRET_KEY is required'));
  });
}

async function main() {
  const persistDir = mkdtempSync(path.join(tmpdir(), 'wayline-e2e-'));
  console.log(`wrangler dev on ${BASE} (persist: ${persistDir})${QUICK ? ' [quick]' : ''}`);
  try {
    await startWorker(persistDir, CORE_VARS);
    await phaseCore(persistDir);
    await phaseProductionGating(persistDir);
    await phaseBridge(persistDir);
    await phaseMigrationScript();
  } catch (err) {
    failures.push(`fatal: ${err?.message ?? err}`);
    console.error(err);
    if (worker) console.error(worker.getLog().slice(-3000));
  } finally {
    await stopWorker();
    fakeServer.close();
    rmSync(persistDir, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const failure of failures) console.log(`  - ${failure}`);
    process.exit(1);
  }
}

await main();
