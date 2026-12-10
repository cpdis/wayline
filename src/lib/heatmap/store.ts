import { useSyncExternalStore } from 'react';
import {
  DEFAULT_ZONE_RADIUS_M,
  MAX_PRIVACY_ZONES,
  sanitizeTrimEnds,
  sanitizeZones,
  type PrivacyZone,
} from '../../../shared/heatmap/privacy';
import type { HeatmapSport } from '../../../shared/heatmap/track';
import { getAccessToken, getBillingState } from '../entitlements';
import { supabase } from '../supabase';
import { clearHeatmapCache, readHeatmapCache, writeHeatmapCache } from './cache';
import {
  createSupabaseHeatmapDb,
  fetchAllTracks,
  retrimStoredTracks,
  TrackUploader,
  type HeatmapDb,
  type StoredTrack,
} from './data';
import { startHeatmapImport, type ImportHandle } from './importClient';
import type { HeatmapTrackRow, ImportProgress, ImportSource } from './importPipeline';

/**
 * Heatmap state for the panel and the map layer: one module-level store (like entitlements.ts),
 * so MapCanvas's layer code and the React panel read the same data without threading props
 * through App.
 */

export type DateRange = 'all' | '12m' | 'year';

export interface CrewTrack {
  s: HeatmapSport;
  p: string;
}

export interface CrewState {
  roomId: string | null;
  status: 'idle' | 'loading' | 'ready' | 'not-sharing' | 'pro-required' | 'error';
  tracks: CrewTrack[];
  sharers: number;
  contributors: number;
  truncated: boolean;
}

export interface ImportState {
  running: boolean;
  /** Reading files, or (after the files are done) waiting for the last uploads. */
  phase: 'reading' | 'uploading' | 'done';
  progress: ImportProgress;
  errors: Array<{ name: string; message: string }>;
  uploaded: number;
  uploadFailed: number;
  cancelled: boolean;
  /** Why the import ended early, in words for the user. */
  notice: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface GarminSyncState {
  /** False until the server says the feature exists (flag on); the UI shows nothing until then. */
  available: boolean;
  connected: boolean;
  enabled: boolean;
  busy: boolean;
  error: string | null;
}

export interface HeatmapState {
  userId: string | null;
  loadState: 'idle' | 'loading' | 'ready' | 'error';
  tracks: StoredTrack[];
  /** Bumped whenever `tracks` changes. */
  tracksVersion: number;
  showPersonal: boolean;
  showCrew: boolean;
  sports: Record<HeatmapSport, boolean>;
  range: DateRange;
  /** Saved privacy settings. */
  zones: PrivacyZone[];
  trimEndsM: number;
  /** Being edited in the panel; equal to the saved values when nothing is pending. */
  draftZones: PrivacyZone[];
  draftTrimEndsM: number;
  settingsLoaded: boolean;
  settingsBusy: string | null;
  /** The next map click places a privacy zone. */
  placingZone: boolean;
  panelOpen: boolean;
  importState: ImportState | null;
  crew: CrewState;
  sharing: { roomId: string | null; on: boolean; busy: boolean };
  garmin: GarminSyncState;
  /** One-line result of the last action (settings saved, deleted...). */
  notice: string | null;
  deleting: boolean;
}

const PREFS_KEY = 'wayline:heatmap_prefs_v1';

interface Prefs {
  showPersonal: boolean;
  showCrew: boolean;
  sports: Record<HeatmapSport, boolean>;
  range: DateRange;
}

function loadPrefs(): Prefs {
  const defaults: Prefs = { showPersonal: false, showCrew: false, sports: { run: true, bike: true, other: true }, range: 'all' };
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(PREFS_KEY);
    if (!raw) return defaults;
    const p = JSON.parse(raw) as Partial<Prefs>;
    return {
      showPersonal: p.showPersonal === true,
      showCrew: p.showCrew === true,
      sports: {
        run: p.sports?.run !== false,
        bike: p.sports?.bike !== false,
        other: p.sports?.other !== false,
      },
      range: p.range === '12m' || p.range === 'year' ? p.range : 'all',
    };
  } catch {
    return defaults;
  }
}

function savePrefs(): void {
  try {
    const prefs: Prefs = {
      showPersonal: state.showPersonal,
      showCrew: state.showCrew,
      sports: state.sports,
      range: state.range,
    };
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Storage unavailable: preferences last for this visit only.
  }
}

const EMPTY_CREW: CrewState = { roomId: null, status: 'idle', tracks: [], sharers: 0, contributors: 0, truncated: false };

function initialState(): HeatmapState {
  const prefs = loadPrefs();
  return {
    userId: null,
    loadState: 'idle',
    tracks: [],
    tracksVersion: 0,
    ...prefs,
    zones: [],
    trimEndsM: 0,
    draftZones: [],
    draftTrimEndsM: 0,
    settingsLoaded: false,
    settingsBusy: null,
    placingZone: false,
    panelOpen: false,
    importState: null,
    crew: EMPTY_CREW,
    sharing: { roomId: null, on: false, busy: false },
    garmin: { available: false, connected: false, enabled: false, busy: false, error: null },
    notice: null,
    deleting: false,
  };
}

let state: HeatmapState = initialState();
const listeners = new Set<() => void>();
let started = false;
let db: HeatmapDb | null = supabase ? createSupabaseHeatmapDb(supabase) : null;
let importHandle: ImportHandle | null = null;
let loadGeneration = 0;

function set(patch: Partial<HeatmapState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

function setTracks(tracks: StoredTrack[], extra: Partial<HeatmapState> = {}): void {
  set({ tracks, tracksVersion: state.tracksVersion + 1, ...extra });
}

export function getHeatmapState(): HeatmapState {
  return state;
}

export function subscribeHeatmap(listener: () => void): () => void {
  listeners.add(listener);
  start();
  return () => {
    listeners.delete(listener);
  };
}

export function useHeatmap(): HeatmapState {
  return useSyncExternalStore(subscribeHeatmap, getHeatmapState, getHeatmapState);
}

/** Tests only: swap the storage seam and reset the store. */
export function resetHeatmapStoreForTests(nextDb: HeatmapDb | null, userId: string | null): void {
  db = nextDb;
  importHandle = null;
  loadGeneration += 1;
  state = { ...initialState(), userId };
  started = true;
}

function start(): void {
  if (started) return;
  started = true;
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
  loadGeneration += 1;
  importHandle?.cancel();
  importHandle = null;
  // Another account's tracks and home zones must never linger in memory or on the device.
  if (previous && previous !== userId) void clearHeatmapCache(previous);
  const roomId = state.crew.roomId;
  state = {
    ...initialState(),
    userId,
    panelOpen: state.panelOpen,
    crew: { ...EMPTY_CREW, roomId },
    sharing: { roomId, on: false, busy: false },
  };
  for (const listener of listeners) listener();
  if (!userId) return;
  if (state.showPersonal || state.panelOpen) void ensureHeatmapLoaded();
  if (state.panelOpen) {
    void loadSettings();
    void loadGarminSync();
  }
  if (roomId) {
    void loadSharing();
    if (state.showCrew) void loadCrew();
  }
}

// --- Loading ----------------------------------------------------------------------------------------

async function refreshCache(): Promise<void> {
  const userId = state.userId;
  if (!db || !userId) return;
  try {
    const marker = await db.marker(userId);
    if (state.userId === userId) await writeHeatmapCache(userId, { marker, tracks: state.tracks });
  } catch {
    // The cache is an optimisation; the next load refetches.
  }
}

/** Loads the user's tracks once: from the device cache when the server marker matches, else in pages. */
export async function ensureHeatmapLoaded(force = false): Promise<void> {
  const userId = state.userId;
  if (!db || !userId) return;
  if (!force && (state.loadState === 'loading' || state.loadState === 'ready')) return;
  const generation = ++loadGeneration;
  set({ loadState: 'loading' });
  try {
    const cached = await readHeatmapCache(userId);
    if (cached && generation === loadGeneration && state.tracks.length === 0) {
      // Show the cached set at once; the marker check below decides whether it is current.
      setTracks(cached.tracks);
    }
    const marker = await db.marker(userId);
    if (generation !== loadGeneration) return;
    if (cached && cached.marker === marker) {
      set({ loadState: 'ready' });
      return;
    }
    const tracks = await fetchAllTracks(db, userId);
    if (generation !== loadGeneration) return;
    setTracks(tracks, { loadState: 'ready' });
    await writeHeatmapCache(userId, { marker, tracks });
  } catch {
    if (generation === loadGeneration) set({ loadState: 'error' });
  }
}

async function loadSettings(): Promise<void> {
  const userId = state.userId;
  if (!db || !userId || state.settingsLoaded) return;
  try {
    const settings = await db.getSettings(userId);
    if (state.userId !== userId) return;
    set({
      zones: settings.zones,
      trimEndsM: settings.trimEndsM,
      draftZones: settings.zones,
      draftTrimEndsM: settings.trimEndsM,
      settingsLoaded: true,
    });
  } catch {
    // Left unloaded: importing stays disabled until the zones are known (see canImport).
  }
}

// --- View -------------------------------------------------------------------------------------------

export function setHeatmapPanelOpen(open: boolean): void {
  set({ panelOpen: open, placingZone: open ? state.placingZone : false, notice: open ? state.notice : null });
  if (open) {
    void ensureHeatmapLoaded();
    void loadSettings();
    void loadGarminSync();
  }
}

export function setShowPersonal(on: boolean): void {
  set({ showPersonal: on });
  savePrefs();
  if (on) void ensureHeatmapLoaded();
}

export function setSportVisible(sport: HeatmapSport, on: boolean): void {
  set({ sports: { ...state.sports, [sport]: on } });
  savePrefs();
}

export function setDateRange(range: DateRange): void {
  set({ range });
  savePrefs();
}

/** Called once the app knows which room it is in (and again on room change). */
export function setHeatmapRoom(roomId: string | null): void {
  if (state.crew.roomId === roomId && state.sharing.roomId === roomId) return;
  set({ crew: { ...EMPTY_CREW, roomId }, sharing: { roomId, on: false, busy: false } });
  if (roomId && state.userId) {
    void loadSharing();
    if (state.showCrew) void loadCrew();
  }
}

// --- Import -----------------------------------------------------------------------------------------

export function settingsDirty(s: HeatmapState = state): boolean {
  return s.draftTrimEndsM !== s.trimEndsM || JSON.stringify(s.draftZones) !== JSON.stringify(s.zones);
}

/**
 * Starts an import. Privacy zones must be loaded first: an import must never run with "no zones"
 * only because the settings row could not be read.
 */
export async function startImport(sources: ImportSource[]): Promise<void> {
  const userId = state.userId;
  if (!db || !userId || sources.length === 0 || state.importState?.running) return;
  if (!state.settingsLoaded) {
    await loadSettings();
    if (!state.settingsLoaded) {
      set({ notice: 'Could not load your privacy zones, so nothing was imported. Check your connection and try again.' });
      return;
    }
  }
  if (settingsDirty()) {
    await applyPrivacySettings();
    if (settingsDirty()) return;
  }
  await ensureHeatmapLoaded();
  if (state.userId !== userId || state.loadState !== 'ready') {
    set({ notice: 'Could not load your heatmap, so nothing was imported. Check your connection and try again.' });
    return;
  }

  const uploader = new TrackUploader(db, userId, state.tracks);
  const emptyProgress: ImportProgress = {
    filesTotal: 0,
    filesDone: 0,
    tracks: 0,
    bySport: { run: 0, bike: 0, other: 0 },
    skippedNoGps: 0,
    duplicates: 0,
    hidden: 0,
    ignored: 0,
    errors: 0,
    current: '',
  };
  let current: ImportState = {
    running: true,
    phase: 'reading',
    progress: emptyProgress,
    errors: [],
    uploaded: 0,
    uploadFailed: 0,
    cancelled: false,
    notice: null,
    startedAt: Date.now(),
    finishedAt: null,
  };
  const update = (patch: Partial<ImportState>): void => {
    current = { ...current, ...patch };
    if (state.userId === userId) set({ importState: current });
  };
  set({ importState: current, notice: null, showPersonal: true });
  savePrefs();

  // Uploads run one batch at a time, in arrival order, while the worker keeps reading.
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (rows: HeatmapTrackRow[]): void => {
    chain = chain.then(async () => {
      if (state.userId !== userId) return;
      const result = await uploader.upload(rows);
      if (state.userId !== userId) return;
      if (result.stored.length > 0) {
        const byId = new Map(state.tracks.map((t) => [t.id, t]));
        for (const track of result.stored) byId.set(track.id, track);
        setTracks([...byId.values()]);
      }
      update({
        uploaded: current.uploaded + result.stored.length,
        uploadFailed: current.uploadFailed + result.failedRows + result.overLimit,
        notice: result.message ?? current.notice,
      });
      // The server will take nothing more: stop reading files.
      if (uploader.stop && uploader.stop !== 'limit') handle.cancel();
    });
  };

  const handle = startHeatmapImport(
    sources,
    { privacy: { zones: state.zones, trimEndsM: state.trimEndsM } },
    (event) => {
      if (event.type === 'progress') update({ progress: event.progress });
      else if (event.type === 'tracks') enqueue(event.rows);
      else if (event.type === 'error') {
        if (current.errors.length < 200) update({ errors: [...current.errors, { name: event.name, message: event.message }] });
      } else {
        update({
          progress: event.progress,
          phase: 'uploading',
          cancelled: event.cancelled,
          notice: current.notice ?? event.stopped,
        });
      }
    }
  );
  importHandle = handle;
  await handle.finished;
  await chain;
  if (importHandle === handle) importHandle = null;
  update({ running: false, phase: 'done', finishedAt: Date.now() });
  await refreshCache();
}

export function cancelImport(): void {
  importHandle?.cancel();
}

export function dismissImport(): void {
  if (!state.importState?.running) set({ importState: null });
}

// --- Privacy zones ----------------------------------------------------------------------------------

export function setPlacingZone(on: boolean): void {
  set({ placingZone: on && state.draftZones.length < MAX_PRIVACY_ZONES });
}

/** A map click while placing: adds a zone to the draft. Returns true when the click was used. */
export function placeZoneAt(lng: number, lat: number): boolean {
  if (!state.placingZone || !state.panelOpen) return false;
  const zones = sanitizeZones([...state.draftZones, { lng, lat, radiusM: DEFAULT_ZONE_RADIUS_M }]);
  set({ draftZones: zones, placingZone: false });
  return true;
}

export function updateDraftZone(index: number, radiusM: number): void {
  set({ draftZones: sanitizeZones(state.draftZones.map((z, i) => (i === index ? { ...z, radiusM } : z))) });
}

export function removeDraftZone(index: number): void {
  set({ draftZones: state.draftZones.filter((_, i) => i !== index) });
}

export function setDraftTrimEnds(meters: number): void {
  set({ draftTrimEndsM: sanitizeTrimEnds(meters) });
}

export function discardPrivacyDraft(): void {
  set({ draftZones: state.zones, draftTrimEndsM: state.trimEndsM, placingZone: false });
}

/**
 * Saves the draft zones, then re-cuts the tracks already stored so the new zones apply to the
 * past as well. The settings are saved first: if re-cutting is interrupted, every later import
 * and Garmin sync already honours them, and applying again finishes the job.
 */
export async function applyPrivacySettings(): Promise<void> {
  const userId = state.userId;
  if (!db || !userId || state.settingsBusy || state.importState?.running) return;
  const zones = sanitizeZones(state.draftZones);
  const trimEndsM = sanitizeTrimEnds(state.draftTrimEndsM);
  set({ settingsBusy: 'Saving…', notice: null, placingZone: false });
  try {
    const error = await db.saveSettings(userId, { zones, trimEndsM });
    if (error) {
      set({ settingsBusy: null, notice: 'Could not save your privacy zones. Nothing was changed.' });
      return;
    }
    set({ zones, trimEndsM, draftZones: zones, draftTrimEndsM: trimEndsM, settingsLoaded: true });
    await ensureHeatmapLoaded();
    if (state.userId !== userId) return;
    if (zones.length === 0 || state.tracks.length === 0 || state.loadState !== 'ready') {
      set({ settingsBusy: null, notice: 'Privacy settings saved.' });
      return;
    }
    set({ settingsBusy: `Applying to ${state.tracks.length.toLocaleString('en-US')} stored tracks…` });
    const result = await retrimStoredTracks(db, state.tracks, { zones }, (done, total) => {
      if (state.userId === userId) set({ settingsBusy: `Applying to stored tracks… ${done} of ${total}` });
    });
    if (state.userId !== userId) return;
    setTracks(result.tracks, {
      settingsBusy: null,
      notice:
        result.failed > 0
          ? `Privacy zones saved, but ${result.failed} stored tracks could not be updated. Apply again to retry.`
          : result.changed + result.removed > 0
            ? `Privacy zones saved. ${result.changed} stored tracks were trimmed and ${result.removed} removed.`
            : 'Privacy zones saved. No stored track came near them.',
    });
    await refreshCache();
  } catch {
    if (state.userId === userId) set({ settingsBusy: null, notice: 'Could not save your privacy zones.' });
  }
}

// --- Delete -----------------------------------------------------------------------------------------

/** Deletes every heatmap row of this account, the privacy zones, room shares and the device cache. */
export async function deleteAllHeatmapData(): Promise<boolean> {
  const userId = state.userId;
  if (!db || !userId || state.deleting) return false;
  importHandle?.cancel();
  set({ deleting: true, notice: null });
  try {
    // First stop new activities arriving, or the heatmap would refill behind the delete.
    if (state.garmin.available && state.garmin.enabled) await postGarminSync(false).catch(() => null);
    const error = await db.deleteEverything(userId);
    if (error) {
      set({ deleting: false, notice: 'Could not delete your heatmap data. Please try again.' });
      return false;
    }
    await clearHeatmapCache(userId);
    loadGeneration += 1;
    state = {
      ...state,
      tracks: [],
      tracksVersion: state.tracksVersion + 1,
      loadState: 'ready',
      zones: [],
      trimEndsM: 0,
      draftZones: [],
      draftTrimEndsM: 0,
      settingsLoaded: true,
      importState: null,
      sharing: { ...state.sharing, on: false },
      crew: { ...EMPTY_CREW, roomId: state.crew.roomId },
      showCrew: false,
      garmin: { ...state.garmin, enabled: false },
      deleting: false,
      notice: 'Your heatmap tracks, privacy zones and room shares were deleted.',
    };
    for (const listener of listeners) listener();
    savePrefs();
    return true;
  } catch {
    set({ deleting: false, notice: 'Could not delete your heatmap data. Please try again.' });
    return false;
  }
}

// --- Crew -------------------------------------------------------------------------------------------

async function loadSharing(): Promise<void> {
  const userId = state.userId;
  const roomId = state.sharing.roomId;
  if (!db || !userId || !roomId) return;
  try {
    const on = await db.isSharing(userId, roomId);
    if (state.userId === userId && state.sharing.roomId === roomId) set({ sharing: { roomId, on, busy: false } });
  } catch {
    // Unknown: shown as off; toggling re-reads.
  }
}

export async function setSharingInRoom(on: boolean): Promise<void> {
  const userId = state.userId;
  const roomId = state.sharing.roomId;
  if (!db || !userId || !roomId || state.sharing.busy) return;
  set({ sharing: { roomId, on: state.sharing.on, busy: true }, notice: null });
  const error = await db.setSharing(userId, roomId, on).catch(() => ({ message: 'failed' }));
  if (state.userId !== userId || state.sharing.roomId !== roomId) return;
  if (error) {
    set({
      sharing: { roomId, on: state.sharing.on, busy: false },
      notice: error.message.includes('pro_required')
        ? 'Sharing a heatmap needs Wayline Pro.'
        : error.message.includes('heatmap_share_limit_reached')
          ? 'Your heatmap is already shared in the maximum number of rooms. Stop sharing in one first.'
          : 'Could not change sharing. Please try again.',
    });
    return;
  }
  set({ sharing: { roomId, on, busy: false } });
  if (!on) {
    // No longer a member of the share set: the crew layer goes with it.
    set({ crew: { ...EMPTY_CREW, roomId, status: 'not-sharing' } });
  } else if (state.showCrew) {
    void loadCrew();
  }
}

export function setShowCrew(on: boolean): void {
  set({ showCrew: on });
  savePrefs();
  if (on) void loadCrew();
}

export async function loadCrew(): Promise<void> {
  const roomId = state.crew.roomId;
  const userId = state.userId;
  if (!roomId || !userId) return;
  set({ crew: { ...state.crew, status: 'loading' } });
  const finish = (crew: Partial<CrewState>): void => {
    if (state.crew.roomId === roomId && state.userId === userId) set({ crew: { ...EMPTY_CREW, roomId, ...crew } });
  };
  try {
    const token = await getAccessToken();
    if (!token) return finish({ status: 'error' });
    const request = () =>
      fetch(`/api/rooms-heatmap/${encodeURIComponent(roomId)}`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
      });
    let res = await request();
    if (res.status === 403) {
      // The server also requires this user's signed-in connection to be open in the room; right
      // after opening a room it may still be connecting, so ask once more before giving up.
      const body = (await res.clone().json().catch(() => null)) as { code?: unknown } | null;
      if (body?.code === 'not_in_room') {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        res = await request();
      }
    }
    if (res.status === 403) return finish({ status: 'not-sharing' });
    if (res.status === 402) return finish({ status: 'pro-required' });
    if (!res.ok) return finish({ status: 'error' });
    const body = (await res.json()) as Partial<CrewState>;
    const tracks = Array.isArray(body.tracks)
      ? body.tracks.filter(
          (t): t is CrewTrack =>
            typeof t === 'object' && t !== null && typeof t.p === 'string' && (t.s === 'run' || t.s === 'bike' || t.s === 'other')
        )
      : [];
    finish({
      status: 'ready',
      tracks,
      sharers: typeof body.sharers === 'number' ? body.sharers : 0,
      contributors: typeof body.contributors === 'number' ? body.contributors : 0,
      truncated: body.truncated === true,
    });
  } catch {
    finish({ status: 'error' });
  }
}

// --- Garmin auto-sync (only where the server has it switched on) ------------------------------------

const GARMIN_SYNC_URL = '/api/heatmap/garmin-sync';

async function loadGarminSync(): Promise<void> {
  if (!state.userId || !getBillingState().billingAvailable) return;
  try {
    const token = await getAccessToken();
    if (!token) return;
    const res = await fetch(GARMIN_SYNC_URL, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
    const isJson = (res.headers.get('content-type') ?? '').includes('application/json');
    if (!res.ok || !isJson) {
      // 404: the feature is off on this deployment. Show nothing.
      set({ garmin: { available: false, connected: false, enabled: false, busy: false, error: null } });
      return;
    }
    const body = (await res.json()) as { connected?: unknown; enabled?: unknown };
    set({
      garmin: {
        available: true,
        connected: body.connected === true,
        enabled: body.enabled === true,
        busy: false,
        error: null,
      },
    });
  } catch {
    // Unknown: stays hidden.
  }
}

async function postGarminSync(enabled: boolean): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  const token = await getAccessToken();
  if (!token) return { ok: false, body: { error: 'Sign in to continue.' } };
  const res = await fetch(GARMIN_SYNC_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // Not JSON: treated as a failure below.
  }
  return { ok: res.ok, body };
}

export async function setGarminSync(enabled: boolean): Promise<void> {
  if (!state.garmin.available || state.garmin.busy) return;
  set({ garmin: { ...state.garmin, busy: true, error: null } });
  try {
    const { ok, body } = await postGarminSync(enabled);
    if (!ok) {
      set({
        garmin: {
          ...state.garmin,
          busy: false,
          error: typeof body.error === 'string' ? body.error : 'Could not change Garmin sync. Please try again.',
        },
      });
      return;
    }
    set({
      garmin: {
        available: true,
        connected: body.connected === true,
        enabled: body.enabled === true,
        busy: false,
        error: null,
      },
    });
  } catch {
    set({ garmin: { ...state.garmin, busy: false, error: 'Could not change Garmin sync. Please try again.' } });
  }
}

// --- Derived ----------------------------------------------------------------------------------------

export interface HeatmapCounts {
  total: number;
  bySport: Record<HeatmapSport, number>;
  distanceMeters: number;
}

export function countTracks(tracks: readonly StoredTrack[]): HeatmapCounts {
  const counts: HeatmapCounts = { total: tracks.length, bySport: { run: 0, bike: 0, other: 0 }, distanceMeters: 0 };
  for (const track of tracks) {
    counts.bySport[track.sport] += 1;
    counts.distanceMeters += track.distanceMeters;
  }
  return counts;
}

/** The first day (YYYY-MM-DD) a date range includes, or null for all time. */
export function rangeStart(range: DateRange, now = new Date()): string | null {
  if (range === 'year') return `${now.getUTCFullYear()}-01-01`;
  if (range === '12m') {
    const d = new Date(Date.UTC(now.getUTCFullYear() - 1, now.getUTCMonth(), now.getUTCDate()));
    return d.toISOString().slice(0, 10);
  }
  return null;
}

/** Tracks inside the date range. Undated tracks only show under "all time". */
export function tracksInRange(tracks: readonly StoredTrack[], range: DateRange): readonly StoredTrack[] {
  const from = rangeStart(range);
  if (!from) return tracks;
  return tracks.filter((t) => t.day !== null && t.day >= from);
}
