import type {
  ApiKeysConfig,
  RouteSegment,
  RoutingMode,
  RoutingPreferences,
  Sport,
  Waypoint,
} from '../types/route';
import { haversineMeters } from './geo';
import {
  buildLegKey,
  buildPlaceholderSegment,
  buildSegmentKey,
  getExitBearing,
  getImmediateSegments,
  getMaxChunkSize,
  isAbortError,
  isTransientRoutingError,
  isUnroutableError,
  routeContiguousRun,
} from './routing';

const MANUAL_STITCH_MAX_SNAP_METERS = 75;

function stitchManualCoords(
  origCoords: [number, number, number][],
  start: [number, number, number],
  end: [number, number, number],
  preserveInteriorElev: boolean
): [number, number, number][] {
  if (preserveInteriorElev && origCoords.length > 2) {
    const lastIdx = origCoords.length - 1;
    return origCoords.map((c, idx) => {
      const t = idx / lastIdx;
      const elev = idx === 0 ? start[2] : idx === lastIdx ? end[2] : c[2];
      return [
        start[0] + (end[0] - start[0]) * t,
        start[1] + (end[1] - start[1]) * t,
        elev,
      ];
    });
  }
  const dist = haversineMeters(start[0], start[1], end[0], end[1]);
  const steps = Math.max(2, Math.min(200, Math.ceil(dist / 30)));
  const out: [number, number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    out.push([
      start[0] + (end[0] - start[0]) * t,
      start[1] + (end[1] - start[1]) * t,
      start[2] + (end[2] - start[2]) * t,
    ]);
  }
  return out;
}

function pathMeters(coords: readonly [number, number, number][]): number {
  let sum = 0;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1]!;
    const b = coords[i]!;
    sum += haversineMeters(a[0], a[1], b[0], b[1]);
  }
  return sum;
}

/** An imported exact leg follows its own line; a drawn manual leg is straight between its ends. */
function followsOwnLine(coords: readonly [number, number, number][]): boolean {
  const first = coords[0];
  const last = coords[coords.length - 1];
  if (!first || !last || coords.length < 3) return false;
  return pathMeters(coords) > haversineMeters(first[0], first[1], last[0], last[1]) * 1.0005 + 0.5;
}

export interface VariantInput {
  id: string;
  waypoints: Waypoint[];
  prefs: RoutingPreferences;
}

/**
 * Why some legs are still drawn as straight placeholder lines after routing gave up:
 * `service` (the routing service kept failing) or `unroutable` (no path between the points).
 * Null while everything routed or work is still in progress.
 */
export type RoutingFailure = 'service' | 'unroutable' | null;

export interface RouteEngineOptions {
  keys: ApiKeysConfig;
  onSegments: (
    variantId: string,
    segments: RouteSegment[],
    routing: boolean,
    failure?: RoutingFailure
  ) => void;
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
  lastEmittedFailure: RoutingFailure;
  /** Stable placeholders keyed by endpointKey so untouched missing legs keep object identity */
  placeholders: Map<string, RouteSegment>;
  /** Transient geometry-only segments (elevationPending: true) keyed by endpointKey */
  pendingGeometry: Map<string, RouteSegment>;
  /** Memoized manual segments stitched to neighboring snapped Trail/Direct endpoints */
  stitchedManual: Map<string, RouteSegment>;
  inFlight: Set<InFlightRun>;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryAttempt: number;
  retryExhausted: boolean;
  /** Set with retryExhausted: the kind of failure that halted automatic routing. */
  failureKind: 'service' | 'unroutable';
  transientToastShown: boolean;
}

function makePrefsKey(prefs: RoutingPreferences): string {
  return `${prefs.preferLaneways ? '1' : '0'}|${prefs.preferRoads ? '1' : '0'}|${prefs.preferHills ? '1' : '0'}`;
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
          lastEmittedFailure: null,
          placeholders: new Map(),
          pendingGeometry: new Map(),
          stitchedManual: new Map(),
          inFlight: new Set(),
          debounceTimer: null,
          retryTimer: null,
          retryAttempt: 0,
          retryExhausted: false,
          failureKind: 'service',
          transientToastShown: false,
        };
        this.variants.set(input.id, st);
      } else {
        const waypointsChanged =
          st.waypoints.length !== input.waypoints.length ||
          st.waypoints.some((w, idx) => {
            const incoming = input.waypoints[idx];
            return !incoming || !sameWaypointCoord(w, incoming);
          });
        const prefsChanged = st.prefsKey !== nextPrefsKey;

        st.waypoints = input.waypoints;
        st.prefs = input.prefs;
        st.prefsKey = nextPrefsKey;

        if (sportChanged || prefsChanged || waypointsChanged) {
          // Reset transient backoff when the user makes a fresh edit
          st.retryAttempt = 0;
          st.retryExhausted = false;
          st.transientToastShown = false;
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
        if (!snapWp) continue;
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
      st.stitchedManual.clear();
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
      const wpFrom = wps[i];
      const wpTo = wps[i + 1];
      if (!status || !epKey || !ctxKey || !wpFrom || !wpTo) continue;

      if (status === 'fresh') {
        st.placeholders.delete(epKey);
        st.pendingGeometry.delete(epKey);
        const freshSeg = imm.segments[i];
        if (freshSeg) {
          display[i] = freshSeg;
          continue;
        }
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

      const staleSeg = imm.segments[i];
      if (status === 'stale' && staleSeg) {
        st.placeholders.delete(epKey);
        display[i] = staleSeg;
        continue;
      }

      // Reuse existing placeholder by endpointKey to keep object identity stable across appends
      let ph = st.placeholders.get(epKey);
      if (!ph) {
        ph = buildPlaceholderSegment(wpFrom, wpTo, this.sport, ctxKey);
        st.placeholders.set(epKey, ph);
      }
      display[i] = ph;
    }

    const stitched = this.stitchManualTransitions(st, display);
    const canScheduleMore = hasUncoveredDirty && !st.retryExhausted;
    const isRouting = st.inFlight.size > 0 || (canScheduleMore && st.retryTimer === null);
    const failure: RoutingFailure =
      st.retryExhausted && hasUncoveredDirty && st.inFlight.size === 0 ? st.failureKind : null;
    this.emitIfChanged(st, stitched, isRouting, failure);
    return { needsNetwork: canScheduleMore };
  }

  /**
   * Anchors `manual` leg endpoints to the snapped road/trail vertex of adjacent
   * non-manual legs (within 75 m, matching waypoint marker snapping in MapCanvas).
   * Eliminates floating gaps when transitioning Trail/Direct <-> Manual.
   */
  private stitchManualTransitions(st: VariantState, display: RouteSegment[]): RouteSegment[] {
    const usedCacheKeys = new Set<string>();
    let out: RouteSegment[] | null = null;

    for (let i = 0; i < display.length; i++) {
      const seg = display[i];
      if (!seg || seg.mode !== 'manual' || seg.coords.length < 2) continue;

      const origStart = seg.coords[0]!;
      const origEnd = seg.coords[seg.coords.length - 1]!;
      let startAnchor = origStart;
      let endAnchor = origEnd;
      let changed = false;

      const prevSeg = i > 0 ? display[i - 1] : undefined;
      if (prevSeg && prevSeg.mode !== 'manual' && prevSeg.coords.length >= 2) {
        const prevEnd = prevSeg.coords[prevSeg.coords.length - 1]!;
        const gap = haversineMeters(origStart[0], origStart[1], prevEnd[0], prevEnd[1]);
        if (gap > 0.5 && gap <= MANUAL_STITCH_MAX_SNAP_METERS) {
          startAnchor = [
            prevEnd[0],
            prevEnd[1],
            !prevSeg.elevationPending ? prevEnd[2] : origStart[2],
          ];
          changed = true;
        }
      }

      const nextSeg = i + 1 < display.length ? display[i + 1] : undefined;
      if (nextSeg && nextSeg.mode !== 'manual' && nextSeg.coords.length >= 2) {
        const nextStart = nextSeg.coords[0]!;
        const gap = haversineMeters(origEnd[0], origEnd[1], nextStart[0], nextStart[1]);
        if (gap > 0.5 && gap <= MANUAL_STITCH_MAX_SNAP_METERS) {
          endAnchor = [
            nextStart[0],
            nextStart[1],
            !nextSeg.elevationPending ? nextStart[2] : origEnd[2],
          ];
          changed = true;
        }
      }

      if (!changed) continue;

      const cacheKey = `${seg.key}|${startAnchor[0].toFixed(6)},${startAnchor[1].toFixed(6)},${startAnchor[2].toFixed(1)}|${endAnchor[0].toFixed(6)},${endAnchor[1].toFixed(6)},${endAnchor[2].toFixed(1)}|${seg.elevationPending ? 'p' : 'e'}|${seg.coords.length}`;
      usedCacheKeys.add(cacheKey);

      let stitchedSeg = st.stitchedManual.get(cacheKey);
      if (!stitchedSeg) {
        // An exact leg keeps its line and gains a short hop to its neighbour; redrawing it straight
        // would throw the imported track away.
        const exact = followsOwnLine(seg.coords);
        const coords = exact
          ? [
              ...(startAnchor === origStart ? [] : [startAnchor]),
              ...seg.coords,
              ...(endAnchor === origEnd ? [] : [endAnchor]),
            ]
          : stitchManualCoords(seg.coords, startAnchor, endAnchor, !seg.elevationPending);
        const distanceMeters = exact
          ? Math.round((seg.distanceMeters + pathMeters([startAnchor, origStart]) + pathMeters([origEnd, endAnchor])) * 10) / 10
          : Math.round(haversineMeters(startAnchor[0], startAnchor[1], endAnchor[0], endAnchor[1]));
        stitchedSeg = {
          ...seg,
          coords,
          distanceMeters,
        };
        st.stitchedManual.set(cacheKey, stitchedSeg);
      }

      if (!out) out = display.slice();
      out[i] = stitchedSeg;
    }

    for (const key of st.stitchedManual.keys()) {
      if (!usedCacheKeys.has(key)) st.stitchedManual.delete(key);
    }

    return out ?? display;
  }

  private emitIfChanged(
    st: VariantState,
    next: RouteSegment[],
    routing: boolean,
    failure: RoutingFailure = null
  ): void {
    const prev = st.lastEmitted;
    if (
      prev !== null &&
      st.lastEmittedRouting === routing &&
      st.lastEmittedFailure === failure &&
      prev.length === next.length &&
      prev.every((seg, idx) => seg === next[idx])
    ) {
      return;
    }
    st.lastEmitted = next;
    st.lastEmittedRouting = routing;
    st.lastEmittedFailure = failure;
    this.onSegments(st.id, next, routing, failure);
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
    if (st.retryTimer || st.retryExhausted) return; // Waiting on backoff timer or halted after exhaustion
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
    if (st.retryTimer !== null || st.retryExhausted) return;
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
      const epKey = imm.endpointKeys[i];
      if (!epKey || imm.statuses[i] === 'fresh' || coveredEndpoints.has(epKey)) {
        i++;
        continue;
      }

      const destWp = wps[i + 1];
      if (!destWp) break;
      const mode = destWp.modeFromPrev;
      let end = i;
      while (end + 1 < legCount && end + 1 - i + 1 <= maxChunk) {
        const nextEp = imm.endpointKeys[end + 1];
        const nextDest = wps[end + 2];
        if (
          !nextEp ||
          !nextDest ||
          imm.statuses[end + 1] === 'fresh' ||
          coveredEndpoints.has(nextEp) ||
          nextDest.modeFromPrev !== mode
        ) {
          break;
        }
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
          const ep = endpointKeys[idx];
          if (seg && ep) {
            st.pendingGeometry.set(ep, seg);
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

        // A succeeding run proves upstream is healthy: reset backoff and clear any stale retry timer
        st.retryAttempt = 0;
        st.retryExhausted = false;
        if (st.retryTimer) {
          clearTimeout(st.retryTimer);
          st.retryTimer = null;
        }

        // Only forward segments that match the current context (avoid syncing stale keys if appended mid-flight)
        const activeKeys = this.getActiveKeysAcrossAllVariants();
        const activeKeySet = new Set(activeKeys);
        const toSync = syncSegments.filter(
          (seg) => !seg.elevationPending && activeKeySet.has(seg.key)
        );
        if (toSync.length > 0) {
          this.onComputed(toSync, activeKeys);
        }

        this.reconcileAndEmit(st);
        // Pump immediately: handles any append that arrived in flight or unblocks waiting variants
        this.pumpAll();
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
          if (st.retryExhausted) {
            // Another concurrent run already exhausted retries & notified — just sync spinner state
            this.reconcileAndEmit(st);
            return;
          }
          const delay = this.retryBackoffMs[st.retryAttempt];
          if (delay !== undefined) {
            st.retryAttempt++;
            if (st.retryTimer) clearTimeout(st.retryTimer);
            // Set retryTimer BEFORE reconcileAndEmit so the routing spinner clears during backoff
            st.retryTimer = setTimeout(() => {
              st.retryTimer = null;
              this.pumpAll();
            }, delay);
            this.reconcileAndEmit(st);
          } else {
            // Exhausted retries: halt automatic retries until user edits or retries, clear timers & spinner
            st.retryExhausted = true;
            st.failureKind = 'service';
            if (st.debounceTimer) {
              clearTimeout(st.debounceTimer);
              st.debounceTimer = null;
            }
            if (st.retryTimer) {
              clearTimeout(st.retryTimer);
              st.retryTimer = null;
            }
            this.reconcileAndEmit(st);
            if (!st.transientToastShown) {
              st.transientToastShown = true;
              this.onTransientFailure?.(
                'Routing service is temporarily busy — click or drag a waypoint to retry.'
              );
            }
          }
        } else {
          // Not worth retrying automatically (no path, or a hard error): stop here so the
          // spinner clears, and report it until the user edits the route or presses Retry.
          st.retryExhausted = true;
          st.failureKind = isUnroutableError(err) ? 'unroutable' : 'service';
          if (st.debounceTimer) {
            clearTimeout(st.debounceTimer);
            st.debounceTimer = null;
          }
          this.reconcileAndEmit(st);
        }
      });
  }

  /** Clears a halted failure on every variant and routes the missing legs again. */
  retryFailed(): void {
    if (this.disposed) return;
    for (const st of this.variants.values()) {
      if (!st.retryExhausted) continue;
      st.retryAttempt = 0;
      st.retryExhausted = false;
      st.transientToastShown = false;
      if (st.retryTimer) {
        clearTimeout(st.retryTimer);
        st.retryTimer = null;
      }
      this.reconcileAndEmit(st);
    }
    this.pumpAll();
  }
}

/**
 * Helper used to verify whether two RouteSegment arrays are identical by element reference.
 */
export function areSegmentArraysIdentical(a: RouteSegment[], b: RouteSegment[]): boolean {
  return a.length === b.length && a.every((s, idx) => s === b[idx]);
}

export { buildLegKey, buildSegmentKey };
