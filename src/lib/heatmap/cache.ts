import type { StoredTrack } from './data';

/**
 * IndexedDB cache of a user's heatmap (plan A7.4: fetch the whole set once, then keep it on the
 * device). One record per user id, tagged with the server's change marker; a different marker
 * means refetch. Every function degrades to "no cache" when IndexedDB is missing or blocked
 * (private windows, tests), and never throws.
 */
const DB_NAME = 'wayline-heatmap';
const STORE = 'tracks';

export interface CachedHeatmap {
  marker: string;
  tracks: StoredTrack[];
}

function open(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  const db = await open();
  if (!db) return null;
  return new Promise<T | null>((resolve) => {
    try {
      const tx = db.transaction(STORE, mode);
      const request = work(tx.objectStore(STORE));
      let value: T | null = null;
      request.onsuccess = () => {
        value = request.result;
      };
      tx.oncomplete = () => {
        db.close();
        resolve(value);
      };
      const fail = () => {
        db.close();
        resolve(null);
      };
      tx.onerror = fail;
      tx.onabort = fail;
    } catch {
      db.close();
      resolve(null);
    }
  });
}

export async function readHeatmapCache(userId: string): Promise<CachedHeatmap | null> {
  const value = await run<unknown>('readonly', (store) => store.get(userId));
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Partial<CachedHeatmap>;
  return typeof record.marker === 'string' && Array.isArray(record.tracks)
    ? { marker: record.marker, tracks: record.tracks }
    : null;
}

export async function writeHeatmapCache(userId: string, value: CachedHeatmap): Promise<void> {
  await run('readwrite', (store) => store.put(value, userId));
}

/** Removes one user's cached heatmap, or everyone's when no id is given (sign-out, delete-all). */
export async function clearHeatmapCache(userId?: string): Promise<void> {
  await run('readwrite', (store) => (userId ? store.delete(userId) : store.clear()));
}
