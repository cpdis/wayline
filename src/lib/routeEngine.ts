import type {
  ApiKeysConfig,
  RouteSegment,
  RoutingMode,
  RoutingPreferences,
  Sport,
  Waypoint,
} from '../types/route';
import {
  buildLegKey,
  buildPlaceholderSegment,
  buildSegmentKey,
  getExitBearing,
  getImmediateSegments,
  getMaxChunkSize,
  isAbortError,
  isTransientRoutingError,
  routeContiguousRun,
} from './routing';

export interface VariantInput {
  id: string;
  waypoints: Waypoint[];
  prefs: RoutingPreferences;
}

export interface RouteEngineOptions {
  keys: ApiKeysConfig;
  onSegments: (variantId: string, segments: RouteSegment[], routing: boolean) => void;
  onComputed: (segments: RouteSegment[], activeKeys: string[]) => void;
  onTransientFailure?: (message: string) => void;
  debounceMs?: number;
  retryBackoffMs?: number[];
  maxConcurrentPerVariant?: number;
  maxConcurrentTotal?: number;
}

interface InFlightRun {
  id: number;
  variantId: string;
  controller: AbortController;
  sport: Sport;
  prefsKey: string;
  mode: RoutingMode;
  /** Snapshot of waypoints belonging to this run (length = legCount + 1) */
  runWaypoints: Waypoint[];
  /** Endpoint keys covered by this run (used to avoid duplicate requests & commit results) */
  endpointKeys: string[];
  contextKeys: string[];
}

interface VariantState {
  id: string;
  waypoints: Waypoint[];
  prefs: RoutingPreferences;
  prefsKey: string;
  /** Last emitted segment array (for strict element-identity deduplication) */
  lastEmitted: RouteSegment[] | null;
  lastEmittedRouting: boolean;
  /** Stable placeholders keyed by endpointKey so untouched missing legs keep object identity */
  placeholders: Map<string, RouteSegment>;
  /** Transient geometry-only segments (elevationPending: true) keyed by endpointKey */
  pendingGeometry: Map<string, RouteSegment>;
  inFlight: Set<InFlightRun>;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryAttempt: number;
}

function makePrefsKey(prefs: RoutingPreferences): string {
  return `${prefs.preferLaneways ? '1' : '0'}|${prefs.preferHills ? '1' : '0'}`;
}

function sameWaypointCoord(a: Waypoint, b: Waypoint): boolean {
  return (
    a.id === b.id &&
    Math.abs(a.lng - b.lng) < 1e-7 &&
    Math.abs(a.lat - b.lat) < 1e-7 &&
    a.modeFromPrev === b.modeFromPrev
  );
}

/**
 * Per-variant routing orchestrator decoupled from React effects.
 *
 * Guarantees:
 * - Immediate synchronous display emit with strict element-identity deduplication (no redundant passes)
 * - 80 ms trailing debounce on network work so rapid clicks coalesce into a single batched Valhalla request
 * - Smart abort: pure appends never abort an in-flight run; only removed/moved waypoints or sport/prefs changes do
 * - Two-level cache stale display: previously snapped legs never flicker to dashed placeholders on append
 * - Parallel dirty runs capped at 2 per variant / 4 total
 * - Per-variant exponential backoff (1s, 2s, 4s) on transient failures; never caches failed/aborted legs
 */
export class RouteEngine {
  private keys: ApiKeysConfig;
  private readonly onSegments: RouteEngineOptions['onSegments'];
  private readonly onComputed: RouteEngineOptions['onComputed'];
  private readonly onTransientFailure?: RouteEngineOptions['onTransientFailure'];
  private readonly debounceMs: number;
  private readonly retryBackoffMs: number[];
  private readonly maxConcurrentPerVariant: number;
  private readonly maxConcurrentTotal: number;

  private sport: Sport = 'run';
  private sharedCache: Record<string, RouteSegment> = {};
  private variants = new Map<string, VariantState>();
  private nextRunId = 1;
  private totalInFlight = 0;
  private disposed = false;

  constructor(opts: RouteEngineOptions) {
    this.keys = opts.keys;
    this.onSegments = opts.onSegments;
    this.onComputed = opts.onComputed;
    this.onTransientFailure = opts.onTransientFailure;
    this.debounceMs = opts.debounceMs ?? 80;
    this.retryBackoffMs = opts.retryBackoffMs ?? [1000, 2000, 4000];
    this.maxConcurrentPerVariant = opts.maxConcurrentPerVariant ?? 2;
    this.maxConcurrentTotal = opts.maxConcurrentTotal ?? 4;
  }

  setApiKeys(keys: ApiKeysConfig): void {
    this.keys = keys;
  }

  setInputs(
    sport: Sport,
    variants: VariantInput[],
    sharedCache: Record<string, RouteSegment>
  ): void {
    if (this.disposed) return;

    const sportChanged = this.sport !== sport;
    this.sport = sport;
    this.sharedCache = sharedCache;

    const incomingIds = new Set(variants.map((v) => v.id));

    // Clean up deleted variants
    for (const [id, st] of this.variants.entries()) {
      if (!incomingIds.has(id)) {
        this.abortAllRuns(st);
        this.clearTimers(st);
        this.variants.delete(id);
      }
    }

    for (const input of variants) {
      let st = this.variants.get(input.id);
      const nextPrefsKey = makePrefsKey(input.prefs);

      if (!st) {
        st = {
          id: input.id,
          waypoints: input.waypoints,
          prefs: input.prefs,
          prefsKey: nextPrefsKey,
          lastEmitted: null,
          lastEmittedRouting: false,
          placeholders: new Map(),
          pendingGeometry: new Map(),
          inFlight: new Set(),
          debounceTimer: null,
          retryTimer: null,
          retryAttempt: 0,
        };
        this.variants.set(input.id, st);
      } else {
        const waypointsChanged =
          st.waypoints.length !== input.waypoints.length ||
          st.waypoints.some((w, idx) => !sameWaypointCoord(w, input.waypoints[idx]));
        const prefsChanged = st.prefsKey !== nextPrefsKey;

        st.waypoints = input.waypoints;
        st.prefs = input.prefs;
        st.prefsKey = nextPrefsKey;

        if (sportChanged || prefsChanged || waypointsChanged) {
          // Reset transient backoff when the user makes a fresh edit
          st.retryAttempt = 0;
          if (st.retryTimer) {
            clearTimeout(st.retryTimer);
            st.retryTimer = null;
          }
        }

        if (sportChanged || prefsChanged) {
          this.abortAllRuns(st);
          st.pendingGeometry.clear();
        } else if (waypointsChanged) {
          this.abortInvalidatedRuns(st);
        }
      }

      const { needsNetwork } = this.reconcileAndEmit(st);
      if (needsNetwork) {
        this.scheduleDebounce(st);
      } else if (st.debounceTimer) {
        clearTimeout(st.debounceTimer);
        st.debounceTimer = null;
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const st of this.variants.values()) {
      this.abortAllRuns(st);
      this.clearTimers(st);
    }
    this.variants.clear();
    this.totalInFlight = 0;
  }

  private clearTimers(st: VariantState): void {
    if (st.debounceTimer) {
      clearTimeout(st.debounceTimer);
      st.debounceTimer = null;
    }
    if (st.retryTimer) {
      clearTimeout(st.retryTimer);
      st.retryTimer = null;
    }
  }

  private abortAllRuns(st: VariantState): void {
    for (const run of st.inFlight) {
      run.controller.abort();
      this.totalInFlight = Math.max(0, this.totalInFlight - 1);
    }
    st.inFlight.clear();
  }

  /**
   * Aborts an in-flight run ONLY when one of its waypoints was removed or moved,
   * or its leg mode changed. A pure append leaves the in-flight run intact!
   */
  private abortInvalidatedRuns(st: VariantState): void {
    const byId = new Map<string, { wp: Waypoint; idx: number }>();
    st.waypoints.forEach((wp, idx) => byId.set(wp.id, { wp, idx }));

    for (const run of [...st.inFlight]) {
      let invalidated = false;
      let prevIdx = -1;

      for (let i = 0; i < run.runWaypoints.length; i++) {
        const snapWp = run.runWaypoints[i];
        const current = byId.get(snapWp.id);
        if (!current) {
          invalidated = true;
          break;
        }
        if (
          Math.abs(current.wp.lng - snapWp.lng) > 1e-7 ||
          Math.abs(current.wp.lat - snapWp.lat) > 1e-7
        ) {
          invalidated = true;
          break;
        }
        // Only check modeFromPrev for destination waypoints of the run (i > 0)
        if (i > 0 && current.wp.modeFromPrev !== snapWp.modeFromPrev) {
          invalidated = true;
          break;
        }
        if (prevIdx !== -1 && current.idx !== prevIdx + 1) {
          invalidated = true;
          break;
        }
        prevIdx = current.idx;
      }

      if (invalidated) {
        run.controller.abort();
        st.inFlight.delete(run);
        this.totalInFlight = Math.max(0, this.totalInFlight - 1);
      }
    }
  }

  private getActiveKeysAcrossAllVariants(): string[] {
    const keys: string[] = [];
    for (const st of this.variants.values()) {
      const legCount = Math.max(0, st.waypoints.length - 1);
      for (let i = 0; i < legCount; i++) {
        keys.push(buildLegKey(st.waypoints, i, this.sport, st.prefs));
      }
    }
    return keys;
  }

  private reconcileAndEmit(st: VariantState): { needsNetwork: boolean } {
    const wps = st.waypoints;
    if (wps.length < 2) {
      st.placeholders.clear();
      st.pendingGeometry.clear();
      const empty: RouteSegment[] = [];
      const routing = st.inFlight.size > 0;
      this.emitIfChanged(st, empty, routing);
      return { needsNetwork: false };
    }

    const imm = getImmediateSegments(wps, this.sport, this.sharedCache, st.prefs);
    const activeEndpointKeys = new Set(imm.endpointKeys);

    // Prune stale placeholders / pending geometry for removed legs
    for (const key of st.placeholders.keys()) {
      if (!activeEndpointKeys.has(key)) st.placeholders.delete(key);
    }
    for (const key of st.pendingGeometry.keys()) {
      if (!activeEndpointKeys.has(key)) st.pendingGeometry.delete(key);
    }

    const display: RouteSegment[] = new Array(imm.segments.length);
    let hasUncoveredDirty = false;
    const coveredEndpoints = this.getInFlightEndpointSet(st);

    for (let i = 0; i < imm.segments.length; i++) {
      const status = imm.statuses[i];
      const epKey = imm.endpointKeys[i];
      const ctxKey = imm.expectedKeys[i];

      if (status === 'fresh') {
        st.placeholders.delete(epKey);
        st.pendingGeometry.delete(epKey);
        display[i] = imm.segments[i]!;
        continue;
      }

      if (!coveredEndpoints.has(epKey)) {
        hasUncoveredDirty = true;
      }

      // Prefer pending geometry (draw-before-elevation) over stale/placeholder
      const pendingGeom = st.pendingGeometry.get(epKey);
      if (pendingGeom) {
        display[i] = pendingGeom;
        continue;
      }

      if (status === 'stale' && imm.segments[i]) {
        st.placeholders.delete(epKey);
        display[i] = imm.segments[i]!;
        continue;
      }

      // Reuse existing placeholder by endpointKey to keep object identity stable across appends
      let ph = st.placeholders.get(epKey);
      if (!ph) {
        ph = buildPlaceholderSegment(wps[i], wps[i + 1], this.sport, ctxKey);
        st.placeholders.set(epKey, ph);
      }
      display[i] = ph;
    }

    const isRouting = st.inFlight.size > 0 || (hasUncoveredDirty && st.retryTimer === null);
    this.emitIfChanged(st, display, isRouting);
    return { needsNetwork: hasUncoveredDirty };
  }

  private emitIfChanged(st: VariantState, next: RouteSegment[], routing: boolean): void {
    const prev = st.lastEmitted;
    if (
      prev !== null &&
      st.lastEmittedRouting === routing &&
      prev.length === next.length &&
      prev.every((seg, idx) => seg === next[idx])
    ) {
      return;
    }
    st.lastEmitted = next;
    st.lastEmittedRouting = routing;
    this.onSegments(st.id, next, routing);
  }

  private getInFlightEndpointSet(st: VariantState): Set<string> {
    const set = new Set<string>();
    for (const run of st.inFlight) {
      for (const ep of run.endpointKeys) set.add(ep);
    }
    return set;
  }

  private scheduleDebounce(st: VariantState): void {
    if (this.disposed) return;
    if (st.retryTimer) return; // Waiting on transient backoff timer
    if (st.debounceTimer) {
      clearTimeout(st.debounceTimer);
    }
    st.debounceTimer = setTimeout(() => {
      st.debounceTimer = null;
      this.pumpAll();
    }, this.debounceMs);
  }

  private pumpAll(): void {
    if (this.disposed) return;
    for (const st of this.variants.values()) {
      if (this.totalInFlight >= this.maxConcurrentTotal) break;
      this.pumpVariant(st);
    }
  }

  private pumpVariant(st: VariantState): void {
    if (this.disposed) return;
    if (st.retryTimer !== null) return;
    if (st.waypoints.length < 2) return;
    if (st.inFlight.size >= this.maxConcurrentPerVariant) return;
    if (this.totalInFlight >= this.maxConcurrentTotal) return;

    const wps = st.waypoints;
    const imm = getImmediateSegments(wps, this.sport, this.sharedCache, st.prefs);
    if (imm.allCached) {
      this.reconcileAndEmit(st);
      return;
    }

    const coveredEndpoints = this.getInFlightEndpointSet(st);
    const legCount = wps.length - 1;
    const maxChunk = getMaxChunkSize(this.keys);

    let i = 0;
    while (
      i < legCount &&
      st.inFlight.size < this.maxConcurrentPerVariant &&
      this.totalInFlight < this.maxConcurrentTotal
    ) {
      if (imm.statuses[i] === 'fresh' || coveredEndpoints.has(imm.endpointKeys[i])) {
        i++;
        continue;
      }

      const mode = wps[i + 1].modeFromPrev;
      let end = i;
      while (
        end + 1 < legCount &&
        imm.statuses[end + 1] !== 'fresh' &&
        !coveredEndpoints.has(imm.endpointKeys[end + 1]) &&
        wps[end + 2].modeFromPrev === mode &&
        end + 1 - i + 1 <= maxChunk
      ) {
        end++;
      }

      const runWaypoints = wps.slice(i, end + 2).map((w) => ({ ...w }));
      const runContextKeys = imm.expectedKeys.slice(i, end + 1);
      const runEndpointKeys = imm.endpointKeys.slice(i, end + 1);
      for (const ep of runEndpointKeys) coveredEndpoints.add(ep);

      // Only carry heading from the preceding leg when that leg is fresh
      const prevLeg = i > 0 && imm.statuses[i - 1] === 'fresh' ? imm.segments[i - 1] : null;
      const initialHeading =
        mode !== 'manual' && prevLeg && prevLeg.mode === mode ? getExitBearing(prevLeg) : undefined;

      this.launchRun(st, runWaypoints, runContextKeys, runEndpointKeys, mode, initialHeading);
      i = end + 1;
    }
  }

  private launchRun(
    st: VariantState,
    runWaypoints: Waypoint[],
    contextKeys: string[],
    endpointKeys: string[],
    mode: RoutingMode,
    initialHeading: number | undefined
  ): void {
    const controller = new AbortController();
    const run: InFlightRun = {
      id: this.nextRunId++,
      variantId: st.id,
      controller,
      sport: this.sport,
      prefsKey: st.prefsKey,
      mode,
      runWaypoints,
      endpointKeys,
      contextKeys,
    };

    st.inFlight.add(run);
    this.totalInFlight++;
    this.reconcileAndEmit(st);

    routeContiguousRun(
      runWaypoints,
      contextKeys,
      endpointKeys,
      mode,
      run.sport,
      this.keys,
      initialHeading,
      controller.signal,
      st.prefs,
      (pendingSegments) => {
        if (this.disposed || controller.signal.aborted) return;
        let changed = false;
        pendingSegments.forEach((seg, idx) => {
          if (seg) {
            st.pendingGeometry.set(endpointKeys[idx], seg);
            changed = true;
          }
        });
        if (changed) {
          this.reconcileAndEmit(st);
        }
      }
    )
      .then(({ syncSegments }) => {
        if (this.disposed) return;
        const stillTracked = st.inFlight.delete(run);
        if (stillTracked) {
          this.totalInFlight = Math.max(0, this.totalInFlight - 1);
        }
        if (controller.signal.aborted) return;

        // Clear any pending geometry entries for completed endpoints
        for (const ep of endpointKeys) {
          st.pendingGeometry.delete(ep);
        }
        st.retryAttempt = 0;

        // Only forward segments that match the current context (avoid syncing stale keys if appended mid-flight)
        const activeKeys = this.getActiveKeysAcrossAllVariants();
        const activeKeySet = new Set(activeKeys);
        const toSync = syncSegments.filter(
          (seg) => !seg.elevationPending && activeKeySet.has(seg.key)
        );
        if (toSync.length > 0) {
          this.onComputed(toSync, activeKeys);
        }

        const { needsNetwork } = this.reconcileAndEmit(st);
        if (needsNetwork) {
          // Follow-up immediately (e.g. an append arrived while this run was in flight)
          this.pumpAll();
        } else {
          // Free slot may unblock another waiting variant
          this.pumpAll();
        }
      })
      .catch((err: unknown) => {
        if (this.disposed) return;
        const stillTracked = st.inFlight.delete(run);
        if (stillTracked) {
          this.totalInFlight = Math.max(0, this.totalInFlight - 1);
        }

        if (isAbortError(err) || controller.signal.aborted) {
          return;
        }

        if (isTransientRoutingError(err)) {
          const delay = this.retryBackoffMs[st.retryAttempt];
          if (delay !== undefined) {
            st.retryAttempt++;
            if (st.retryTimer) clearTimeout(st.retryTimer);
            // Clear spinner while waiting for backoff retry, keeping optimistic segments
            this.reconcileAndEmit(st);
            st.retryTimer = setTimeout(() => {
              st.retryTimer = null;
              this.pumpAll();
            }, delay);
          } else {
            // Exhausted retries: keep optimistic segments, clear spinner, notify once
            this.emitIfChanged(st, st.lastEmitted ?? [], false);
            this.onTransientFailure?.(
              'Routing service is temporarily busy — click or drag a waypoint to retry.'
            );
          }
        } else {
          this.reconcileAndEmit(st);
        }
      });
  }
}

/**
 * Helper used to verify whether two RouteSegment arrays are identical by element reference.
 */
export function areSegmentArraysIdentical(a: RouteSegment[], b: RouteSegment[]): boolean {
  return a.length === b.length && a.every((s, idx) => s === b[idx]);
}

export { buildLegKey, buildSegmentKey };
