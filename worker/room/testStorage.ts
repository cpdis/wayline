import { DatabaseSync } from 'node:sqlite';
import type { RoomStorageLike, SqlRow } from './persistence';

/** Test-only stand-in for a Durable Object's `ctx.storage`, backed by in-memory node:sqlite. */
export class MemoryRoomStorage implements RoomStorageLike {
  readonly db = new DatabaseSync(':memory:');
  failNextTransaction = false;

  readonly sql = {
    exec: (query: string, ...bindings: unknown[]) => {
      const rows = this.db.prepare(query).all(...(bindings as never[])) as SqlRow[];
      return { toArray: () => rows };
    },
  };

  transactionSync<T>(closure: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = closure();
      if (this.failNextTransaction) {
        this.failNextTransaction = false;
        throw new Error('injected transaction failure');
      }
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  count(table: string): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
    return row.n;
  }

  maxBlobBytes(table: string, column: string): number {
    const row = this.db.prepare(`SELECT MAX(LENGTH(${column})) AS n FROM ${table}`).get() as {
      n: number | null;
    };
    return row.n ?? 0;
  }
}
