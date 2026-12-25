/**
 * SQLite persistence for a room's Y.Doc, written against a minimal storage interface so it
 * runs unchanged on a Durable Object (`ctx.storage`) and under Vitest (`node:sqlite`).
 *
 *   doc_snapshots  the compacted document, split into ≤ 512 KB chunks (a SQLite DO row caps at 2 MB)
 *   doc_updates    incremental Yjs updates since the last snapshot
 *   room_meta      small key/value flags (initialized, migrated_from_liveblocks, …)
 */
import * as Y from 'yjs';
import { isValidRecord, RECORD_ROOTS } from '../../shared/roomRecords';

/** Origin of the room's own repair writes (not a socket, so every client receives them). */
export const REPAIR_ORIGIN = Symbol('room-repair');

export type SqlRow = Record<string, unknown>;

export interface SqlLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): SqlRow[] };
}

export interface RoomStorageLike {
  sql: SqlLike;
  transactionSync<T>(closure: () => T): T;
}

export interface PersistenceLimits {
  snapshotChunkBytes: number;
  compactAfterRows: number;
  compactAfterBytes: number;
  maxDocBytes: number;
}

export const DEFAULT_LIMITS: PersistenceLimits = {
  snapshotChunkBytes: 512 * 1024,
  compactAfterRows: 100,
  compactAfterBytes: 256 * 1024,
  maxDocBytes: 8 * 1024 * 1024,
};

export interface PersistenceStats {
  snapshotBytes: number;
  snapshotChunks: number;
  logRows: number;
  logBytes: number;
}

export function chunkBytes(bytes: Uint8Array, chunkSize: number): Uint8Array[] {
  if (chunkSize <= 0) throw new Error('chunkSize must be positive');
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    chunks.push(bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkSize)));
  }
  return chunks;
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** BLOBs come back as ArrayBuffer on Durable Objects and as Uint8Array from node:sqlite. */
function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error('Expected a BLOB column');
}

export class RoomPersistence {
  private readonly storage: RoomStorageLike;
  private readonly limits: PersistenceLimits;
  private schemaReady = false;
  private stats: PersistenceStats = { snapshotBytes: 0, snapshotChunks: 0, logRows: 0, logBytes: 0 };

  constructor(storage: RoomStorageLike, limits: Partial<PersistenceLimits> = {}) {
    this.storage = storage;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  private get sql(): SqlLike {
    if (!this.schemaReady) {
      const { sql } = this.storage;
      sql.exec(
        'CREATE TABLE IF NOT EXISTS doc_snapshots (id INTEGER PRIMARY KEY, state BLOB NOT NULL, updated_at INTEGER NOT NULL)'
      );
      sql.exec(
        'CREATE TABLE IF NOT EXISTS doc_updates (seq INTEGER PRIMARY KEY AUTOINCREMENT, update_blob BLOB NOT NULL, created_at INTEGER NOT NULL)'
      );
      sql.exec('CREATE TABLE IF NOT EXISTS room_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      this.schemaReady = true;
    }
    return this.storage.sql;
  }

  getMeta(key: string): string | null {
    const row = this.sql.exec('SELECT value FROM room_meta WHERE key = ?', key).toArray()[0];
    return row && typeof row.value === 'string' ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.sql.exec(
      'INSERT INTO room_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key,
      value
    );
  }

  /** Rebuilds the document synchronously (no await) from the snapshot chunks plus the update log. */
  loadDoc(): Y.Doc {
    const doc = new Y.Doc();
    const chunks = this.sql
      .exec('SELECT state FROM doc_snapshots ORDER BY id ASC')
      .toArray()
      .map((row) => toBytes(row.state));
    const snapshot = concatBytes(chunks);
    const updates = this.sql
      .exec('SELECT update_blob FROM doc_updates ORDER BY seq ASC')
      .toArray()
      .map((row) => toBytes(row.update_blob));

    doc.transact(() => {
      if (snapshot.byteLength > 0) Y.applyUpdate(doc, snapshot);
      for (const update of updates) Y.applyUpdate(doc, update);
    }, 'hydrate');

    let logBytes = 0;
    for (const update of updates) logBytes += update.byteLength;
    this.stats = {
      snapshotBytes: snapshot.byteLength,
      snapshotChunks: chunks.length,
      logRows: updates.length,
      logBytes,
    };
    return doc;
  }

  getStats(): PersistenceStats {
    return { ...this.stats };
  }

  /** Upper bound of the persisted size if `incomingBytes` more were appended. */
  wouldExceedDocLimit(incomingBytes: number): boolean {
    return this.stats.snapshotBytes + this.stats.logBytes + incomingBytes > this.limits.maxDocBytes;
  }

  appendUpdate(update: Uint8Array): void {
    this.sql.exec(
      'INSERT INTO doc_updates (update_blob, created_at) VALUES (?, ?)',
      update,
      Date.now()
    );
    this.stats.logRows += 1;
    this.stats.logBytes += update.byteLength;
  }

  shouldCompact(): boolean {
    return (
      this.stats.logRows > this.limits.compactAfterRows ||
      this.stats.logBytes > this.limits.compactAfterBytes
    );
  }

  /** Replaces the snapshot with the full document and truncates the log, atomically. */
  compact(doc: Y.Doc): void {
    const sql = this.sql;
    const state = Y.encodeStateAsUpdate(doc);
    const chunks = chunkBytes(state, this.limits.snapshotChunkBytes);
    const now = Date.now();
    this.storage.transactionSync(() => {
      sql.exec('DELETE FROM doc_snapshots');
      chunks.forEach((chunk, index) => {
        sql.exec(
          'INSERT INTO doc_snapshots (id, state, updated_at) VALUES (?, ?, ?)',
          index,
          chunk,
          now
        );
      });
      sql.exec('DELETE FROM doc_updates');
    });
    this.stats = {
      snapshotBytes: state.byteLength,
      snapshotChunks: chunks.length,
      logRows: 0,
      logBytes: 0,
    };
  }
}

export type ApplyResult = 'applied' | 'too-large' | 'invalid';

/**
 * A hydrated room document whose every change is persisted before `onUpdate` observers
 * (the socket broadcast) hear about it.
 */
export class PersistedRoomDoc {
  readonly doc: Y.Doc;
  readonly persistence: RoomPersistence;
  private readonly listeners = new Set<(update: Uint8Array, origin: unknown) => void>();

  constructor(persistence: RoomPersistence) {
    this.persistence = persistence;
    this.doc = persistence.loadDoc();
    // Define the record roots as maps up front. A root first created by a remote update is a
    // generic type that getMap() later replaces, so the transaction would name a different object.
    for (const root of RECORD_ROOTS) this.doc.getMap(root);
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      persistence.appendUpdate(update);
      if (persistence.shouldCompact()) persistence.compact(this.doc);
      for (const listener of this.listeners) listener(update, origin);
    });
  }

  onUpdate(listener: (update: Uint8Array, origin: unknown) => void): void {
    this.listeners.add(listener);
  }

  /** Applies a remote update unless it would push the room past the document size cap. */
  applyUpdate(update: Uint8Array, origin: unknown): ApplyResult {
    if (this.persistence.wouldExceedDocLimit(update.byteLength)) {
      // The log may be mostly superseded edits: compact once before refusing.
      if (this.persistence.getStats().logRows > 0) this.persistence.compact(this.doc);
      if (this.persistence.wouldExceedDocLimit(update.byteLength)) return 'too-large';
    }
    let transaction: Y.Transaction | null = null;
    const capture = (t: Y.Transaction) => {
      transaction = t;
    };
    this.doc.on('afterTransaction', capture);
    try {
      Y.applyUpdate(this.doc, update, origin);
    } catch {
      this.dropPending();
      return 'invalid';
    } finally {
      this.doc.off('afterTransaction', capture);
    }
    // An update whose dependencies the room has never seen is not integrated: Yjs parks it in
    // pendingStructs/pendingDs and fires no 'update' event, so it would bypass the size cap above
    // (which counts persisted updates) and later be written into the snapshot by compact().
    // Every client syncs through this room, so a legitimate update never depends on state the
    // room lacks: refuse it and drop what was parked.
    if (this.dropPending()) return 'invalid';
    if (transaction) this.removeMalformedRecords(transaction);
    return 'applied';
  }

  /**
   * Deletes records this update wrote in a shape the app cannot read (shared/roomRecords.ts),
   * e.g. a comment without a messages array, which would otherwise crash every participant's
   * client on every load. Only keys the update touched are checked, so stored data is never
   * re-judged. The deletion is an ordinary update: persisted and broadcast to everyone.
   */
  private removeMalformedRecords(transaction: Y.Transaction): void {
    const bad: Array<[Y.Map<unknown>, string]> = [];
    for (const root of RECORD_ROOTS) {
      const map = this.doc.getMap<unknown>(root);
      const keys = (transaction.changed as Map<unknown, Set<string | null>>).get(map);
      if (!keys) continue;
      for (const key of keys) {
        if (key === null) continue;
        const value = map.get(key);
        if (value !== undefined && !isValidRecord(root, value)) bad.push([map, key]);
      }
    }
    if (bad.length === 0) return;
    this.doc.transact(() => {
      for (const [map, key] of bad) map.delete(key);
    }, REPAIR_ORIGIN);
  }

  /** Discards structs and deletes Yjs parked for missing dependencies. True if there were any. */
  private dropPending(): boolean {
    const store = this.doc.store;
    if (store.pendingStructs === null && store.pendingDs === null) return false;
    store.pendingStructs = null;
    store.pendingDs = null;
    return true;
  }

  /** Merges another document in and persists the result as a fresh snapshot. */
  importDoc(source: Y.Doc, origin: unknown): void {
    Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(source), origin);
    this.persistence.compact(this.doc);
  }
}
