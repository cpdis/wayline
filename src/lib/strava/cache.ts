/**
 * Device cache of the Strava runs layer: one IndexedDB record per Wayline user id.
 *
 * Strava's API Policy caps any cache of Strava data at 7 days (6.2). Records carry the time they
 * were fetched; a read drops anything older than MAX_AGE_MS, and every open sweeps expired records
 * of every user, so nothing outlives the limit even if the person never opens the layer again on
 * this device. Every function degrades to "no cache" when IndexedDB is missing or blocked, and
 * never throws.
 */
import type { StravaLine } from './types';

const DB_NAME = 'wayline-strava';
const STORE = 'activities';
/** Six days, so a record is gone before Strava's seven-day limit even with a clock off by a day. */
export const MAX_AGE_MS = 6 * 24 * 3600_000;

export interface CachedStrava {
  /** Epoch ms when the list was fetched from Strava. */
  fetchedAt: number;
  activities: StravaLine[];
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

function done(tx: IDBTransaction, db: IDBDatabase): Promise<boolean> {
  return new Promise((resolve) => {
    tx.oncomplete = () => {
      db.close();
      resolve(true);
    };
    const fail = () => {
      db.close();
      resolve(false);
    };
    tx.onerror = fail;
    tx.onabort = fail;
  });
}

function isFresh(value: unknown, now: number): value is CachedStrava {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Partial<CachedStrava>;
  return typeof v.fetchedAt === 'number' && Array.isArray(v.activities) && now - v.fetchedAt < MAX_AGE_MS && v.fetchedAt <= now + 60_000;
}

/** Deletes every record older than the limit, for every user on this device. */
export async function sweepStravaCache(now = Date.now()): Promise<void> {
  const db = await open();
  if (!db) return;
  try {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const cursor = store.openCursor();
    cursor.onsuccess = () => {
      const c = cursor.result;
      if (!c) return;
      if (!isFresh(c.value, now)) c.delete();
      c.continue();
    };
    await done(tx, db);
  } catch {
    db.close();
  }
}

export async function readStravaCache(userId: string, now = Date.now()): Promise<CachedStrava | null> {
  const db = await open();
  if (!db) return null;
  try {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const request = store.get(userId);
    let value: CachedStrava | null = null;
    request.onsuccess = () => {
      if (isFresh(request.result, now)) value = request.result;
      else if (request.result !== undefined) store.delete(userId);
    };
    await done(tx, db);
    return value;
  } catch {
    db.close();
    return null;
  }
}

export async function writeStravaCache(userId: string, value: CachedStrava): Promise<void> {
  const db = await open();
  if (!db) return;
  try {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, userId);
    await done(tx, db);
  } catch {
    db.close();
  }
}

/** One user's record, or everyone's when no id is given. */
export async function clearStravaCache(userId?: string): Promise<void> {
  const db = await open();
  if (!db) return;
  try {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    if (userId) store.delete(userId);
    else store.clear();
    await done(tx, db);
  } catch {
    db.close();
  }
}
