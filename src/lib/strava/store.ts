import { useSyncExternalStore } from 'react';
import { getAccessToken } from '../entitlements';
import { supabase } from '../supabase';
import { clearStravaCache, MAX_AGE_MS, readStravaCache, sweepStravaCache, writeStravaCache } from './cache';
import type { StravaLine } from './types';

/**
 * "My Strava runs" layer state, shared by the Heatmap panel and the map layer (stravaLayer.ts).
 *
 * Strava data never goes to Wayline's database: the list is fetched through the Worker, which
 * returns only id, sport, start and line, and kept on this device for at most six days
 * (cache.ts). It is shown only to the signed-in account it belongs to, and only on this map. The
 * feature is free on every plan (Strava's API Policy bars charging for Strava data).
 */

export interface StravaState {
  userId: string | null;
  /** False until the server answers that the feature exists for this account. */
  available: boolean;
  connected: boolean;
  /** Not connected, and every Strava place is taken for now. */
  full: boolean;
  /** When Strava last told Wayline about a change (ISO); a cache older than this is dropped. */
  dataChangedAt: string | null;
  show: boolean;
  loadState: 'idle' | 'loading' | 'ready' | 'error';
  activities: StravaLine[];
  /** Bumped whenever `activities` changes. */
  version: number;
  fetchedAt: number | null;
  busy: boolean;
  /** One line for the panel: a connect result or an error. */
  notice: string | null;
  error: boolean;
}

const PREF_KEY = 'wayline:strava_show_v1';
const STATUS_URL = '/api/strava/status';
/** 200 per page; 25 pages is 5,000 activities, the heatmap's own cap. */
const MAX_PAGES = 25;

function loadShow(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(PREF_KEY) === '1';
  } catch {
    return false;
  }
}

function saveShow(on: boolean): void {
  try {
    localStorage.setItem(PREF_KEY, on ? '1' : '0');
  } catch {
    // Storage unavailable: this visit only.
  }
}

function initial(userId: string | null): StravaState {
  return {
    userId,
    available: false,
    connected: false,
    full: false,
    dataChangedAt: null,
    show: loadShow(),
    loadState: 'idle',
    activities: [],
    version: 0,
    fetchedAt: null,
    busy: false,
    notice: null,
    error: false,
  };
}

let state: StravaState = initial(null);
const listeners = new Set<() => void>();
let started = false;
let generation = 0;

function set(patch: Partial<StravaState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

export function getStravaState(): StravaState {
  return state;
}

export function subscribeStrava(listener: () => void): () => void {
  listeners.add(listener);
  start();
  return () => {
    listeners.delete(listener);
  };
}

export function useStrava(): StravaState {
  return useSyncExternalStore(subscribeStrava, getStravaState, getStravaState);
}

const RESULT_NOTICES: Record<string, { text: string; error: boolean }> = {
  connected: { text: 'Strava connected. Your runs are loading.', error: false },
  denied: { text: 'Strava was not connected: access was declined.', error: true },
  error: { text: 'Could not connect Strava. Please try again.', error: true },
};
const REASON_NOTICES: Record<string, string> = {
  scope: 'Could not connect Strava: allow Wayline to view your activities on the Strava screen.',
  not_available: 'Strava is not available for this account yet.',
  full: 'Could not connect Strava: all places are taken for now.',
};

/** Reads and removes ?strava= from the address bar after the OAuth round trip. */
function takeConnectResult(): void {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    const result = url.searchParams.get('strava');
    if (!result) return;
    const reason = url.searchParams.get('strava_reason');
    url.searchParams.delete('strava');
    url.searchParams.delete('strava_reason');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    const notice = RESULT_NOTICES[result] ?? RESULT_NOTICES.error!;
    set({ notice: (reason && REASON_NOTICES[reason]) || notice.text, error: notice.error });
    if (result === 'connected') {
      set({ show: true });
      saveShow(true);
    }
  } catch {
    // Leave the address bar alone.
  }
}

function start(): void {
  if (started) return;
  started = true;
  void sweepStravaCache();
  takeConnectResult();
  if (!supabase) return;
  supabase.auth.onAuthStateChange((_event, session) => {
    const userId = session?.user.id ?? null;
    if (userId === state.userId) return;
    // Deferred: supabase-js holds its auth lock while this callback runs.
    setTimeout(() => onUserChanged(userId), 0);
  });
}

function onUserChanged(userId: string | null): void {
  const previous = state.userId;
  generation += 1;
  // Strava data is shown only to its own athlete: never leave it in memory or on the device
  // for the next account.
  if (previous && previous !== userId) void clearStravaCache(previous);
  state = { ...initial(userId), notice: state.notice, error: state.error, show: state.show };
  for (const listener of listeners) listener();
  if (userId) void loadStravaStatus();
}

async function authed(path: string, init: RequestInit = {}): Promise<Response | null> {
  const token = await getAccessToken();
  if (!token) return null;
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  return fetch(path, { ...init, headers, cache: 'no-store' });
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  if (!(res.headers.get('content-type') ?? '').includes('application/json')) return null;
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function loadStravaStatus(): Promise<void> {
  const userId = state.userId;
  if (!userId) return;
  try {
    const res = await authed(STATUS_URL);
    if (!res || state.userId !== userId) return;
    const body = await readJson(res);
    if (!res.ok || !body) {
      // 404: off on this deployment, or not for this account yet. Show nothing.
      if (res.status === 404) set({ available: false, connected: false });
      return;
    }
    const connected = body.connected === true;
    set({
      available: true,
      connected,
      full: !connected && body.full === true,
      dataChangedAt: typeof body.dataChangedAt === 'string' ? body.dataChangedAt : null,
    });
    if (!connected) {
      void clearStravaCache(userId);
      set({ activities: [], version: state.version + 1, loadState: 'idle', fetchedAt: null });
    } else if (state.show) {
      const stale = state.fetchedAt !== null && (!cacheIsCurrent(state.fetchedAt) || Date.now() - state.fetchedAt >= MAX_AGE_MS);
      void ensureStravaLoaded(stale);
    }
  } catch {
    // Unknown: stays hidden.
  }
}

function cacheIsCurrent(fetchedAt: number): boolean {
  const changed = state.dataChangedAt ? Date.parse(state.dataChangedAt) : 0;
  return !Number.isFinite(changed) || fetchedAt >= changed;
}

/** Shows the device copy when it is younger than six days and newer than Strava's last change, else refetches. */
export async function ensureStravaLoaded(force = false): Promise<void> {
  const userId = state.userId;
  if (!userId || !state.connected) return;
  if (!force && (state.loadState === 'loading' || state.loadState === 'ready')) return;
  const gen = ++generation;
  set({ loadState: 'loading' });

  if (!force) {
    const cached = await readStravaCache(userId);
    if (gen !== generation) return;
    if (cached && cacheIsCurrent(cached.fetchedAt)) {
      set({ activities: cached.activities, version: state.version + 1, fetchedAt: cached.fetchedAt, loadState: 'ready' });
      return;
    }
  }

  try {
    const all: StravaLine[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await authed(`/api/strava/activities?page=${page}`);
      if (gen !== generation) return;
      if (!res) throw new Error('signed out');
      const body = await readJson(res);
      if (res.status === 409) {
        // Strava no longer accepts the connection (revoked there).
        await clearStravaCache(userId);
        set({ connected: false, loadState: 'idle', activities: [], version: state.version + 1, notice: 'Strava was disconnected. Connect again to show your runs.', error: true });
        return;
      }
      if (!res.ok || !body || !Array.isArray(body.activities)) {
        const message = body && typeof body.error === 'string' ? body.error : 'Could not load your Strava runs. Try again shortly.';
        set({ loadState: 'error', notice: message, error: true });
        return;
      }
      for (const a of body.activities as StravaLine[]) all.push(a);
      if (body.more !== true) break;
    }
    const fetchedAt = Date.now();
    set({ activities: all, version: state.version + 1, fetchedAt, loadState: 'ready' });
    await writeStravaCache(userId, { fetchedAt, activities: all });
  } catch {
    if (gen === generation) set({ loadState: 'error', notice: 'Could not load your Strava runs. Check your connection.', error: true });
  }
}

export function setShowStrava(on: boolean): void {
  set({ show: on });
  saveShow(on);
  if (on) void ensureStravaLoaded();
}

export async function connectStrava(): Promise<void> {
  if (state.busy) return;
  set({ busy: true, notice: null, error: false });
  try {
    const returnTo = `${window.location.pathname}${window.location.search}`;
    const res = await authed('/api/strava/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ returnTo }),
    });
    const body = res ? await readJson(res) : null;
    if (res?.ok && body && typeof body.url === 'string' && body.url.startsWith('https://www.strava.com/')) {
      window.location.assign(body.url);
      return;
    }
    if (res?.status === 409 && body?.code === 'STRAVA_FULL') {
      set({ busy: false, full: true });
      return;
    }
    set({ busy: false, notice: 'Could not start the Strava connection. Please try again.', error: true });
  } catch {
    set({ busy: false, notice: 'Could not start the Strava connection. Please try again.', error: true });
  }
}

export async function disconnectStrava(): Promise<void> {
  const userId = state.userId;
  if (!userId || state.busy) return;
  set({ busy: true, notice: null, error: false });
  try {
    const res = await authed('/api/strava/disconnect', { method: 'POST' });
    if (!res?.ok) throw new Error('failed');
    generation += 1;
    await clearStravaCache(userId);
    set({ busy: false, connected: false, activities: [], version: state.version + 1, loadState: 'idle', fetchedAt: null, notice: 'Strava disconnected. Your runs were removed from this device.', error: false });
  } catch {
    set({ busy: false, notice: 'Could not disconnect Strava. Please try again.', error: true });
  }
}

export function refreshStrava(): Promise<void> {
  return ensureStravaLoaded(true);
}

export function dismissStravaNotice(): void {
  set({ notice: null, error: false });
}
