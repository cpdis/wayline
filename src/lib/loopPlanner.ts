/**
 * Smart Loop Generator orchestration (plan Part B, Wave 3 item 10). Pure apart from the injected
 * router, so it is tested with fake routers.
 *
 *   generateLoopCandidates (geometry) → route each candidate → if outside ±8%, rescaleLoop once and
 *   route again → keep the closer result → name it.
 *
 * Degenerate results (the routed loop mostly retraces itself, i.e. an out-and-back collapse, the
 * routed distance is wildly off, or a leg fell back to a straight line) and routing failures move
 * the loop ONCE to a different bearing before that candidate is given up. A candidate that still
 * fails is dropped and reported; only when every candidate fails does the run reject.
 *
 * Routing-call bound (router calls; with `routeLoopWaypoints` each is one `/api/route` request plus
 * at most one `/api/elevation` request):
 *   per candidate ≤ 3 — first bearing fails, rotated bearing, one rescale of the rotated loop.
 *     (A first bearing that routes is never rotated: at most route + rescale = 2.)
 *   per generation ≤ candidateCount × 3, and never more than `maxRouterCalls` (default 12):
 *     Trails / Roads / Laneways: 3 candidates → ≤ 9; Flat / Hilly: 4 candidates → ≤ 12.
 */
import type {
  DistanceUnit,
  RouteSegment,
  RoutingMode,
  RoutingPreferences,
  Sport,
  Waypoint,
} from '../types/route';
import { haversineMeters } from './geo';
import {
  DEFAULT_LOOP_TOLERANCE,
  generateLoopCandidates,
  isWithinTolerance,
  rescaleLoop,
  suggestLoopName,
  type LngLat,
  type LoopCandidate,
} from './loopGenerator';

export type LoopPreference = 'trails' | 'roads' | 'laneways' | 'hilly' | 'flat';

export const LOOP_PREFERENCES: readonly LoopPreference[] = ['trails', 'roads', 'laneways', 'hilly', 'flat'];

export interface LoopPreferencePlan {
  label: string;
  /** Word used in the suggested name, e.g. "North Trail Loop 10.2 km". */
  kind: string;
  /** Routing mode of every leg. */
  mode: RoutingMode;
  /** Exactly what the variant is created with (all three set, so nothing inherits room settings). */
  prefs: Required<RoutingPreferences>;
  /** Candidates generated; when more than 3, the best 3 by `rank` are kept. */
  candidateCount: number;
  rank: 'none' | 'lowest-ascent' | 'highest-ascent';
  /** True when the router has no real lever for this preference and the result is only ranked. */
  bestEffort: boolean;
  /** One line for the UI explaining what the preference really does. */
  note: string;
}

/**
 * Preference → what the routing layer (src/lib/routing.ts, buildValhallaRunPayload) really does.
 * - Trails: `trail` mode = Valhalla's popular-path tuning (tracks and footpaths favoured).
 * - Roads: `preferRoads` (pedestrian: high walkway/sidewalk factors; bike: Road bicycle, use_roads 0.95).
 * - Laneways: `preferLaneways` (alleys, service lanes and tracks favoured).
 * - Hilly: `preferHills` sets Valhalla `use_hills` to 1.0, which only stops hills being AVOIDED; it
 *   does not seek climbs. So 4 candidates are routed and the 3 with the most ascent are kept.
 * - Flat: there is no "avoid hills" lever in RoutingPreferences, so 4 candidates are routed with
 *   default settings and the 3 with the least ascent are kept.
 */
export const LOOP_PREFERENCE_PLANS: Record<LoopPreference, LoopPreferencePlan> = {
  trails: {
    label: 'Trails',
    kind: 'Trail Loop',
    mode: 'trail',
    prefs: { preferLaneways: false, preferRoads: false, preferHills: false },
    candidateCount: 3,
    rank: 'none',
    bestEffort: false,
    note: 'Favours footpaths, tracks and popular trails.',
  },
  roads: {
    label: 'Roads',
    kind: 'Road Loop',
    mode: 'trail',
    prefs: { preferLaneways: false, preferRoads: true, preferHills: false },
    candidateCount: 3,
    rank: 'none',
    bestEffort: false,
    note: 'Sticks to roads and their footpaths.',
  },
  laneways: {
    label: 'Laneways',
    kind: 'Laneway Loop',
    mode: 'trail',
    prefs: { preferLaneways: true, preferRoads: false, preferHills: false },
    candidateCount: 3,
    rank: 'none',
    bestEffort: false,
    note: 'Favours alleys, lanes and cut-throughs.',
  },
  hilly: {
    label: 'Hilly',
    kind: 'Hilly Loop',
    mode: 'trail',
    prefs: { preferLaneways: false, preferRoads: false, preferHills: true },
    candidateCount: 4,
    rank: 'highest-ascent',
    bestEffort: true,
    note: 'Best effort: hills are not avoided, and the 3 loops with the most climbing are kept.',
  },
  flat: {
    label: 'Flat',
    kind: 'Flat Loop',
    mode: 'trail',
    prefs: { preferLaneways: false, preferRoads: false, preferHills: false },
    candidateCount: 4,
    rank: 'lowest-ascent',
    bestEffort: true,
    note: 'Best effort: the 3 loops with the least climbing are kept.',
  },
};

/** Target-distance bounds per sport, in meters. */
export const LOOP_DISTANCE_BOUNDS: Record<Sport, { min: number; max: number; defaultMeters: number }> = {
  run: { min: 1000, max: 60000, defaultMeters: 10000 },
  bike: { min: 5000, max: 200000, defaultMeters: 40000 },
};

export const DEFAULT_MAX_ROUTER_CALLS = 12;
export const DEFAULT_LOOP_CONCURRENCY = 2;
/** Share of the routed length that runs back over itself above which a loop is degenerate. */
export const MAX_RETRACE_SHARE = 0.5;
/** Routed/target ratios outside this range are "wildly off": the one-shot rescale cannot fix them. */
export const DEGENERATE_RATIO_RANGE: readonly [number, number] = [0.4, 2.5];

/** Routes one closed loop. Returns one segment per leg, in order (keys = room cache keys). */
export type LoopRouter = (
  waypoints: Waypoint[],
  options: { mode: RoutingMode; prefs: Required<RoutingPreferences>; signal: AbortSignal }
) => Promise<RouteSegment[]>;

export interface PlannedLoop {
  /** Candidate id of the loop that was finally kept, e.g. `loop-1-b120`. */
  id: string;
  index: number;
  bearingDegrees: number;
  name: string;
  waypoints: Waypoint[];
  segments: RouteSegment[];
  /** [lng, lat] line for previews. */
  coords: [number, number][];
  distanceMeters: number;
  ascentMeters: number;
  targetDistanceMeters: number;
  withinTolerance: boolean;
  rescaled: boolean;
  /** The first bearing failed or was degenerate and the loop was moved. */
  rotated: boolean;
  retraceShare: number;
}

export type LoopFailureReason = 'unroutable' | 'degenerate' | 'transient' | 'budget';

export interface LoopFailure {
  index: number;
  bearingDegrees: number;
  reason: LoopFailureReason;
  message: string;
}

export interface LoopPlanProgress {
  routerCalls: number;
  maxRouterCalls: number;
  candidatesDone: number;
  candidateCount: number;
}

export interface LoopPlanInput {
  start: LngLat;
  targetDistanceMeters: number;
  preference: LoopPreference;
  sport: Sport;
  unit?: DistanceUnit;
  router: LoopRouter;
  signal?: AbortSignal;
  concurrency?: number;
  maxRouterCalls?: number;
  seedBearing?: number;
  tolerance?: number;
  createId?: () => string;
  onProgress?: (progress: LoopPlanProgress) => void;
}

export interface LoopPlanResult {
  loops: PlannedLoop[];
  failures: LoopFailure[];
  routerCalls: number;
  plan: LoopPreferencePlan;
}

export class LoopPlanError extends Error {
  readonly failures: LoopFailure[];
  readonly routerCalls: number;
  constructor(message: string, failures: LoopFailure[], routerCalls: number) {
    super(message);
    this.name = 'LoopPlanError';
    this.failures = failures;
    this.routerCalls = routerCalls;
  }
}

function abortError(): Error {
  if (typeof DOMException !== 'undefined') return new DOMException('Loop generation aborted', 'AbortError');
  const err = new Error('Loop generation aborted');
  err.name = 'AbortError';
  return err;
}

function isAbort(err: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (err instanceof Error && err.name === 'AbortError');
}

function classifyError(err: unknown): LoopFailureReason {
  const kind = (err as { kind?: unknown } | null)?.kind;
  return kind === 'transient' ? 'transient' : 'unroutable';
}

/** Clamps a target to the sport's bounds. */
export function clampLoopTarget(meters: number, sport: Sport): number {
  const b = LOOP_DISTANCE_BOUNDS[sport];
  if (!Number.isFinite(meters)) return b.defaultMeters;
  return Math.min(b.max, Math.max(b.min, meters));
}

/** Concatenated [lng, lat] line of consecutive segments, without duplicate joints. */
export function segmentsToLine(segments: readonly RouteSegment[]): [number, number][] {
  const out: [number, number][] = [];
  for (const seg of segments) {
    for (const [lng, lat] of seg.coords) {
      const last = out[out.length - 1];
      if (last && last[0] === lng && last[1] === lat) continue;
      out.push([lng, lat]);
    }
  }
  return out;
}

/**
 * Share (0–1) of a line's length that runs within `nearMeters` of another part of the same line
 * that is more than `gapMeters` away along the line. An out-and-back scores close to 1; a clean
 * loop close to 0 (only the shared start/finish area counts).
 */
export function retraceShare(
  line: readonly [number, number][],
  options: { nearMeters?: number; gapMeters?: number } = {}
): number {
  const near = options.nearMeters ?? 25;
  const gap = options.gapMeters ?? 250;
  if (line.length < 2) return 0;
  let total = 0;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1] as [number, number];
    const b = line[i] as [number, number];
    total += haversineMeters(a[0], a[1], b[0], b[1]);
  }
  if (total <= gap) return 0;

  // Resample evenly so long straight edges count as much as dense curvy ones.
  const step = Math.max(10, total / 4000);
  const samples: Array<{ lng: number; lat: number; at: number }> = [];
  let along = 0;
  let nextAt = 0;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1] as [number, number];
    const b = line[i] as [number, number];
    const len = haversineMeters(a[0], a[1], b[0], b[1]);
    if (len <= 0) continue;
    while (nextAt <= along + len) {
      const t = (nextAt - along) / len;
      samples.push({ lng: a[0] + (b[0] - a[0]) * t, lat: a[1] + (b[1] - a[1]) * t, at: nextAt });
      nextAt += step;
    }
    along += len;
  }
  if (samples.length < 2) return 0;

  const lat0 = (samples[0] as { lat: number }).lat;
  const cellLat = near / 111320;
  const cellLng = near / (111320 * Math.max(0.05, Math.cos((lat0 * Math.PI) / 180)));
  const grid = new Map<string, number[]>();
  const cellOf = (s: { lng: number; lat: number }) =>
    [Math.floor(s.lng / cellLng), Math.floor(s.lat / cellLat)] as const;
  samples.forEach((s, idx) => {
    const [cx, cy] = cellOf(s);
    const key = `${cx}:${cy}`;
    const list = grid.get(key);
    if (list) list.push(idx);
    else grid.set(key, [idx]);
  });

  let retraced = 0;
  for (const s of samples) {
    const [cx, cy] = cellOf(s);
    let hit = false;
    for (let dx = -1; dx <= 1 && !hit; dx++) {
      for (let dy = -1; dy <= 1 && !hit; dy++) {
        const list = grid.get(`${cx + dx}:${cy + dy}`);
        if (!list) continue;
        for (const j of list) {
          const o = samples[j] as { lng: number; lat: number; at: number };
          if (Math.abs(o.at - s.at) <= gap) continue;
          if (haversineMeters(s.lng, s.lat, o.lng, o.lat) <= near) {
            hit = true;
            break;
          }
        }
      }
    }
    if (hit) retraced++;
  }
  return retraced / samples.length;
}

interface RoutedAttempt {
  candidate: LoopCandidate;
  waypoints: Waypoint[];
  segments: RouteSegment[];
  coords: [number, number][];
  distanceMeters: number;
  ascentMeters: number;
  retraceShare: number;
}

type AttemptOutcome =
  | { ok: true; attempt: RoutedAttempt }
  | { ok: false; reason: LoopFailureReason; message: string };

/** Why a routed attempt is unusable, or null when it is a real loop. */
export function degenerateReason(
  attempt: Pick<RoutedAttempt, 'segments' | 'distanceMeters' | 'retraceShare'>,
  targetMeters: number
): string | null {
  if (attempt.segments.some((s) => s.mode === 'manual' || s.provider === 'manual')) {
    return 'part of the loop could not be routed (straight-line fallback)';
  }
  const ratio = attempt.distanceMeters / targetMeters;
  if (!(ratio >= DEGENERATE_RATIO_RANGE[0] && ratio <= DEGENERATE_RATIO_RANGE[1])) {
    return `routed distance is ${Math.round(ratio * 100)}% of the target`;
  }
  if (attempt.retraceShare > MAX_RETRACE_SHARE) {
    return `the loop retraces ${Math.round(attempt.retraceShare * 100)}% of itself (out-and-back)`;
  }
  return null;
}

/**
 * Plans loops. Rejects with an AbortError when `signal` aborts, and with {@link LoopPlanError}
 * when no candidate produced a usable loop.
 */
export async function planLoops(input: LoopPlanInput): Promise<LoopPlanResult> {
  const plan = LOOP_PREFERENCE_PLANS[input.preference];
  if (!plan) throw new RangeError(`Unknown loop preference: ${String(input.preference)}`);
  const signal = input.signal ?? new AbortController().signal;
  if (signal.aborted) throw abortError();

  const target = input.targetDistanceMeters;
  const tolerance = input.tolerance ?? DEFAULT_LOOP_TOLERANCE;
  const maxRouterCalls = Math.max(1, Math.floor(input.maxRouterCalls ?? DEFAULT_MAX_ROUTER_CALLS));
  const concurrency = Math.max(1, Math.floor(input.concurrency ?? DEFAULT_LOOP_CONCURRENCY));
  const unit = input.unit ?? 'km';
  let seq = 0;
  const createId = input.createId ?? (() => `wp_loop${(seq++).toString(36)}`);
  const count = plan.candidateCount;
  const seed = input.seedBearing ?? 0;
  // Halfway between neighbouring candidates, so a moved loop never lands on another one's bearing.
  const rotationStep = 360 / (count * 2);

  const candidates = generateLoopCandidates({
    start: input.start,
    targetDistanceMeters: target,
    count,
    seedBearing: seed,
  });

  let routerCalls = 0;
  let candidatesDone = 0;
  const report = () =>
    input.onProgress?.({ routerCalls, maxRouterCalls, candidatesDone, candidateCount: count });

  const toWaypoints = (c: LoopCandidate): Waypoint[] =>
    c.waypoints.map((p) => ({ id: createId(), lng: p.lng, lat: p.lat, modeFromPrev: plan.mode }));

  const attempt = async (candidate: LoopCandidate): Promise<AttemptOutcome> => {
    if (routerCalls >= maxRouterCalls) {
      return { ok: false, reason: 'budget', message: 'routing budget for this run used up' };
    }
    routerCalls++;
    report();
    const waypoints = toWaypoints(candidate);
    let segments: RouteSegment[];
    try {
      segments = await input.router(waypoints, { mode: plan.mode, prefs: { ...plan.prefs }, signal });
    } catch (err) {
      if (isAbort(err, signal)) throw abortError();
      return {
        ok: false,
        reason: classifyError(err),
        message: err instanceof Error ? err.message : 'routing failed',
      };
    }
    if (signal.aborted) throw abortError();
    if (segments.length !== waypoints.length - 1) {
      return { ok: false, reason: 'unroutable', message: 'router returned the wrong number of legs' };
    }
    const coords = segmentsToLine(segments);
    const routed: RoutedAttempt = {
      candidate,
      waypoints,
      segments,
      coords,
      distanceMeters: segments.reduce((sum, s) => sum + s.distanceMeters, 0),
      ascentMeters: segments.reduce((sum, s) => sum + s.ascentMeters, 0),
      retraceShare: retraceShare(coords),
    };
    const why = degenerateReason(routed, target);
    if (why) return { ok: false, reason: 'degenerate', message: why };
    return { ok: true, attempt: routed };
  };

  const runCandidate = async (
    base: LoopCandidate
  ): Promise<{ loop: PlannedLoop } | { failure: LoopFailure }> => {
    let candidate = base;
    let rotated = false;
    let first = await attempt(candidate);
    if (!first.ok && first.reason !== 'budget') {
      // Move the loop once: halfway towards the next candidate's bearing.
      const moved = generateLoopCandidates({
        start: input.start,
        targetDistanceMeters: target,
        count: 1,
        seedBearing: base.bearingDegrees + rotationStep,
        shapes: [base.shape],
      })[0] as LoopCandidate;
      candidate = {
        ...moved,
        index: base.index,
        id: moved.id.replace(/^loop-0-/, `loop-${base.index}-`),
      };
      rotated = true;
      const retry = await attempt(candidate);
      if (!retry.ok) {
        return {
          failure: {
            index: base.index,
            bearingDegrees: base.bearingDegrees,
            reason: retry.reason === 'budget' ? first.reason : retry.reason,
            message: `${first.message}; after moving the loop: ${retry.message}`,
          },
        };
      }
      first = retry;
    }
    if (!first.ok) {
      return {
        failure: { index: base.index, bearingDegrees: base.bearingDegrees, reason: first.reason, message: first.message },
      };
    }

    let best = first.attempt;
    let rescaled = false;
    if (!isWithinTolerance(best.distanceMeters, target, tolerance)) {
      const scaled = rescaleLoop(best.candidate, best.distanceMeters, target);
      const second = await attempt(scaled);
      if (
        second.ok &&
        Math.abs(second.attempt.distanceMeters - target) < Math.abs(best.distanceMeters - target)
      ) {
        best = second.attempt;
        rescaled = true;
      }
    }

    const name = suggestLoopName({
      bearingDegrees: best.candidate.bearingDegrees,
      distanceMeters: best.distanceMeters,
      unit,
      kind: plan.kind,
    });
    return {
      loop: {
        id: best.candidate.id,
        index: base.index,
        bearingDegrees: best.candidate.bearingDegrees,
        name,
        waypoints: best.waypoints,
        segments: best.segments,
        coords: best.coords,
        distanceMeters: best.distanceMeters,
        ascentMeters: best.ascentMeters,
        targetDistanceMeters: target,
        withinTolerance: isWithinTolerance(best.distanceMeters, target, tolerance),
        rescaled,
        rotated,
        retraceShare: best.retraceShare,
      },
    };
  };

  // Limited-concurrency pool, results kept in candidate order.
  const results: Array<{ loop: PlannedLoop } | { failure: LoopFailure } | undefined> = new Array(count);
  let next = 0;
  const worker = async () => {
    while (next < candidates.length) {
      const i = next++;
      if (signal.aborted) throw abortError();
      results[i] = await runCandidate(candidates[i] as LoopCandidate);
      candidatesDone++;
      report();
    }
  };
  report();
  await Promise.all(Array.from({ length: Math.min(concurrency, count) }, () => worker()));
  if (signal.aborted) throw abortError();

  let loops: PlannedLoop[] = [];
  const failures: LoopFailure[] = [];
  for (const r of results) {
    if (!r) continue;
    if ('loop' in r) loops.push(r.loop);
    else failures.push(r.failure);
  }

  if (loops.length === 0) {
    const reasons = new Set(failures.map((f) => f.reason));
    const message = reasons.has('transient') && reasons.size === 1
      ? 'The routing service did not answer. Check your connection and try again.'
      : 'No loop could be routed from this start point. Try another start, distance or preference.';
    throw new LoopPlanError(message, failures, routerCalls);
  }

  if (plan.rank !== 'none') {
    const dir = plan.rank === 'lowest-ascent' ? 1 : -1;
    loops = [...loops]
      .sort(
        (a, b) =>
          Number(b.withinTolerance) - Number(a.withinTolerance) ||
          dir * (a.ascentMeters - b.ascentMeters) ||
          a.index - b.index
      )
      .slice(0, 3);
  }

  // Names must differ: they become variant names side by side.
  const seen = new Map<string, number>();
  loops = loops.map((loop) => {
    const n = (seen.get(loop.name) ?? 0) + 1;
    seen.set(loop.name, n);
    return n === 1 ? loop : { ...loop, name: `${loop.name} (${n})` };
  });

  return { loops, failures, routerCalls, plan };
}
