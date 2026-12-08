#!/usr/bin/env node
/**
 * One-off bulk import of Liveblocks rooms into Wayline's Durable Objects.
 *
 *   LIVEBLOCKS_SECRET_KEY=sk_… WAYLINE_ORIGIN=https://wayline.run ADMIN_TOKEN=… \
 *     node scripts/migrate-liveblocks.mjs [--dry-run] [--concurrency 4] [--room <roomId>]
 *
 * Pages through every Liveblocks room, and for each `wayline:<roomId>` room POSTs its Storage to
 * `/api/admin/rooms/<roomId>/import`. The Worker seeds a room only if it is uninitialised, so the
 * script is safe to re-run: rooms that already exist on Cloudflare are reported as skipped and are
 * never overwritten. Dry-run before cutover; run for real only AFTER the DNS switch,
 * because an imported room is frozen at that moment and never re-imported.
 *
 * --dry-run fetches and counts everything but imports nothing (WAYLINE_ORIGIN / ADMIN_TOKEN are
 * then optional; when given, it also reports which rooms already exist on Cloudflare).
 */

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const DRY_RUN = flag('--dry-run');
const ONLY_ROOM = option('--room');
const CONCURRENCY = Math.max(1, Math.min(16, Number(option('--concurrency') ?? 4) || 4));
// Overridable only so the script can be tested against a local fake.
const LIVEBLOCKS_API = (process.env.LIVEBLOCKS_API_BASE || 'https://api.liveblocks.io').replace(/\/+$/, '');
const LIVEBLOCKS_SECRET_KEY = process.env.LIVEBLOCKS_SECRET_KEY?.trim() ?? '';
const WAYLINE_ORIGIN = (process.env.WAYLINE_ORIGIN ?? '').trim().replace(/\/+$/, '');
const ADMIN_TOKEN = process.env.ADMIN_TOKEN?.trim() ?? '';

const ROOM_PREFIX = 'wayline:';
const ROOM_ID_PATTERN = /^[a-zA-Z0-9_-]{4,64}$/;
const MAX_ATTEMPTS = 4;

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(2);
}

if (flag('--help') || flag('-h')) {
  console.log(
    'Usage: LIVEBLOCKS_SECRET_KEY=… WAYLINE_ORIGIN=… ADMIN_TOKEN=… node scripts/migrate-liveblocks.mjs [--dry-run] [--concurrency N] [--room <roomId>]'
  );
  process.exit(0);
}
if (!LIVEBLOCKS_SECRET_KEY) fail('LIVEBLOCKS_SECRET_KEY is required');
if (!DRY_RUN && !WAYLINE_ORIGIN) fail('WAYLINE_ORIGIN is required (e.g. https://wayline.run)');
if (!DRY_RUN && !ADMIN_TOKEN) fail('ADMIN_TOKEN is required');
if (WAYLINE_ORIGIN && !/^https?:\/\//.test(WAYLINE_ORIGIN)) fail('WAYLINE_ORIGIN must start with http:// or https://');
const CAN_REACH_WAYLINE = Boolean(WAYLINE_ORIGIN && ADMIN_TOKEN);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** fetch with retries on network errors, 429 and 5xx. Returns the final Response. */
async function fetchWithRetry(url, init, label) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
      if (res.status !== 429 && res.status < 500) return res;
      lastError = new Error(`${label}: HTTP ${res.status}`);
      if (attempt === MAX_ATTEMPTS) return res;
      const retryAfter = Number(res.headers.get('retry-after'));
      await res.arrayBuffer().catch(() => {});
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 30) * 1000 : 500 * 2 ** attempt);
    } catch (err) {
      lastError = err;
      if (attempt === MAX_ATTEMPTS) break;
      await sleep(500 * 2 ** attempt);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`${label}: request failed`);
}

const liveblocksHeaders = { Authorization: `Bearer ${LIVEBLOCKS_SECRET_KEY}` };
const adminHeaders = { Authorization: `Bearer ${ADMIN_TOKEN}` };

/** Yields every Liveblocks room id, following `nextCursor` until exhausted. */
async function* listLiveblocksRoomIds() {
  let cursor;
  for (;;) {
    const url = new URL(`${LIVEBLOCKS_API}/v2/rooms`);
    url.searchParams.set('limit', '100');
    if (cursor) url.searchParams.set('startingAfter', cursor);
    const res = await fetchWithRetry(url, { headers: liveblocksHeaders }, 'list rooms');
    if (!res.ok) throw new Error(`Listing Liveblocks rooms failed: HTTP ${res.status}`);
    const page = await res.json();
    for (const room of Array.isArray(page?.data) ? page.data : []) {
      if (typeof room?.id === 'string') yield room.id;
    }
    cursor = typeof page?.nextCursor === 'string' && page.nextCursor ? page.nextCursor : null;
    if (!cursor) return;
  }
}

function describeStorage(storage) {
  const order = Array.isArray(storage?.waypointOrder) ? storage.waypointOrder.length : 0;
  const count = (value) => (value && typeof value === 'object' ? Object.keys(value).length : 0);
  return `${order} waypoints, ${count(storage?.variants)} variants, ${count(storage?.comments)} comments`;
}

/** Returns { outcome: 'imported' | 'skipped' | 'failed' | 'would-import', detail }. */
async function migrateRoom(liveblocksRoomId) {
  const roomId = liveblocksRoomId.slice(ROOM_PREFIX.length);
  if (!ROOM_ID_PATTERN.test(roomId)) {
    return { outcome: 'skipped', detail: 'room id is not a valid Wayline id' };
  }

  const storageRes = await fetchWithRetry(
    `${LIVEBLOCKS_API}/v2/rooms/${encodeURIComponent(liveblocksRoomId)}/storage?format=json`,
    { headers: liveblocksHeaders },
    'get storage'
  );
  if (storageRes.status === 404) return { outcome: 'skipped', detail: 'no longer exists in Liveblocks' };
  if (!storageRes.ok) return { outcome: 'failed', detail: `Liveblocks storage HTTP ${storageRes.status}` };
  const storage = await storageRes.json();
  if (!storage || typeof storage !== 'object' || Array.isArray(storage)) {
    return { outcome: 'failed', detail: 'unexpected Liveblocks storage shape' };
  }
  const summary = describeStorage(storage);

  if (DRY_RUN) {
    if (!CAN_REACH_WAYLINE) return { outcome: 'would-import', detail: summary };
    const exportRes = await fetchWithRetry(
      `${WAYLINE_ORIGIN}/api/admin/rooms/${roomId}/export`,
      { headers: adminHeaders },
      'export'
    );
    if (!exportRes.ok) return { outcome: 'failed', detail: `Wayline export HTTP ${exportRes.status}` };
    const exported = await exportRes.json();
    return exported?.initialized
      ? { outcome: 'skipped', detail: 'already on Cloudflare' }
      : { outcome: 'would-import', detail: summary };
  }

  const importRes = await fetchWithRetry(
    `${WAYLINE_ORIGIN}/api/admin/rooms/${roomId}/import`,
    {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify(storage),
    },
    'import'
  );
  if (importRes.status === 409) return { outcome: 'skipped', detail: 'already on Cloudflare' };
  if (importRes.status === 404) {
    return { outcome: 'failed', detail: 'admin API returned 404 — is ADMIN_TOKEN set on the Worker?' };
  }
  if (!importRes.ok) return { outcome: 'failed', detail: `Wayline import HTTP ${importRes.status}` };
  return { outcome: 'imported', detail: summary };
}

async function main() {
  console.log(
    `${DRY_RUN ? '[dry run] ' : ''}Liveblocks → ${WAYLINE_ORIGIN || '(no Wayline origin)'} · concurrency ${CONCURRENCY}`
  );

  const tally = { imported: 0, 'would-import': 0, skipped: 0, failed: 0 };
  const failed = [];
  let seen = 0;
  let ignored = 0;

  const record = (roomId, result) => {
    tally[result.outcome] += 1;
    if (result.outcome === 'failed') failed.push(`${roomId}: ${result.detail}`);
    console.log(`  ${result.outcome.padEnd(12)} ${roomId}  (${result.detail})`);
  };

  const run = async (roomId) => {
    try {
      record(roomId, await migrateRoom(roomId));
    } catch (err) {
      record(roomId, { outcome: 'failed', detail: err instanceof Error ? err.message : String(err) });
    }
  };

  if (ONLY_ROOM) {
    seen = 1;
    await run(ONLY_ROOM.startsWith(ROOM_PREFIX) ? ONLY_ROOM : ROOM_PREFIX + ONLY_ROOM);
  } else {
    const inFlight = new Set();
    for await (const roomId of listLiveblocksRoomIds()) {
      seen += 1;
      if (!roomId.startsWith(ROOM_PREFIX)) {
        ignored += 1;
        continue;
      }
      const task = run(roomId).finally(() => inFlight.delete(task));
      inFlight.add(task);
      if (inFlight.size >= CONCURRENCY) await Promise.race(inFlight);
    }
    await Promise.all(inFlight);
  }

  console.log(
    `\nSummary: ${seen} Liveblocks rooms seen, ${ignored} without the "${ROOM_PREFIX}" prefix ignored.` +
      `\n  imported: ${tally.imported}` +
      (DRY_RUN ? `\n  would import: ${tally['would-import']}` : '') +
      `\n  skipped:  ${tally.skipped}` +
      `\n  failed:   ${tally.failed}`
  );
  if (failed.length > 0) {
    console.log('\nFailed rooms (safe to re-run):');
    for (const line of failed) console.log(`  ${line}`);
    process.exit(1);
  }
}

await main();
