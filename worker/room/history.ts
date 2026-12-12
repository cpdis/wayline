/**
 * Route edit history, kept in the room's own SQLite next to the document (persistence.ts).
 *
 *   route_versions   one row per version: when, who, a summary, and the gzipped snapshot
 *   history_state    the open edit session: when it started, when it last wrote, who wrote
 *
 * The room calls `noteWrite` for every applied update and takes a version once the session has
 * been quiet for IDLE_MS (or has run MAX_SESSION_MS). A version is skipped when the route is the
 * same as the latest one, so cursor traffic and cache churn never make versions. The first write
 * a room ever sees records a `baseline` of the route as it was before that write.
 */
import type { RoomStorageLike, SqlLike } from './persistence';
import {
  isRouteVersionSnapshot,
  snapshotFingerprint,
  summarizeVersion,
  type RouteVersionAuthor,
  type RouteVersionInfo,
  type RouteVersionKind,
  type RouteVersionSnapshot,
} from '../../shared/routeHistory';

export const HISTORY_IDLE_MS = 2 * 60_000;
export const HISTORY_MAX_SESSION_MS = 10 * 60_000;
/** Pending-session bookkeeping is rewritten at most this often unless a new author appears. */
const PENDING_FLUSH_MS = 20_000;
const MAX_AUTHORS = 12;

const DAY = 86_400_000;
export const RETENTION = {
  keepAllMs: 7 * DAY,
  dailyUntilMs: 90 * DAY,
  maxVersions: 200,
} as const;

export interface PendingSession {
  firstAt: number;
  lastAt: number;
  authors: RouteVersionAuthor[];
}

interface VersionRow {
  id: number;
  created_at: number;
  kind: string;
  authors: string;
  summary: string;
  restored_from: number | null;
}

const KINDS: readonly RouteVersionKind[] = ['auto', 'baseline', 'before-restore', 'restore'];

function parseJson<T>(text: unknown, fallback: T): T {
  if (typeof text !== 'string') return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error('Expected a BLOB column');
}

async function pipeThrough(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Response(new Blob([bytes]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}

export async function encodeSnapshot(snapshot: RouteVersionSnapshot): Promise<Uint8Array> {
  return pipeThrough(new TextEncoder().encode(JSON.stringify(snapshot)), new CompressionStream('gzip'));
}

export async function decodeSnapshot(bytes: Uint8Array): Promise<RouteVersionSnapshot | null> {
  try {
    const text = new TextDecoder().decode(await pipeThrough(bytes, new DecompressionStream('gzip')));
    const parsed: unknown = JSON.parse(text);
    return isRouteVersionSnapshot(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Which versions to delete: everything from the last `keepAllMs` stays; older ones keep the
 * newest per day until `dailyUntilMs`, then the newest per week; restores and the versions taken
 * just before them are never thinned; the oldest beyond `maxVersions` go last of all.
 */
export function versionsToPrune(
  rows: { id: number; createdAt: number; kind: RouteVersionKind }[],
  now: number,
  retention: { keepAllMs: number; dailyUntilMs: number; maxVersions: number } = RETENTION
): number[] {
  const newestFirst = [...rows].sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);
  const drop = new Set<number>();
  const seenBuckets = new Set<string>();
  for (const row of newestFirst) {
    const age = now - row.createdAt;
    if (age < retention.keepAllMs) continue;
    if (row.kind === 'restore' || row.kind === 'before-restore') continue;
    const bucket =
      age < retention.dailyUntilMs
        ? `d${Math.floor(row.createdAt / DAY)}`
        : `w${Math.floor(row.createdAt / (7 * DAY))}`;
    if (seenBuckets.has(bucket)) drop.add(row.id);
    else seenBuckets.add(bucket);
  }
  const kept = newestFirst.filter((row) => !drop.has(row.id));
  for (const row of kept.slice(retention.maxVersions)) drop.add(row.id);
  return [...drop];
}

export class RouteHistory {
  private readonly storage: RoomStorageLike;
  private schemaReady = false;
  private pending: PendingSession | null | undefined;
  private lastFlushedAt = 0;
  private hasVersions: boolean | undefined;

  constructor(storage: RoomStorageLike) {
    this.storage = storage;
  }

  private get sql(): SqlLike {
    if (!this.schemaReady) {
      const { sql } = this.storage;
      sql.exec(
        `CREATE TABLE IF NOT EXISTS route_versions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          created_at INTEGER NOT NULL,
          kind TEXT NOT NULL,
          authors TEXT NOT NULL,
          summary TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          restored_from INTEGER,
          snapshot BLOB NOT NULL
        )`
      );
      sql.exec('CREATE TABLE IF NOT EXISTS history_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      this.schemaReady = true;
    }
    return this.storage.sql;
  }

  /** True once any version exists (cached; a room only ever goes from none to some). */
  hasAnyVersion(): boolean {
    if (this.hasVersions === undefined) {
      this.hasVersions = this.sql.exec('SELECT id FROM route_versions LIMIT 1').toArray().length > 0;
    }
    return this.hasVersions;
  }

  getPending(): PendingSession | null {
    if (this.pending === undefined) {
      const row = this.sql.exec("SELECT value FROM history_state WHERE key = 'pending'").toArray()[0];
      this.pending = row ? parseJson<PendingSession | null>(row.value, null) : null;
    }
    return this.pending;
  }

  private writePending(pending: PendingSession | null, now: number): void {
    this.pending = pending;
    this.lastFlushedAt = now;
    if (pending) {
      this.sql.exec(
        "INSERT INTO history_state (key, value) VALUES ('pending', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        JSON.stringify(pending)
      );
    } else {
      this.sql.exec("DELETE FROM history_state WHERE key = 'pending'");
    }
  }

  /**
   * Records that `author` changed the document. Returns true when this opened a new session, so
   * the caller knows to schedule the alarm.
   */
  noteWrite(author: RouteVersionAuthor, now: number): boolean {
    const current = this.getPending();
    if (!current) {
      this.writePending({ firstAt: now, lastAt: now, authors: [author] }, now);
      return true;
    }
    const index = current.authors.findIndex((a) => a.userId === author.userId);
    let authors = current.authors;
    let newAuthor = false;
    if (index === -1) {
      if (authors.length < MAX_AUTHORS) {
        authors = [...authors, author];
        newAuthor = true;
      }
    } else if (authors[index]?.name !== author.name && author.name) {
      // A guest renamed themselves mid-session: keep the latest name.
      authors = authors.map((a, i) => (i === index ? author : a));
      newAuthor = true;
    }
    const next: PendingSession = { firstAt: current.firstAt, lastAt: now, authors };
    if (newAuthor || now - this.lastFlushedAt >= PENDING_FLUSH_MS) this.writePending(next, now);
    else this.pending = next;
    return false;
  }

  /** When the open session should be closed, or null when there is none. */
  dueAt(): number | null {
    const pending = this.getPending();
    if (!pending) return null;
    return Math.min(pending.lastAt + HISTORY_IDLE_MS, pending.firstAt + HISTORY_MAX_SESSION_MS);
  }

  /** Marks the next closed session as a restore of version `id` (POST before-restore). */
  setRestoreIntent(id: number, now: number): void {
    this.sql.exec(
      "INSERT INTO history_state (key, value) VALUES ('restore', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      JSON.stringify({ id, at: now })
    );
  }

  /** The restored version id when a restore was announced in the last 10 minutes; clears it. */
  takeRestoreIntent(now: number): number | null {
    const row = this.sql.exec("SELECT value FROM history_state WHERE key = 'restore'").toArray()[0];
    if (!row) return null;
    this.sql.exec("DELETE FROM history_state WHERE key = 'restore'");
    const intent = parseJson<{ id?: unknown; at?: unknown } | null>(row.value, null);
    if (!intent || typeof intent.id !== 'number' || typeof intent.at !== 'number') return null;
    return now - intent.at <= HISTORY_MAX_SESSION_MS ? intent.id : null;
  }

  clearPending(now: number): void {
    this.writePending(null, now);
  }

  private latestRow(): { id: number; fingerprint: string; snapshot: Uint8Array } | null {
    const row = this.sql
      .exec('SELECT id, fingerprint, snapshot FROM route_versions ORDER BY id DESC LIMIT 1')
      .toArray()[0];
    if (!row) return null;
    return { id: Number(row.id), fingerprint: String(row.fingerprint), snapshot: toBytes(row.snapshot) };
  }

  /**
   * Stores `snapshot` as a version unless it matches the latest one. The caller builds the
   * snapshot synchronously from the live document, so it is the state at the moment of the call.
   */
  async record(
    snapshot: RouteVersionSnapshot,
    kind: RouteVersionKind,
    authors: RouteVersionAuthor[],
    now: number,
    restoredFrom: number | null = null
  ): Promise<RouteVersionInfo | null> {
    const fingerprint = snapshotFingerprint(snapshot);
    const latest = this.latestRow();
    if (latest && latest.fingerprint === fingerprint && kind !== 'restore') return null;
    const previous = latest ? await readSnapshotBytes(latest.snapshot) : null;
    const summary = summarizeVersion(snapshot, previous);
    const encoded = await encodeSnapshot(snapshot);
    // Re-checked after the awaits: another record may have landed the same state meanwhile.
    const newest = this.latestRow();
    if (newest && newest.id !== latest?.id && newest.fingerprint === fingerprint && kind !== 'restore') {
      return null;
    }
    const row = this.sql
      .exec(
        `INSERT INTO route_versions (created_at, kind, authors, summary, fingerprint, restored_from, snapshot)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        now,
        kind,
        JSON.stringify(authors),
        JSON.stringify(summary),
        fingerprint,
        restoredFrom,
        encoded
      )
      .toArray()[0];
    this.hasVersions = true;
    this.prune(now);
    return { id: Number(row?.id), createdAt: now, kind, authors, summary, restoredFrom };
  }

  /** Synchronous baseline for a room's first-ever write, taken before the write is applied. */
  recordBaselineSync(snapshot: RouteVersionSnapshot, now: number): void {
    // Stored uncompressed (gzip is async here); readSnapshotBytes handles both encodings.
    const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
    this.sql.exec(
      `INSERT INTO route_versions (created_at, kind, authors, summary, fingerprint, restored_from, snapshot)
       VALUES (?, 'baseline', '[]', ?, ?, NULL, ?)`,
      now,
      JSON.stringify(summarizeVersion(snapshot, null)),
      snapshotFingerprint(snapshot),
      bytes
    );
    this.hasVersions = true;
  }

  list(limit = RETENTION.maxVersions): RouteVersionInfo[] {
    return this.sql
      .exec(
        'SELECT id, created_at, kind, authors, summary, restored_from FROM route_versions ORDER BY id DESC LIMIT ?',
        limit
      )
      .toArray()
      .map((raw) => rowToInfo(raw as unknown as VersionRow));
  }

  async get(id: number): Promise<{ info: RouteVersionInfo; snapshot: RouteVersionSnapshot } | null> {
    const row = this.sql
      .exec(
        'SELECT id, created_at, kind, authors, summary, restored_from, snapshot FROM route_versions WHERE id = ?',
        id
      )
      .toArray()[0];
    if (!row) return null;
    const snapshot = await readSnapshotBytes(toBytes(row.snapshot));
    return snapshot ? { info: rowToInfo(row as unknown as VersionRow), snapshot } : null;
  }

  private prune(now: number): void {
    const rows = this.sql
      .exec('SELECT id, created_at, kind FROM route_versions')
      .toArray()
      .map((r) => ({ id: Number(r.id), createdAt: Number(r.created_at), kind: String(r.kind) as RouteVersionKind }));
    const drop = versionsToPrune(rows, now);
    for (const id of drop) this.sql.exec('DELETE FROM route_versions WHERE id = ?', id);
  }
}

function rowToInfo(row: VersionRow): RouteVersionInfo {
  const kind = KINDS.includes(row.kind as RouteVersionKind) ? (row.kind as RouteVersionKind) : 'auto';
  return {
    id: Number(row.id),
    createdAt: Number(row.created_at),
    kind,
    authors: parseJson<RouteVersionAuthor[]>(row.authors, []),
    summary: parseJson(row.summary, null) as unknown as RouteVersionInfo['summary'],
    restoredFrom: row.restored_from === null || row.restored_from === undefined ? null : Number(row.restored_from),
  };
}

/** Gzipped snapshots start with 0x1f 0x8b; the baseline is stored as plain JSON. */
async function readSnapshotBytes(bytes: Uint8Array): Promise<RouteVersionSnapshot | null> {
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return decodeSnapshot(bytes);
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return isRouteVersionSnapshot(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
