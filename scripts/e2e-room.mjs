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
  constructor(roomId, { role, uid = 'usr_e2e1', origin = ORIGIN, autoSync = true, replyStep2 = true, ticket, query: extraQuery } = {}) {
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
    this.role = null;
    this.roomState = null;
    this.votes = null;
    this.voteFrames = 0;
    this.serverStep1Count = 0;
    // With a ticket the URL carries nothing else: identity comes from the ticket alone.
    const query = new URLSearchParams(ticket ? { ticket } : { uid });
    if (role) query.set('role', role);
    for (const [key, value] of Object.entries(extraQuery ?? {})) query.set(key, value);
    this.url = `/api/rooms/${roomId}/ws?${query}`;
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
        this.serverStep1Count += 1;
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
    } else if (frame.type === 'votes') {
      this.votes = { enabled: frame.enabled, tallies: frame.tallies, mine: frame.mine };
      this.voteFrames += 1;
      this.events.push({ kind: 'votes' });
    } else if (frame.type === 'control') {
      const m = frame.message;
      this.events.push(m);
      if (m.kind === 'hello') {
        this.hello = m;
        this.role = m.role;
        this.roomState = { locked: m.locked, isOwner: m.isOwner };
      }
      if (m.kind === 'role-changed') this.role = m.role;
      if (m.kind === 'room-state') this.roomState = { locked: m.locked, isOwner: m.isOwner };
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

  sendVote(variantId, on) {
    this.ws.send(P.encodeVoteFrame(variantId, on));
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

// ---------------------------------------------------------------------------------------------
// Phase 2 access helpers. `Bearer test:<userId>:<pro|free>` is the loopback-only stand-in for a
// Supabase JWT (worker/room/identity.ts), active only with ROOM_TEST_AUTH=1.

const OWNER_ID = '3f0c9a52-7d1e-4b7a-9d55-0c1f6f1f2a10';
const RIVAL_ID = '9b2d6c1e-0a4f-4e0b-8a3c-5d7e9f1a2b3c';
const as = (userId, plan) => ({ Authorization: `Bearer test:${userId}:${plan}` });
const OWNER_PRO = as(OWNER_ID, 'pro');
const OWNER_FREE = as(OWNER_ID, 'free');
const RIVAL_PRO = as(RIVAL_ID, 'pro');
const RIVAL_FREE = as(RIVAL_ID, 'free');
const newSecret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');

async function roomApi(roomId, action, { headers = {}, body, method = 'POST', origin = ORIGIN } = {}) {
  const res = await fetch(`${BASE}/api/rooms/${roomId}/${action}`, {
    method,
    headers: { ...(origin ? { Origin: origin } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function getTicket(roomId, { headers, uid = 'usr_e2e1', ...rest } = {}) {
  const res = await roomApi(roomId, 'ticket', { headers, body: { uid, ...rest } });
  if (res.status !== 200) throw new Error(`ticket HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

/** Ticket, then socket: what the browser client does on every (re)connect. */
async function join(roomId, ticketOptions = {}, clientOptions = {}) {
  const issued = await getTicket(roomId, ticketOptions);
  const client = await new Client(roomId, { ticket: issued.ticket, ...clientOptions }).ready();
  client.issued = issued;
  return client;
}

/** Sends one document write as a raw Update frame, the way a tampered client would. */
function rawWrite(client, key, value) {
  const scratch = new Y.Doc();
  Y.applyUpdate(scratch, Y.encodeStateAsUpdate(client.doc));
  const before = Y.encodeStateVector(scratch);
  scratch.getMap('meta').set(key, value);
  client.ws.send(P.encodeSyncFrame(P.SYNC_UPDATE, Y.encodeStateAsUpdate(scratch, before)));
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

    // Phase 2 gating: no ROOM_TICKET_SECRET and no ROOM_TEST_AUTH on this Worker.
    const issued = await getTicket(room, { headers: OWNER_PRO, uid: 'usr_prod2' });
    check('without ROOM_TICKET_SECRET the ticket endpoint returns no ticket and an anonymous edit role', issued.ticket === null && issued.role === 'edit' && issued.signedIn === false && issued.userId === 'usr_prod2', JSON.stringify(issued));
    check('test bearer is not an identity when ROOM_TEST_AUTH is unset → 401', (await roomApi(room, 'lock', { headers: OWNER_PRO })).status === 401);
    check('…nor for the voting endpoint → 401', (await roomApi(room, 'voting', { headers: OWNER_PRO, body: { enabled: true } })).status === 401);
    check('a room that never enabled voting tells a new socket so, right after hello', c.frames[1]?.type === 'votes' && c.votes.enabled === false && Object.keys(c.votes.tallies).length === 0);
    check('…for every owner endpoint', (await Promise.all(['unlock', 'invite', 'claim', 'release'].map((action) => roomApi(room, action, { headers: OWNER_PRO })))).every((r) => r.status === 401));
    check('GET access → 401 too', (await roomApi(room, 'access', { headers: OWNER_PRO, method: 'GET' })).status === 401);
  });
}

const ACCESS_VARS = { ADMIN_TOKEN, ROOM_TICKET_SECRET: 'e2e-ticket-secret', ROOM_TEST_AUTH: '1', ROOM_TEST_VIEW_ROLE: '1' };

async function phaseAccess(persistDir) {
  await stopWorker();
  await startWorker(persistDir, ACCESS_VARS);

  const room = rid('lock');
  const creatorSecret = newSecret();
  let expiring = null;

  await section('Tickets: required, single-room, single-use, tamper-proof', async () => {
    check('upgrade without a ticket → 401', (await wsHandshakeStatus(room, {})) === 401);
    check('identity claimed in the query is not a ticket → 401', (await wsHandshakeStatus(room, { query: { verified: '1', gen: '1', uid: OWNER_ID } })) === 401);
    check('garbage ticket → 401', (await wsHandshakeStatus(room, { ticket: 'v1.e30.AAAA' })) === 401);
    check('rejected upgrades did not create the room', (await exportRoom(room)).body.initialized === false);

    const first = await getTicket(room, { headers: OWNER_PRO, creatorSecret });
    check('new room: ticket says roomIsNew, edit, signed in with the verified id', first.roomIsNew === true && first.role === 'edit' && first.signedIn === true && first.userId === OWNER_ID && first.locked === false, JSON.stringify({ ...first, ticket: '…' }));
    check('the ticket carries neither the creator secret nor anything but claims', !first.ticket.includes(creatorSecret) && /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(first.ticket));

    const other = rid('lock-other');
    check('ticket for this room is refused on another room → 401', (await wsHandshakeStatus(other, { ticket: first.ticket })) === 401);
    check('…and that room was not created', (await exportRoom(other)).body.initialized === false);

    const [version, payload, mac] = first.ticket.split('.');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const forged = Buffer.from(JSON.stringify({ ...claims, o: 1, g: 1, e: claims.e + 3_600_000 })).toString('base64url');
    check('tampered claims with the old signature → 401', (await wsHandshakeStatus(room, { ticket: `${version}.${forged}.${mac}` })) === 401);
    check('ticket signed with another secret → 401', (await wsHandshakeStatus(room, { ticket: `${version}.${payload}.${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')}` })) === 401);

    const owner = await new Client(room, { ticket: first.ticket }).ready();
    check('valid ticket → socket, edit, owner not yet claimed', owner.hello.role === 'edit' && owner.hello.locked === false && owner.hello.isOwner === false);
    check('the upgrade URL carried only the ticket', owner.url === `/api/rooms/${room}/ws?ticket=${first.ticket}`);
    check('replaying the same ticket → 401', (await wsHandshakeStatus(room, { ticket: first.ticket })) === 401);
    check('…even after its first socket has gone', (owner.close(), await sleep(200), (await wsHandshakeStatus(room, { ticket: first.ticket })) === 401));

    expiring = { ticket: (await getTicket(room, { uid: 'usr_expire' })).ticket, at: Date.now() };
  });

  // Long-lived sockets for the scenarios below.
  let owner, alice, bob;
  await section('Unlocked room: zero friction for anonymous editors', async () => {
    alice = await join(room, { uid: 'usr_alice' });
    bob = await join(room, { uid: 'usr_bob01' });
    owner = await join(room, { headers: OWNER_PRO, creatorSecret });
    check('anonymous users get edit with no sign-in, token or secret', alice.hello.role === 'edit' && bob.hello.role === 'edit' && alice.issued.signedIn === false);
    check('second ticket for an existing room is not roomIsNew', owner.issued.roomIsNew === false);
    alice.meta.set('title', 'Planned by Alice');
    await waitFor(() => owner.meta.get('title') === 'Planned by Alice' && bob.meta.get('title') === 'Planned by Alice', 'anonymous edit relays');
    check('anonymous edits land and relay', true);
  });

  await section('Claim rules: creator secret + Pro', async () => {
    check('anonymous caller cannot lock → 401', (await roomApi(room, 'lock')).status === 401);
    check('identity in the body is ignored → 401', (await roomApi(room, 'lock', { body: { userId: OWNER_ID, isPro: true } })).status === 401);
    const rivalLock = await roomApi(room, 'lock', { headers: RIVAL_PRO });
    check('Pro user without the creator secret cannot lock a room someone else created → 403', rivalLock.status === 403 && rivalLock.body.code === 'creator_secret_required', JSON.stringify(rivalLock));
    const rivalClaim = await roomApi(room, 'claim', { headers: RIVAL_PRO, body: { creatorSecret: newSecret() } });
    check('Pro user with a wrong creator secret cannot claim → 403', rivalClaim.status === 403 && rivalClaim.body.code === 'creator_secret_required');
    const freeClaim = await roomApi(room, 'claim', { headers: OWNER_FREE, body: { creatorSecret } });
    check('free user cannot claim, even with the right secret → 402', freeClaim.status === 402 && freeClaim.body.code === 'pro_required');
    const freeLock = await roomApi(room, 'lock', { headers: OWNER_FREE, body: { creatorSecret } });
    check('free user cannot lock → 402', freeLock.status === 402);
    check('none of that changed the room', alice.roomState.locked === false && alice.role === 'edit' && !alice.events.some((e) => e.kind === 'role-changed' || e.kind === 'room-state'));

    const claimed = await roomApi(room, 'claim', { headers: OWNER_PRO, body: { creatorSecret } });
    check('the Pro creator claims the room', claimed.status === 200 && claimed.body.isOwner === true && claimed.body.claimed === true && claimed.body.locked === false, JSON.stringify(claimed));
    await waitFor(() => owner.roomState.isOwner === true, 'owner told it owns the room');
    check('the owner\'s already-open socket learns it is the owner; guests are not', owner.roomState.isOwner === true && alice.roomState.isOwner === false);
    check('claiming does not lock', alice.role === 'edit' && alice.roomState.locked === false);

    const results = await Promise.all(['claim', 'lock', 'unlock', 'invite', 'release'].map((action) => roomApi(room, action, { headers: RIVAL_PRO, body: { creatorSecret } })));
    check('a non-owner Pro user cannot claim, lock, unlock, invite or release an owned room → 403', results.every((r) => r.status === 403 && r.body.code === 'not_owner'), JSON.stringify(results.map((r) => r.status)));
    const view = await roomApi(room, 'access', { headers: RIVAL_PRO, method: 'GET' });
    check('GET access shows the rival it is not the owner', view.status === 200 && view.body.isOwner === false && view.body.hasOwner === true && view.body.locked === false && view.body.isPro === true);
  });

  let inviteToken = '';
  let carol;
  await section('Lock: connected editors are downgraded live', async () => {
    const serverBefore = JSON.stringify((await exportRoom(room)).body.doc);
    const locked = await roomApi(room, 'lock', { headers: OWNER_PRO });
    check('owner locks the room', locked.status === 200 && locked.body.locked === true && locked.body.isOwner === true && locked.body.claimed === false);
    await waitFor(() => alice.role === 'view' && bob.role === 'view', 'guests downgraded');
    check('connected guests get role-changed → view without reconnecting', alice.events.some((e) => e.kind === 'role-changed' && e.role === 'view') && alice.ws.readyState === WebSocket.OPEN);
    check('everyone is told the room is locked', alice.roomState.locked === true && bob.roomState.locked === true && owner.roomState.locked === true);
    check('the owner keeps edit and gets no role change', owner.role === 'edit' && !owner.events.some((e) => e.kind === 'role-changed'));

    // The downgraded socket keeps writing (a tampered or stale client): nothing may land.
    alice.errors.length = 0;
    alice.meta.set('title', 'Alice after lock');
    rawWrite(alice, 'sport', 'bike');
    alice.ws.send(P.encodeSyncFrame(P.SYNC_STEP2, Y.encodeStateAsUpdate(alice.doc)));
    await waitFor(() => alice.errors.filter((e) => e.code === P.ERROR_READ_ONLY).length === 3, 'read_only errors');
    check('each write from a downgraded socket is answered with read_only', true);
    await sleep(300);
    check('the downgraded editor\'s writes never reach the server', JSON.stringify((await exportRoom(room)).body.doc) === serverBefore);
    check('…or other clients', owner.meta.get('title') === 'Planned by Alice' && bob.meta.get('title') === 'Planned by Alice' && owner.meta.get('sport') !== 'bike');

    owner.meta.set('defaultMode', 'direct');
    await waitFor(() => bob.meta.get('defaultMode') === 'direct', 'owner edit reaches viewer');
    check('the owner still edits and viewers still receive live updates', (await exportRoom(room)).body.doc.defaultMode === 'direct');

    const guest = await join(room, { uid: 'usr_guest' });
    check('a new anonymous joiner is view, told the room is locked, and never sent SyncStep1', guest.hello.role === 'view' && guest.hello.locked === true && guest.issued.role === 'view' && guest.gotServerStep1 === false);
    const rival = await join(room, { headers: RIVAL_PRO });
    check('a signed-in Pro non-owner is view too', rival.hello.role === 'view' && rival.hello.isOwner === false);
    const spoof = await join(room, { uid: OWNER_ID });
    check('an anonymous socket declaring the owner\'s id is view and not the owner', spoof.hello.role === 'view' && spoof.hello.isOwner === false && spoof.issued.signedIn === false);
    const owner2 = await join(room, { headers: OWNER_FREE });
    check('the owner joins as edit + owner on a new socket (even with Pro lapsed)', owner2.hello.role === 'edit' && owner2.hello.isOwner === true);
    for (const c of [guest, rival, spoof, owner2]) c.close();
  });

  await section('Edit invite: token holders still edit', async () => {
    check('a free (lapsed) owner cannot mint an invite → 402', (await roomApi(room, 'invite', { headers: OWNER_FREE })).status === 402);
    const invite = await roomApi(room, 'invite', { headers: OWNER_PRO });
    inviteToken = invite.body.editToken;
    check('owner mints an invite; the token is in the URL fragment only', invite.status === 200 && invite.body.inviteUrl === `${ORIGIN.replace('localhost', '127.0.0.1')}/r/${room}#edit=${inviteToken}` && /^[A-Za-z0-9_-]{43}$/.test(inviteToken), JSON.stringify(invite.body));
    check('minting an invite changes nobody\'s role', alice.role === 'view' && owner.role === 'edit');

    carol = await join(room, { uid: 'usr_carol', editToken: inviteToken });
    check('edit-token holder joins as edit in the locked room', carol.hello.role === 'edit' && carol.hello.locked === true && carol.hello.isOwner === false && carol.issued.editTokenRejected === false);
    check('the token never appears in the upgrade URL', !carol.url.includes(inviteToken));
    carol.meta.set('title', 'Carol co-edits');
    await waitFor(() => owner.meta.get('title') === 'Carol co-edits' && bob.meta.get('title') === 'Carol co-edits', 'token holder edit relays');
    check('the token holder\'s edits land', (await exportRoom(room)).body.doc.title === 'Carol co-edits');

    const wrong = await getTicket(room, { uid: 'usr_wrong', editToken: newSecret() });
    check('a wrong token yields view and is reported as rejected', wrong.role === 'view' && wrong.editTokenRejected === true);
    const chosen = await join(room, { uid: 'usr_chosen', editToken: inviteToken, mode: 'view' });
    check('mode=view makes a token holder read-only by choice', chosen.hello.role === 'view');
    chosen.close();
  });

  await section('Unlock restores editing live', async () => {
    const viewer = await join(room, { headers: OWNER_PRO, mode: 'view' });
    check('the owner can join read-only by choice (still flagged owner)', viewer.hello.role === 'view' && viewer.hello.isOwner === true);
    const step1Before = bob.serverStep1Count;
    check('a non-owner cannot unlock → 403', (await roomApi(room, 'unlock', { headers: RIVAL_PRO })).status === 403);
    check('a lapsed owner can still unlock', (await roomApi(room, 'unlock', { headers: OWNER_FREE })).status === 200);
    // role-changed and room-state are separate frames: wait for both before asserting on either.
    await waitFor(() => alice.role === 'edit' && bob.role === 'edit' && bob.roomState.locked === false, 'guests restored');
    check('guests get role-changed → edit and the unlocked state', bob.events.some((e) => e.kind === 'role-changed' && e.role === 'edit') && bob.roomState.locked === false);
    await waitFor(() => bob.serverStep1Count === step1Before + 1, 'SyncStep1 on upgrade');
    check('a restored editor is asked for its state (SyncStep1)', true);
    bob.meta.set('title', 'Bob after unlock');
    await waitFor(() => owner.meta.get('title') === 'Bob after unlock', 'restored edit relays');
    check('a restored editor\'s writes land again', (await exportRoom(room)).body.doc.title === 'Bob after unlock');
    check('a socket that chose view stays view after unlock', viewer.role === 'view' && !viewer.events.some((e) => e.kind === 'role-changed'));
    viewer.close();

    const relock = await roomApi(room, 'lock', { headers: OWNER_FREE });
    check('a lapsed owner cannot lock again → 402, room stays unlocked', relock.status === 402 && bob.roomState.locked === false && bob.role === 'edit');
    check('the Pro owner locks again', (await roomApi(room, 'lock', { headers: OWNER_PRO })).status === 200);
    await waitFor(() => alice.role === 'view' && bob.role === 'view', 'guests downgraded again');
    check('the existing token holder keeps edit across lock/unlock', carol.role === 'edit');
  });

  let newToken = '';
  await section('Rotation downgrades sockets that joined with the old token', async () => {
    const rotated = await roomApi(room, 'invite', { headers: OWNER_PRO });
    newToken = rotated.body.editToken;
    check('rotation returns a different token and a new generation', rotated.status === 200 && newToken !== inviteToken && rotated.body.inviteGen === 2, JSON.stringify(rotated.body));
    await waitFor(() => carol.role === 'view', 'old-token socket downgraded');
    check('the old-token socket gets role-changed → view live', carol.events.some((e) => e.kind === 'role-changed' && e.role === 'view'));
    const before = JSON.stringify((await exportRoom(room)).body.doc);
    carol.errors.length = 0;
    rawWrite(carol, 'title', 'Carol after rotation');
    await waitFor(() => carol.errors.some((e) => e.code === P.ERROR_READ_ONLY), 'read_only after rotation');
    await sleep(200);
    check('its writes stop landing', JSON.stringify((await exportRoom(room)).body.doc) === before);
    check('the owner is unaffected by rotation', owner.role === 'edit');

    const stale = await getTicket(room, { uid: 'usr_carol', editToken: inviteToken });
    check('the old token no longer buys an edit ticket', stale.role === 'view' && stale.editTokenRejected === true);
    const dave = await join(room, { uid: 'usr_dave1', editToken: newToken });
    check('the new token does', dave.hello.role === 'edit');
    dave.meta.set('title', 'Dave has the new link');
    await waitFor(() => owner.meta.get('title') === 'Dave has the new link', 'new token edit relays');
    check('…and its edits land', true);
    dave.close();

    // A ticket issued before a rotation must not smuggle the old grant in afterwards.
    const preRotation = await getTicket(room, { uid: 'usr_race1', editToken: newToken });
    const again = await roomApi(room, 'invite', { headers: OWNER_PRO });
    newToken = again.body.editToken;
    const raced = await new Client(room, { ticket: preRotation.ticket }).ready();
    check('an edit ticket issued before a rotation connects as view after it', preRotation.role === 'edit' && raced.hello.role === 'view');
    raced.close();
  });

  if (!QUICK) {
    await section('Hibernation: lock state and socket grants survive eviction', async () => {
      const before = (await exportRoom(room)).body;
      console.log('  …idling 25 s so workerd hibernates the Durable Object');
      await sleep(25_000);
      const after = (await exportRoom(room)).body;
      check('the object was evicted and re-constructed', after.instanceStartedAt !== before.instanceStartedAt);
      check('sockets survived', after.connections === before.connections && alice.ws.readyState === WebSocket.OPEN);
      alice.errors.length = 0;
      rawWrite(alice, 'title', 'Alice after hibernation');
      await waitFor(() => alice.errors.some((e) => e.code === P.ERROR_READ_ONLY), 'still read-only after wake');
      check('a viewer is still read-only after wake (role restored from the attachment)', (await exportRoom(room)).body.doc.title === 'Dave has the new link');
      owner.meta.set('title', 'Owner after hibernation');
      await waitFor(() => alice.meta.get('title') === 'Owner after hibernation', 'owner edit after wake');
      check('the owner still edits after wake', true);
      const guest = await join(room, { uid: 'usr_guest2' });
      check('the room is still locked for a new joiner after wake', guest.hello.role === 'view' && guest.hello.locked === true);
      guest.close();
      // Facts (not just the role) survive: unlocking after a wake restores exactly the right sockets.
      await roomApi(room, 'unlock', { headers: OWNER_PRO });
      await waitFor(() => alice.role === 'edit' && carol.role === 'edit', 'restored after wake');
      await roomApi(room, 'lock', { headers: OWNER_PRO });
      await waitFor(() => alice.role === 'view' && carol.role === 'view', 'downgraded after wake');
      check('lock/unlock after a wake reaches the hibernated sockets', owner.role === 'edit');
    });

    await section('Tickets expire after 60 seconds', async () => {
      const wait = expiring.at + 61_000 - Date.now();
      if (wait > 0) {
        console.log(`  …waiting ${Math.ceil(wait / 1000)} s for a ticket to expire`);
        await sleep(wait);
      }
      check('an unused ticket older than 60 s → 401', (await wsHandshakeStatus(room, { ticket: expiring.ticket })) === 401);
    });
  }

  const lockedDoc = (await exportRoom(room)).body.doc;
  const replayAfterRestart = (await getTicket(room, { headers: OWNER_PRO })).ticket;
  const spent = await new Client(room, { ticket: replayAfterRestart }).ready();
  for (const c of [owner, alice, bob, carol, spent]) c.close();
  await sleep(300);

  await section('Restart: ownership, lock and invite reload from SQLite', async () => {
    await stopWorker();
    await startWorker(persistDir, ACCESS_VARS);
    check('document unchanged', JSON.stringify((await exportRoom(room)).body.doc) === JSON.stringify(lockedDoc));
    check('a ticket spent before the restart is still refused', (await wsHandshakeStatus(room, { ticket: replayAfterRestart })) === 401);
    const guest = await join(room, { uid: 'usr_guest3' });
    check('still locked: anonymous joiner is view', guest.hello.role === 'view' && guest.hello.locked === true);
    const back = await join(room, { headers: OWNER_PRO });
    check('still owned: the owner edits', back.hello.role === 'edit' && back.hello.isOwner === true);
    const holder = await join(room, { uid: 'usr_erin1', editToken: newToken });
    check('the current invite still works', holder.hello.role === 'edit');
    const old = await getTicket(room, { uid: 'usr_carol', editToken: inviteToken });
    check('a rotated-away invite is still dead', old.role === 'view' && old.editTokenRejected === true);
    check('the rival still cannot lock or unlock', (await roomApi(room, 'unlock', { headers: RIVAL_PRO })).status === 403 && (await roomApi(room, 'lock', { headers: RIVAL_PRO })).status === 403);
    const access = await roomApi(room, 'access', { headers: OWNER_PRO, method: 'GET' });
    check('GET access reports the persisted state to the owner', access.body.locked === true && access.body.isOwner === true && access.body.hasInvite === true && access.body.inviteGen === 3 && access.body.lockingAvailable === true, JSON.stringify(access.body));

    const released = await roomApi(room, 'release', { headers: OWNER_PRO });
    check('the owner releases the room: unlocked, unowned, invite gone', released.status === 200 && released.body.locked === false && released.body.hasOwner === false && released.body.isOwner === false);
    await waitFor(() => guest.role === 'edit' && back.roomState.isOwner === false, 'release reaches sockets');
    check('release restores everyone to edit live', guest.roomState.locked === false && holder.role === 'edit');
    check('a rival Pro still needs the creator secret to take a released room', (await roomApi(room, 'lock', { headers: RIVAL_PRO })).body?.code === 'creator_secret_required');
    for (const c of [guest, back, holder]) c.close();
  });

  await section('Rooms without a creator secret (migrated): first Pro to lock owns it', async () => {
    const migrated = rid('lock-mig');
    check('import a room the way the migration does', (await importRoom(migrated, SAMPLE_STORAGE)).status === 200);
    const opener = await join(migrated, { uid: 'usr_opener', creatorSecret: newSecret() });
    check('opening a migrated room with a creator secret records nothing (not roomIsNew)', opener.issued.roomIsNew === false && opener.hello.role === 'edit');
    check('free user cannot claim it by locking → 402', (await roomApi(migrated, 'lock', { headers: RIVAL_FREE })).status === 402);
    const claimOnly = await roomApi(migrated, 'claim', { headers: RIVAL_PRO });
    check('claiming without locking is refused → 403 lock_to_claim', claimOnly.status === 403 && claimOnly.body.code === 'lock_to_claim');
    const first = await roomApi(migrated, 'lock', { headers: RIVAL_PRO });
    check('the first signed-in Pro user to lock becomes the owner', first.status === 200 && first.body.claimed === true && first.body.isOwner === true && first.body.locked === true);
    await waitFor(() => opener.role === 'view', 'opener downgraded');
    check('…and the room is locked for everyone else, live', opener.roomState.locked === true);
    const second = await roomApi(migrated, 'lock', { headers: OWNER_PRO });
    check('a second Pro user cannot take it → 403', second.status === 403 && second.body.code === 'not_owner');
    check('…nor unlock it', (await roomApi(migrated, 'unlock', { headers: OWNER_PRO })).status === 403 && opener.role === 'view');
    opener.close();

    const unopened = rid('lock-none');
    const early = await roomApi(unopened, 'lock', { headers: OWNER_PRO });
    check('a room nobody has opened cannot be locked → 404', early.status === 404 && early.body.code === 'room_not_found');
    check('…and is not created by the attempt', (await exportRoom(unopened)).body.initialized === false);
  });

  await section('Owner endpoints: guards', async () => {
    check('foreign Origin → 403', (await roomApi(room, 'lock', { headers: OWNER_PRO, origin: 'https://evil.example' })).status === 403);
    check('ticket from a foreign Origin → 403', (await roomApi(room, 'ticket', { origin: 'https://evil.example', body: {} })).status === 403);
    check('GET on an action → 405', (await roomApi(room, 'lock', { headers: OWNER_PRO, method: 'GET' })).status === 405);
    check('invalid room id → 400', (await roomApi('a!b', 'lock', { headers: OWNER_PRO })).status === 400);
    const res = await fetch(`${BASE}/api/rooms/${room}/ticket`, { method: 'POST', headers: { Origin: ORIGIN } });
    check('responses are never cached and carry the security headers', res.headers.get('cache-control') === 'no-store' && res.headers.get('x-content-type-options') === 'nosniff');
  });
}

// ---------------------------------------------------------------------------------------------
// Variant voting (plan A3.3): votes are frames recorded by the room, not document writes.

const wpt = (id, lng, lat) => ({ id, lng, lat, modeFromPrev: 'trail' });

function setMainRoute(doc, waypoints) {
  const order = doc.getArray('waypointOrder');
  const byId = doc.getMap('waypointsById');
  for (const id of order.toArray()) byId.delete(id);
  order.delete(0, order.length);
  for (const wp of waypoints) byId.set(wp.id, wp);
  if (waypoints.length > 0) order.push(waypoints.map((wp) => wp.id));
}

function putVariant(doc, id, waypoints) {
  doc.getMap('variants').set(id, { id, name: id, color: '#2563EB', authorId: 'usr_e2e1', authorName: 'E2E', createdAt: Date.now(), waypoints });
}

/** The same single transaction the app's "Adopt" makes: Main replaced by the variant, variant deleted. */
function adoptVariant(doc, id) {
  doc.transact(() => {
    const variant = doc.getMap('variants').get(id);
    setMainRoute(doc, variant.waypoints.map((wp, i) => wpt(`wp_${id}_${i}`, wp.lng, wp.lat)));
    doc.getMap('variants').delete(id);
  });
}

const tallyString = (tallies) => JSON.stringify(Object.entries(tallies ?? {}).sort(([a], [b]) => a.localeCompare(b)));
const sees = (client, tallies, mine) =>
  client.votes !== null &&
  client.votes.enabled === true &&
  tallyString(client.votes.tallies) === tallyString(tallies) &&
  (mine === undefined || JSON.stringify([...client.votes.mine].sort()) === JSON.stringify([...mine].sort()));
const setVoting = (roomId, headers, body) => roomApi(roomId, 'voting', { headers, body });
const serverVoting = async (roomId) => (await exportRoom(roomId)).body.voting;

async function phaseVoting(persistDir) {
  const room = rid('vote');
  const creatorSecret = newSecret();
  let owner, alice, viewer;

  await section('Voting mode: off by default, and who may turn it on (unowned room)', async () => {
    owner = await join(room, { headers: OWNER_PRO, creatorSecret });
    alice = await join(room, { uid: 'usr_alice' });
    check('every socket is told the voting state right after hello', owner.frames[0]?.message?.kind === 'hello' && owner.frames[1]?.type === 'votes' && alice.frames[1]?.type === 'votes');
    check('a new room has voting off and shows no tallies', owner.votes.enabled === false && tallyString(owner.votes.tallies) === '[]' && owner.votes.mine.length === 0);

    setMainRoute(owner.doc, [wpt('wp_m1', 115.8, -31.9), wpt('wp_m2', 115.9, -31.95)]);
    putVariant(owner.doc, 'var_a', [wpt('wp_a1', 1, 1), wpt('wp_a2', 2, 2)]);
    putVariant(owner.doc, 'var_b', [wpt('wp_b1', 5, 5), wpt('wp_b2', 6, 6)]);
    putVariant(owner.doc, 'var_c', [wpt('wp_c1', 7, 7), wpt('wp_c2', 8, 8)]);
    await waitFor(() => alice.doc.getMap('variants').size === 3, 'variants synced');

    alice.errors.length = 0;
    alice.sendVote('var_a', true);
    await waitFor(() => alice.errors.some((e) => e.code === P.ERROR_VOTE_DISABLED), 'vote_disabled');
    check('a vote while voting is off is refused (vote_disabled) and nothing is stored', tallyString((await serverVoting(room)).tallies) === '[]');

    check('no sign-in → 401', (await setVoting(room, {}, { enabled: true })).status === 401);
    const outsider = await setVoting(room, RIVAL_PRO, { enabled: true });
    check('a Pro user who is not in the room cannot turn voting on → 403 not_in_room', outsider.status === 403 && outsider.body.code === 'not_in_room', JSON.stringify(outsider));
    const impostor = await join(room, { uid: RIVAL_ID });
    check('…and an anonymous socket declaring that user\'s id does not put them "in the room"', (await setVoting(room, RIVAL_PRO, { enabled: true })).body?.code === 'not_in_room');
    impostor.close();

    const rival = await join(room, { headers: RIVAL_PRO });
    const free = await setVoting(room, RIVAL_FREE, { enabled: true });
    check('a free user in the room cannot turn voting on → 402 pro_required', free.status === 402 && free.body.code === 'pro_required' && (await serverVoting(room)).enabled === false);
    const before = alice.voteFrames;
    const on = await setVoting(room, RIVAL_PRO, { enabled: true });
    check('a signed-in Pro user in the room turns voting on', on.status === 200 && on.body.enabled === true, JSON.stringify(on));
    await waitFor(() => alice.votes.enabled && owner.votes.enabled && rival.votes.enabled, 'voting on reaches sockets');
    check('everyone connected hears it live, without reconnecting', alice.voteFrames === before + 1 && alice.ws.readyState === WebSocket.OPEN);

    check('the organizer, lapsed to free, can still turn voting off', (await setVoting(room, RIVAL_FREE, { enabled: false })).body?.enabled === false);
    await waitFor(() => alice.votes.enabled === false, 'voting off reaches sockets');
    check('…but not back on → 402', (await setVoting(room, RIVAL_FREE, { enabled: true })).status === 402 && alice.votes.enabled === false);
    check('another free user cannot turn it off or clear it', (await setVoting(room, RIVAL_PRO, { enabled: true })).status === 200 && (await setVoting(room, OWNER_FREE, { enabled: false })).status === 402 && (await setVoting(room, OWNER_FREE, { clear: true })).status === 402);
    rival.close();
  });

  await section('Voting mode: owned room, only the owner toggles', async () => {
    const locked = await roomApi(room, 'lock', { headers: OWNER_PRO, body: { creatorSecret } });
    check('the creator claims and locks the room', locked.status === 200 && locked.body.claimed === true && locked.body.locked === true);
    await waitFor(() => alice.role === 'view', 'alice downgraded');
    const rival = await join(room, { headers: RIVAL_PRO });
    const attempts = await Promise.all([{ enabled: false }, { enabled: true }, { clear: true }].map((body) => setVoting(room, RIVAL_PRO, body)));
    check('a non-owner Pro user in an owned room cannot enable, disable or clear → 403 not_owner', attempts.every((r) => r.status === 403 && r.body.code === 'not_owner'), JSON.stringify(attempts.map((r) => r.status)));
    check('…and voting stayed on', (await serverVoting(room)).enabled === true && alice.votes.enabled === true);
    check('a lapsed owner can turn voting off', (await setVoting(room, OWNER_FREE, { enabled: false })).body?.enabled === false);
    const relapse = await setVoting(room, OWNER_FREE, { enabled: true });
    check('…but not on → 402', relapse.status === 402 && relapse.body.code === 'pro_required');
    check('the Pro owner turns it on', (await setVoting(room, OWNER_PRO, { enabled: true })).body?.enabled === true);
    await waitFor(() => alice.votes.enabled === true && owner.votes.enabled === true, 'voting on again');
    rival.close();
  });

  await section('A viewer in a locked room can vote and still cannot write', async () => {
    viewer = await join(room, { uid: 'usr_viewer1' });
    check('the guest is view-only and sees voting on', viewer.hello.role === 'view' && viewer.hello.locked === true && viewer.votes.enabled === true && viewer.gotServerStep1 === false);

    viewer.sendVote('var_a', true);
    await waitFor(() => sees(owner, { var_a: 1 }, []) && sees(alice, { var_a: 1 }, []) && sees(viewer, { var_a: 1 }, ['var_a']), 'viewer vote fan-out');
    check('a viewer\'s vote is recorded and every socket gets the tally', true);
    check('each socket is told only its own votes', viewer.votes.mine.join() === 'var_a' && owner.votes.mine.length === 0 && alice.votes.mine.length === 0);

    const serverBefore = JSON.stringify((await exportRoom(room)).body.doc);
    viewer.errors.length = 0;
    rawWrite(viewer, 'title', 'Viewer write');
    viewer.ws.send(P.encodeSyncFrame(P.SYNC_STEP2, Y.encodeStateAsUpdate(viewer.doc)));
    await waitFor(() => viewer.errors.filter((e) => e.code === P.ERROR_READ_ONLY).length === 2, 'read_only x2');
    await sleep(200);
    check('the same socket\'s Update and SyncStep2 are still dropped (read_only)', JSON.stringify((await exportRoom(room)).body.doc) === serverBefore && owner.meta.get('title') !== 'Viewer write');
    check('votes are nowhere in the document', !JSON.stringify((await exportRoom(room)).body.doc).includes('usr_viewer1') && owner.doc.share.has('votes') === false);

    const frames = viewer.voteFrames;
    viewer.sendVote('var_a', true);
    await waitFor(() => viewer.voteFrames === frames + 1, 'idempotent ack');
    check('voting twice for the same option is still one vote (and is acknowledged)', sees(viewer, { var_a: 1 }, ['var_a']) && tallyString((await serverVoting(room)).tallies) === tallyString({ var_a: 1 }));
    viewer.sendVote('var_a', false);
    await waitFor(() => sees(owner, {}, []) && sees(viewer, {}, []), 'withdrawn');
    check('a vote can be withdrawn', true);
    viewer.sendVote('var_a', true);
    viewer.sendVote('main', true);
    alice.sendVote('main', true);
    owner.sendVote('var_a', true);
    owner.sendVote('var_b', true);
    await waitFor(() => sees(owner, { main: 2, var_a: 2, var_b: 1 }, ['var_a', 'var_b']) && sees(viewer, { main: 2, var_a: 2, var_b: 1 }, ['main', 'var_a']) && sees(alice, { main: 2, var_a: 2, var_b: 1 }, ['main']), 'mixed votes');
    check('Main is votable; a voter may back several options; signed-in and anonymous votes add up', true);

    viewer.errors.length = 0;
    viewer.sendVote('var_nope', true);
    await waitFor(() => viewer.errors.some((e) => e.code === P.ERROR_VOTE_UNKNOWN_VARIANT), 'unknown variant');
    check('a vote for a variant that does not exist is refused', sees(viewer, { main: 2, var_a: 2, var_b: 1 }));
    viewer.ws.send(P.encodeVotesFrame({ enabled: true, tallies: { main: 99 }, mine: [] }));
    await sleep(200);
    check('a client cannot push tallies upstream (server-only frame is dropped)', tallyString((await serverVoting(room)).tallies) === tallyString({ main: 2, var_a: 2, var_b: 1 }) && sees(owner, { main: 2, var_a: 2, var_b: 1 }));
  });

  await section('Identity: an anonymous socket cannot vote as, or unvote, a signed-in user', async () => {
    const spoof = await join(room, { uid: OWNER_ID });
    check('an anonymous socket declaring the owner\'s id is not shown the owner\'s votes as its own', spoof.issued.signedIn === false && spoof.votes.mine.length === 0 && sees(spoof, { main: 2, var_a: 2, var_b: 1 }));
    const frames = spoof.voteFrames;
    spoof.sendVote('var_a', false);
    spoof.sendVote('var_b', false);
    await waitFor(() => spoof.voteFrames === frames + 2, 'spoof unvote acks');
    check('it cannot withdraw the owner\'s votes', sees(owner, { main: 2, var_a: 2, var_b: 1 }, ['var_a', 'var_b']) && tallyString((await serverVoting(room)).tallies) === tallyString({ main: 2, var_a: 2, var_b: 1 }));
    spoof.sendVote('var_c', true);
    await waitFor(() => sees(spoof, { main: 2, var_a: 2, var_b: 1, var_c: 1 }, ['var_c']), 'spoof own vote');
    check('its own vote is a separate anonymous vote, never the owner\'s', sees(owner, { main: 2, var_a: 2, var_b: 1, var_c: 1 }, ['var_a', 'var_b']));
    const owner2 = await join(room, { headers: OWNER_FREE });
    check('the real owner on a second device sees exactly their own votes', sees(owner2, { main: 2, var_a: 2, var_b: 1, var_c: 1 }, ['var_a', 'var_b']));
    spoof.sendVote('var_c', false);
    await waitFor(() => sees(owner, { main: 2, var_a: 2, var_b: 1 }), 'spoof withdraws');
    const again = await join(room, { uid: 'usr_viewer1' });
    check('an anonymous voter reconnecting under the same id keeps their votes', sees(again, { main: 2, var_a: 2, var_b: 1 }, ['main', 'var_a']));
    for (const c of [spoof, owner2, again]) c.close();
  });

  await section('Rate limit: per socket, a burst of 12 then one every 2 s', async () => {
    const spammer = await join(room, { uid: 'usr_spam01' });
    const base = spammer.voteFrames;
    for (let i = 0; i < 20; i++) spammer.sendVote('var_c', i % 2 === 0);
    await waitFor(() => spammer.voteFrames === base + 20, 'an answer to every vote frame');
    const limited = spammer.errors.filter((e) => e.code === P.ERROR_VOTE_RATE_LIMITED);
    check('20 rapid vote frames: 12 processed, 8 refused with vote_rate_limited', limited.length === 8 && limited.every((e) => e.retryable === true), String(limited.length));
    check('every frame was answered with the current state, and the socket stayed open', spammer.ws.readyState === WebSocket.OPEN && sees(spammer, { main: 2, var_a: 2, var_b: 1 }, []));
    viewer.errors.length = 0;
    const viewerFrames = viewer.voteFrames;
    viewer.sendVote('var_b', true);
    await waitFor(() => sees(viewer, { main: 2, var_a: 2, var_b: 2 }, ['main', 'var_a', 'var_b']), 'other socket unaffected');
    check('another socket is not slowed down by it', viewer.errors.length === 0 && viewer.voteFrames > viewerFrames);
    viewer.sendVote('var_b', false);
    // Two tokens refill in 4 s: exactly enough to vote and withdraw again, and no more.
    await sleep(4300);
    spammer.errors.length = 0;
    spammer.sendVote('var_c', true);
    await waitFor(() => sees(spammer, { main: 2, var_a: 2, var_b: 1, var_c: 1 }, ['var_c']), 'vote after refill');
    spammer.sendVote('var_c', false);
    await waitFor(() => sees(owner, { main: 2, var_a: 2, var_b: 1 }), 'spammer withdraws');
    check('once tokens have refilled (one per 2 s) the socket may vote again', spammer.errors.length === 0);
    const frames = spammer.voteFrames;
    spammer.sendVote('var_c', true);
    await waitFor(() => spammer.voteFrames === frames + 1, 'third vote answered');
    check('…but only as many times as tokens refilled', spammer.errors.some((e) => e.code === P.ERROR_VOTE_RATE_LIMITED) && sees(spammer, { main: 2, var_a: 2, var_b: 1 }, []));
    spammer.close();
  });

  await section('Turning voting off keeps the votes', async () => {
    check('owner turns voting off', (await setVoting(room, OWNER_PRO, { enabled: false })).body?.enabled === false);
    await waitFor(() => viewer.votes.enabled === false && owner.votes.enabled === false, 'off reaches sockets');
    check('clients are shown nothing while it is off', tallyString(viewer.votes.tallies) === '[]' && viewer.votes.mine.length === 0);
    const stored = await serverVoting(room);
    check('…but the room still holds every vote', stored.enabled === false && tallyString(stored.tallies) === tallyString({ main: 2, var_a: 2, var_b: 1 }), JSON.stringify(stored));
    viewer.errors.length = 0;
    viewer.sendVote('var_c', true);
    await waitFor(() => viewer.errors.some((e) => e.code === P.ERROR_VOTE_DISABLED), 'vote while off');
    check('votes cast while it is off are refused', tallyString((await serverVoting(room)).tallies) === tallyString({ main: 2, var_a: 2, var_b: 1 }));
    check('owner turns it back on', (await setVoting(room, OWNER_PRO, { enabled: true })).body?.enabled === true);
    await waitFor(() => sees(viewer, { main: 2, var_a: 2, var_b: 1 }, ['main', 'var_a']) && sees(owner, { main: 2, var_a: 2, var_b: 1 }, ['var_a', 'var_b']), 'tallies return');
    check('the tallies and everyone\'s own votes come back', true);
  });

  if (!QUICK) {
    await section('Hibernation: voting state survives eviction, and voting does not keep the room awake', async () => {
      const before = (await exportRoom(room)).body;
      const framesBefore = viewer.voteFrames;
      console.log('  …idling 25 s so workerd hibernates the Durable Object');
      await sleep(25_000);
      check('nothing was sent while idle (no periodic wake for votes)', viewer.voteFrames === framesBefore);
      const after = (await exportRoom(room)).body;
      check('the object was evicted and re-constructed', after.instanceStartedAt !== before.instanceStartedAt);
      check('sockets survived', after.connections === before.connections && viewer.ws.readyState === WebSocket.OPEN);
      check('voting is still on with the same tallies', after.voting.enabled === true && tallyString(after.voting.tallies) === tallyString({ main: 2, var_a: 2, var_b: 1 }), JSON.stringify(after.voting));
      viewer.sendVote('main', false);
      await waitFor(() => sees(viewer, { main: 1, var_a: 2, var_b: 1 }, ['var_a']) && sees(owner, { main: 1, var_a: 2, var_b: 1 }, ['var_a', 'var_b']), 'vote after wake');
      check('a hibernated viewer socket still votes as itself after the wake (identity from the attachment)', true);
      viewer.errors.length = 0;
      rawWrite(viewer, 'title', 'Viewer after wake');
      await waitFor(() => viewer.errors.some((e) => e.code === P.ERROR_READ_ONLY), 'read-only after wake');
      check('…and is still read-only', true);
      viewer.sendVote('main', true);
      await waitFor(() => sees(owner, { main: 2, var_a: 2, var_b: 1 }), 'restore main vote');
      const late = await join(room, { uid: 'usr_late01' });
      check('a joiner after the wake gets voting on and the tallies', sees(late, { main: 2, var_a: 2, var_b: 1 }, []));
      late.close();
    });
  }

  await section('Restart: voting mode and votes reload from SQLite', async () => {
    for (const c of [owner, alice, viewer]) c.close();
    await sleep(300);
    await stopWorker();
    await startWorker(persistDir, ACCESS_VARS);
    const stored = await serverVoting(room);
    check('voting is still on with the same tallies', stored.enabled === true && tallyString(stored.tallies) === tallyString({ main: 2, var_a: 2, var_b: 1 }), JSON.stringify(stored));
    owner = await join(room, { headers: OWNER_PRO });
    alice = await join(room, { uid: 'usr_alice' });
    viewer = await join(room, { uid: 'usr_viewer1' });
    check('each identity gets its own votes back', sees(owner, { main: 2, var_a: 2, var_b: 1 }, ['var_a', 'var_b']) && sees(alice, { main: 2, var_a: 2, var_b: 1 }, ['main']) && sees(viewer, { main: 2, var_a: 2, var_b: 1 }, ['main', 'var_a']));
    check('the rival still cannot toggle voting', (await setVoting(room, RIVAL_PRO, { enabled: false })).status === 403);
  });

  await section('Adopt and delete: votes follow the document', async () => {
    // Deleting an option discards its votes.
    owner.doc.getMap('variants').delete('var_b');
    await waitFor(() => sees(viewer, { main: 2, var_a: 2 }, ['main', 'var_a']) && sees(owner, { main: 2, var_a: 2 }, ['var_a']), 'delete prunes');
    check('deleting a variant discards its votes for everyone, live', tallyString((await serverVoting(room)).tallies) === tallyString({ main: 2, var_a: 2 }));

    // A viewer cannot fake an adopt: its document writes are dropped, so nothing resets.
    viewer.errors.length = 0;
    const forged = new Y.Doc();
    Y.applyUpdate(forged, Y.encodeStateAsUpdate(viewer.doc));
    const sv = Y.encodeStateVector(forged);
    adoptVariant(forged, 'var_a');
    viewer.ws.send(P.encodeSyncFrame(P.SYNC_UPDATE, Y.encodeStateAsUpdate(forged, sv)));
    await waitFor(() => viewer.errors.some((e) => e.code === P.ERROR_READ_ONLY), 'forged adopt refused');
    await sleep(200);
    check('a viewer sending an adopt-shaped update changes neither the route nor any tally', tallyString((await serverVoting(room)).tallies) === tallyString({ main: 2, var_a: 2 }) && (await exportRoom(room)).body.doc.variants.var_a !== undefined);

    owner.sendVote('var_c', true);
    await waitFor(() => sees(owner, { main: 2, var_a: 2, var_c: 1 }), 'vote for var_c');
    adoptVariant(owner.doc, 'var_a');
    await waitFor(() => sees(viewer, { var_c: 1 }, []) && sees(owner, { var_c: 1 }, ['var_c']) && sees(alice, { var_c: 1 }, []), 'adopt resets');
    const doc = (await exportRoom(room)).body.doc;
    check('adopt: the variant became Main and is gone', doc.variants.var_a === undefined && doc.waypointOrder.length === 2 && doc.waypointsById[doc.waypointOrder[0]].lng === 1);
    check('adopt: the adopted variant\'s votes are discarded AND Main\'s tally resets; other options keep theirs', tallyString((await serverVoting(room)).tallies) === tallyString({ var_c: 1 }));
    viewer.sendVote('main', true);
    await waitFor(() => sees(owner, { main: 1, var_c: 1 }), 'vote for the new Main');
    check('people can vote for the new Main afterwards', true);
    viewer.errors.length = 0;
    viewer.sendVote('var_a', true);
    await waitFor(() => viewer.errors.some((e) => e.code === P.ERROR_VOTE_UNKNOWN_VARIANT), 'adopted id is gone');
    check('the adopted variant can no longer be voted for', sees(viewer, { main: 1, var_c: 1 }));
  });

  await section('Clear votes, and endpoint guards', async () => {
    check('a non-owner cannot clear → 403', (await setVoting(room, RIVAL_PRO, { clear: true })).status === 403);
    const cleared = await setVoting(room, OWNER_FREE, { clear: true });
    check('the (lapsed) owner clears the votes', cleared.status === 200 && cleared.body.cleared === 2 && cleared.body.enabled === true, JSON.stringify(cleared.body));
    await waitFor(() => sees(viewer, {}, []) && sees(owner, {}, []), 'clear reaches sockets');
    check('everyone starts again from zero, live; voting stays on', tallyString((await serverVoting(room)).tallies) === '[]');

    check('foreign Origin → 403', (await roomApi(room, 'voting', { headers: OWNER_PRO, body: { enabled: false }, origin: 'https://evil.example' })).status === 403);
    check('GET → 405', (await roomApi(room, 'voting', { headers: OWNER_PRO, method: 'GET' })).status === 405);
    const bad = await Promise.all([{}, { enabled: 'yes' }, { enabled: true, clear: true }, { clear: false }].map((body) => setVoting(room, OWNER_PRO, body)));
    check('malformed bodies → 400', bad.every((r) => r.status === 400), JSON.stringify(bad.map((r) => r.status)));
    const unopened = rid('vote-none');
    const early = await setVoting(unopened, OWNER_PRO, { enabled: true });
    check('a room nobody has opened → 404, and is not created by the attempt', early.status === 404 && early.body.code === 'room_not_found' && (await exportRoom(unopened)).body.initialized === false);
    check('voting is still on after all of that', (await serverVoting(room)).enabled === true);
    for (const c of [owner, alice, viewer]) c.close();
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
    await phaseAccess(persistDir);
    await phaseVoting(persistDir);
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
