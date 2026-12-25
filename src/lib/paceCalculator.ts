/**
 * Race-day pace planner: grade-adjusted splits, finish time and ETAs at arbitrary points.
 *
 * Model (running): Minetti et al. (2002), "Energy cost of walking and running at extreme
 * uphill and downhill slopes", J Appl Physiol 93(3):1039–1046. Their 5th-order polynomial
 * fit for the energy cost of running (J·kg⁻¹·m⁻¹) as a function of gradient i (rise/run):
 *
 *   Cr(i) = 155.4 i⁵ − 30.4 i⁴ − 43.3 i³ + 46.3 i² + 19.5 i + 3.6      valid for −0.45 ≤ i ≤ 0.45
 *
 * We assume the runner holds a constant metabolic power, so the time to cover a stretch is
 * proportional to its energy cost: pace(i) = flatPace × Cr(i) / Cr(0). Gradients are clamped
 * to the ±45% validity range. Known caveat: constant-metabolic-power over-rewards moderate
 * descents (Cr(−10%)/Cr(0) ≈ 0.6) compared with what most runners achieve in practice.
 *
 * Model (cycling): Minetti's curve is for running and does NOT apply to cycling. Bikes use a
 * separate, deliberately simple heuristic time-ratio model, see {@link bikeTimeRatio}.
 *
 * Time integration: the route is resampled on a fine grid (default 5 m), elevation is smoothed
 * over a centred window (default 50 m) so DEM noise does not inflate the time, and pace is held
 * constant within each grid cell. Cumulative time is therefore piecewise linear in distance, and
 * split times / ETAs are exact under the model (no further approximation).
 */
import type { DistanceUnit, Sport } from '../types/route';
import { formatDistance, formatElevation } from './geo';
import {
  buildGradeProfile,
  buildRoutePath,
  interpolateSeries,
  projectOntoPath,
  type GradeProfile,
  type RouteCoordInput,
  type RoutePath,
} from './routeProfile';

export const METERS_PER_KM = 1000;
export const METERS_PER_MILE = 1609.344;

export function unitMeters(unit: DistanceUnit): number {
  return unit === 'mi' ? METERS_PER_MILE : METERS_PER_KM;
}

// ---------------------------------------------------------------------------
// Cost models
// ---------------------------------------------------------------------------

/** Validity range of the Minetti (2002) fit, as a fraction (±45%). */
export const MINETTI_MAX_GRADE = 0.45;

/** Minetti et al. (2002) energy cost of running, J·kg⁻¹·m⁻¹, gradient as a fraction (clamped ±0.45). */
export function minettiCostOfRunning(gradeFraction: number): number {
  const g = Number.isFinite(gradeFraction) ? gradeFraction : 0;
  const i = Math.max(-MINETTI_MAX_GRADE, Math.min(MINETTI_MAX_GRADE, g));
  return ((((155.4 * i - 30.4) * i - 43.3) * i + 46.3) * i + 19.5) * i + 3.6;
}

/** Minetti cost normalised so flat ground = 1 (a time / pace multiplier for running). */
export function minettiCostRatio(gradeFraction: number): number {
  return minettiCostOfRunning(gradeFraction) / 3.6;
}

/**
 * Cycling time multiplier (flat = 1). A plain-speed heuristic, NOT a physiological model:
 * - climbing: +10% time per 1% grade (8% grade ≈ 1.8× slower than flat speed);
 * - descending: −4% time per 1% grade, floored at 0.6 (top speed ≈ 1.67× flat; braking,
 *   corners and safety cap the gain).
 * Gradients are clamped to ±45% like the running model.
 */
export function bikeTimeRatio(gradeFraction: number): number {
  const g = Number.isFinite(gradeFraction) ? gradeFraction : 0;
  const pct = Math.max(-45, Math.min(45, g * 100));
  if (pct >= 0) return 1 + 0.1 * pct;
  return Math.max(0.6, 1 + 0.04 * pct);
}

export type PaceModel = 'minetti-2002' | 'bike-heuristic';

export function costRatioFor(sport: Sport, gradeFraction: number): number {
  return sport === 'bike' ? bikeTimeRatio(gradeFraction) : minettiCostRatio(gradeFraction);
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

export type PaceTarget =
  /** Flat-equivalent pace: `seconds` per `per` unit (default km). */
  | { kind: 'pace'; seconds: number; per?: DistanceUnit }
  /** Target finish time for the whole route in seconds; solved exactly by scaling. */
  | { kind: 'finish'; seconds: number };

export interface PacePlanOptions {
  target: PaceTarget;
  /** Default 'run'. 'bike' uses the heuristic speed model, not Minetti. */
  sport?: Sport;
  /** Split length and display unit. Default 'km'. */
  unit?: DistanceUnit;
  /** Start time (Date or epoch ms). Enables clock times. */
  startTime?: Date | number;
  /** Elevation smoothing window in meters. Default 50; 0 disables. */
  smoothingWindowMeters?: number;
  /** Integration grid spacing in meters. Default 5. */
  resolutionMeters?: number;
  /**
   * The route's distance as shown everywhere else (sum of the routed legs). The polyline's own
   * length can differ by a fraction of a percent; when set, along-route distances are scaled to
   * it so the pace card and the route stats show the same total.
   */
  totalMeters?: number;
}

export interface PaceSplit {
  /** 1-based split number. */
  index: number;
  startMeters: number;
  endMeters: number;
  distanceMeters: number;
  splitSeconds: number;
  cumulativeSeconds: number;
  /** Epoch ms at the end of the split, or null without a start time. */
  clockTimeMs: number | null;
  /** Net grade over the split (smoothed elevation), percent. */
  averageGradePercent: number;
  ascentMeters: number;
  descentMeters: number;
  /** Actual (grade-adjusted) pace for this split, seconds per plan unit. */
  paceSecondsPerUnit: number;
}

export interface PacePlan {
  sport: Sport;
  model: PaceModel;
  unit: DistanceUnit;
  totalDistanceMeters: number;
  totalSeconds: number;
  /** Resolved flat-equivalent pace, seconds per km (0 for a zero-length route solved by finish time). */
  flatPaceSecondsPerKm: number;
  /** Average actual pace over the whole route, seconds per km. */
  averagePaceSecondsPerKm: number;
  startTimeMs: number | null;
  finishTimeMs: number | null;
  ascentMeters: number;
  descentMeters: number;
  splits: PaceSplit[];
  /** Internal state used by {@link timeAtDistance} / {@link etaAtPoints}. */
  readonly path: RoutePath;
  readonly profile: GradeProfile;
  /** Cumulative seconds at each `profile.dist` node. */
  readonly cumSeconds: Float64Array;
  readonly cumAscent: Float64Array;
  readonly cumDescent: Float64Array;
}

function toEpochMs(t: Date | number | undefined): number | null {
  if (t === undefined) return null;
  const ms = typeof t === 'number' ? t : t.getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Builds a grade-adjusted pace plan for an ordered route (`flattenSegmentCoords(segments)`
 * from `routeProfile.ts` produces the coordinate list for the active route).
 *
 * @throws RangeError when the target is not a positive finite number.
 */
export function computePacePlan(
  coords: readonly RouteCoordInput[],
  options: PacePlanOptions
): PacePlan {
  const sport: Sport = options.sport ?? 'run';
  const unit: DistanceUnit = options.unit ?? 'km';
  const { target } = options;
  if (!Number.isFinite(target.seconds) || target.seconds <= 0) {
    throw new RangeError('Pace target seconds must be a positive finite number');
  }

  const path = buildRoutePath(coords);
  const wanted = options.totalMeters;
  if (wanted !== undefined && Number.isFinite(wanted) && wanted > 0 && path.totalMeters > 0) {
    const k = wanted / path.totalMeters;
    for (let i = 0; i < path.cum.length; i++) path.cum[i] = (path.cum[i] as number) * k;
    path.totalMeters = wanted;
  }
  const profile = buildGradeProfile(path, {
    resolutionMeters: options.resolutionMeters,
    windowMeters: options.smoothingWindowMeters,
  });
  const nodes = profile.dist.length;
  const cells = nodes - 1;

  // Effort-weighted distance: Σ cellLength × costRatio(grade). Time = flatPace(s/m) × this.
  const cumWeighted = new Float64Array(nodes);
  const cumAscent = new Float64Array(nodes);
  const cumDescent = new Float64Array(nodes);
  for (let i = 0; i < cells; i++) {
    const run = (profile.dist[i + 1] as number) - (profile.dist[i] as number);
    const ratio = costRatioFor(sport, profile.grade[i] as number);
    cumWeighted[i + 1] = (cumWeighted[i] as number) + run * ratio;
    const rise = (profile.ele[i + 1] as number) - (profile.ele[i] as number);
    cumAscent[i + 1] = (cumAscent[i] as number) + Math.max(0, rise);
    cumDescent[i + 1] = (cumDescent[i] as number) + Math.max(0, -rise);
  }
  const weightedTotal = cumWeighted[cells] as number;

  let flatSecondsPerMeter: number;
  if (target.kind === 'pace') {
    flatSecondsPerMeter = target.seconds / unitMeters(target.per ?? 'km');
  } else {
    // Exact solve: total time is linear in flat pace, so one division hits the target.
    flatSecondsPerMeter = weightedTotal > 0 ? target.seconds / weightedTotal : 0;
  }

  const cumSeconds = new Float64Array(nodes);
  for (let i = 0; i < nodes; i++) cumSeconds[i] = (cumWeighted[i] as number) * flatSecondsPerMeter;
  // Pin the finish exactly to the requested time (removes float drift).
  if (target.kind === 'finish' && weightedTotal > 0) cumSeconds[cells] = target.seconds;

  const totalSeconds = cumSeconds[cells] as number;
  const totalMeters = profile.totalMeters;
  const startTimeMs = toEpochMs(options.startTime);

  const plan: PacePlan = {
    sport,
    model: sport === 'bike' ? 'bike-heuristic' : 'minetti-2002',
    unit,
    totalDistanceMeters: totalMeters,
    totalSeconds,
    flatPaceSecondsPerKm: flatSecondsPerMeter * METERS_PER_KM,
    averagePaceSecondsPerKm: totalMeters > 0 ? (totalSeconds / totalMeters) * METERS_PER_KM : 0,
    startTimeMs,
    finishTimeMs: startTimeMs === null ? null : startTimeMs + totalSeconds * 1000,
    ascentMeters: cumAscent[cells] as number,
    descentMeters: cumDescent[cells] as number,
    splits: [],
    path,
    profile,
    cumSeconds,
    cumAscent,
    cumDescent,
  };

  const step = unitMeters(unit);
  const splits: PaceSplit[] = [];
  let start = 0;
  let prevSeconds = 0;
  // Ignore a sub-centimetre tail produced by float rounding.
  while (totalMeters - start > 0.01) {
    const end = Math.min(totalMeters, start + step);
    const endSeconds = end >= totalMeters ? totalSeconds : timeAtDistance(plan, end);
    const dist = end - start;
    const eleStart = interpolateSeries(profile.dist, profile.ele, start);
    const eleEnd = interpolateSeries(profile.dist, profile.ele, end);
    const splitSeconds = endSeconds - prevSeconds;
    splits.push({
      index: splits.length + 1,
      startMeters: start,
      endMeters: end,
      distanceMeters: dist,
      splitSeconds,
      cumulativeSeconds: endSeconds,
      clockTimeMs: startTimeMs === null ? null : startTimeMs + endSeconds * 1000,
      averageGradePercent: dist > 0 ? ((eleEnd - eleStart) / dist) * 100 : 0,
      ascentMeters:
        interpolateSeries(profile.dist, cumAscent, end) - interpolateSeries(profile.dist, cumAscent, start),
      descentMeters:
        interpolateSeries(profile.dist, cumDescent, end) - interpolateSeries(profile.dist, cumDescent, start),
      paceSecondsPerUnit: dist > 0 ? (splitSeconds / dist) * step : 0,
    });
    prevSeconds = endSeconds;
    start = end;
  }
  plan.splits = splits;
  return plan;
}

/** Elapsed seconds from the start to `meters` along the route (clamped to the route). */
export function timeAtDistance(plan: PacePlan, meters: number): number {
  return interpolateSeries(plan.profile.dist, plan.cumSeconds, meters);
}

export interface EtaPointInput {
  id: string;
  lng: number;
  lat: number;
}

export interface EtaResult {
  id: string;
  /** Along-route distance of the snapped position (first pass on overlapping sections). */
  alongMeters: number;
  /** Distance from the input point to the route. Callers may hide far-off pins. */
  offRouteMeters: number;
  /** Snapped position on the route. */
  snappedLng: number;
  snappedLat: number;
  elapsedSeconds: number;
  /** Epoch ms, or null without a start time. */
  clockTimeMs: number | null;
}

export interface EtaOptions {
  /**
   * Positions whose off-route distance is within this many meters of the nearest one are
   * treated as the same spot on different passes; the earliest pass wins. Default 15.
   */
  overlapToleranceMeters?: number;
}

/**
 * Arrival estimates at arbitrary points (e.g. unresolved MapComment pins). Each point snaps to
 * the nearest position along the route; on out-and-back or overlapping sections the first
 * pass is returned. Results keep input order; sort by `alongMeters` for route order.
 */
export function etaAtPoints(
  plan: PacePlan,
  points: readonly EtaPointInput[],
  options: EtaOptions = {}
): EtaResult[] {
  const out: EtaResult[] = [];
  for (const p of points) {
    const proj = projectOntoPath(plan.path, p.lng, p.lat, options.overlapToleranceMeters ?? 15);
    if (!proj) continue;
    // Path and grid use the same haversine distances, so `alongMeters` indexes the grid directly.
    const elapsed = timeAtDistance(plan, proj.alongMeters);
    out.push({
      id: p.id,
      alongMeters: proj.alongMeters,
      offRouteMeters: proj.offRouteMeters,
      snappedLng: proj.lng,
      snappedLat: proj.lat,
      elapsedSeconds: elapsed,
      clockTimeMs: plan.startTimeMs === null ? null : plan.startTimeMs + elapsed * 1000,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/** `m:ss` under an hour, otherwise `h:mm:ss`. Rounds to whole seconds. */
export function formatClockDuration(seconds: number): string {
  const total = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = s.toString().padStart(2, '0');
  return h > 0 ? `${h}:${m.toString().padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** Pace string such as `5:00 /km`, from seconds per km. */
export function formatPace(secondsPerKm: number, unit: DistanceUnit): string {
  const perUnit = (secondsPerKm / METERS_PER_KM) * unitMeters(unit);
  return `${formatClockDuration(perUnit)} /${unit}`;
}

/** Converts a speed in km/h to a pace in s/km (handy for the bike model). */
export function speedKmhToSecondsPerKm(kmh: number): number {
  return kmh > 0 ? 3600 / kmh : Number.POSITIVE_INFINITY;
}

export interface PaceSummaryOptions {
  title?: string;
  /** ETA rows (e.g. from {@link etaAtPoints}) with a display label. */
  stops?: ReadonlyArray<EtaResult & { label: string }>;
  includeSplits?: boolean;
  /** BCP 47 locale for clock times. Default 'en-GB' (24-hour). */
  locale?: string;
  /** IANA time zone for clock times. Default: the runtime's local zone. */
  timeZone?: string;
}

function formatClock(ms: number, locale: string, timeZone?: string): string {
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', timeZone }).format(
    new Date(ms)
  );
}

/** Plain-text pace summary suitable for copying to the clipboard. */
export function formatPaceSummary(plan: PacePlan, options: PaceSummaryOptions = {}): string {
  const unit = plan.unit;
  const locale = options.locale ?? 'en-GB';
  const tz = options.timeZone;
  const clock = (ms: number | null) => (ms === null ? '' : formatClock(ms, locale, tz));
  const signed = (v: number) => {
    const rounded = Math.abs(v) < 0.05 ? 0 : v;
    return `${rounded >= 0 ? '+' : '−'}${Math.abs(rounded).toFixed(1)}%`;
  };
  const lines: string[] = [];

  lines.push(`${options.title ?? 'Pace plan'} · ${formatDistance(plan.totalDistanceMeters, unit)}`);
  lines.push(
    `Elevation: +${formatElevation(plan.ascentMeters, unit)} / −${formatElevation(plan.descentMeters, unit)}`
  );
  const modelLabel =
    plan.model === 'minetti-2002' ? 'grade-adjusted (Minetti 2002)' : 'cycling speed model';
  lines.push(`Flat pace: ${formatPace(plan.flatPaceSecondsPerKm, unit)} · ${modelLabel}`);
  let finish = `Finish: ${formatClockDuration(plan.totalSeconds)} (avg ${formatPace(plan.averagePaceSecondsPerKm, unit)})`;
  if (plan.startTimeMs !== null && plan.finishTimeMs !== null) {
    finish += ` · start ${clock(plan.startTimeMs)} → finish ${clock(plan.finishTimeMs)}`;
  }
  lines.push(finish);

  if ((options.includeSplits ?? true) && plan.splits.length > 0) {
    lines.push('', 'Splits:');
    for (const s of plan.splits) {
      const parts = [
        `${s.index.toString().padStart(3)}`,
        formatDistance(s.endMeters, unit).padStart(9),
        formatClockDuration(s.splitSeconds).padStart(7),
        formatClockDuration(s.cumulativeSeconds).padStart(8),
        signed(s.averageGradePercent).padStart(7),
        `+${formatElevation(s.ascentMeters, unit)}/−${formatElevation(s.descentMeters, unit)}`,
      ];
      if (s.clockTimeMs !== null) parts.push(clock(s.clockTimeMs));
      lines.push(parts.join('  '));
    }
  }

  if (options.stops && options.stops.length > 0) {
    lines.push('', 'Stops:');
    const ordered = [...options.stops].sort((a, b) => a.alongMeters - b.alongMeters);
    for (const stop of ordered) {
      let row = `${stop.label} · ${formatDistance(stop.alongMeters, unit)} · ${formatClockDuration(stop.elapsedSeconds)}`;
      if (stop.clockTimeMs !== null) row += ` (${clock(stop.clockTimeMs)})`;
      lines.push(row);
    }
  }

  return lines.join('\n');
}
