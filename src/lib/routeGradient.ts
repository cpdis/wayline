/**
 * Gradient route colouring (plan Part B, Wave 2 item 6).
 *
 * Rolling slope over 50 m windows from the route's own elevation (`coords[i][2]`), classified
 * into four bands by absolute grade, and turned into a MapLibre `line-gradient` expression.
 *
 * MapLibre usage notes for whoever wires this up:
 * - The GeoJSON source MUST be created with `lineMetrics: true`, otherwise `line-progress` is
 *   unavailable and `line-gradient` is ignored.
 * - The route must be a single LineString feature in route order (use `flattenSegmentCoords`).
 * - `line-progress` is measured by MapLibre in projected units; for a route of local extent the
 *   difference from the haversine fraction used here is negligible.
 */
import {
  buildGradeProfile,
  buildRoutePath,
  type RouteCoordInput,
} from './routeProfile';

export type GradientBand = 'easy' | 'moderate' | 'steep' | 'severe';
export type GradeDirection = 'climb' | 'descent' | 'flat';

/** Ordered band definitions: absolute grade percent upper bounds (exclusive). */
export const GRADIENT_BANDS: ReadonlyArray<{ band: GradientBand; maxAbsPercent: number; label: string }> = [
  { band: 'easy', maxAbsPercent: 3, label: '< 3%' },
  { band: 'moderate', maxAbsPercent: 7, label: '3–7%' },
  { band: 'steep', maxAbsPercent: 11, label: '7–11%' },
  { band: 'severe', maxAbsPercent: Number.POSITIVE_INFINITY, label: '> 11%' },
];

/**
 * Plan colours (emerald, amber, orange, crimson). Emerald/amber/orange are the Tailwind 500
 * tones already used for `--success`, `--warning` and `--accent` in `src/index.css` (dark
 * theme values), crimson is the light-theme `--danger` red; all read on light and dark basemaps.
 */
export const GRADIENT_BAND_COLORS: Readonly<Record<GradientBand, string>> = {
  easy: '#10b981',
  moderate: '#f59e0b',
  steep: '#f97316',
  severe: '#dc2626',
};

const BAND_ORDER: Record<GradientBand, number> = { easy: 0, moderate: 1, steep: 2, severe: 3 };

export function classifyGrade(gradePercent: number): { band: GradientBand; direction: GradeDirection } {
  const g = Number.isFinite(gradePercent) ? gradePercent : 0;
  const abs = Math.abs(g);
  const band: GradientBand = GRADIENT_BANDS.find((b) => abs < b.maxAbsPercent)?.band ?? 'severe';
  const direction: GradeDirection = band === 'easy' ? 'flat' : g > 0 ? 'climb' : 'descent';
  return { band, direction };
}

/** A maximal stretch of route in one band and direction. */
export interface GradientRun {
  startMeters: number;
  endMeters: number;
  band: GradientBand;
  /** 'flat' for the easy band; otherwise the sign of the grade, so descents stay distinguishable. */
  direction: GradeDirection;
  /** Net grade over the run, percent (signed). */
  averageGradePercent: number;
  /** Steepest smoothed cell grade within the run, percent (signed). */
  maxGradePercent: number;
}

export interface RouteGradientResult {
  totalMeters: number;
  runs: GradientRun[];
  /** False when the route had no usable elevation (everything is then 'easy'). */
  hasElevation: boolean;
}

export interface RouteGradientOptions {
  /** Rolling slope window in meters. Default 50. */
  windowMeters?: number;
  /** Sampling grid in meters. Default 5. */
  resolutionMeters?: number;
}

/** Computes the smoothed rolling slope along the route and groups it into band runs. */
export function computeRouteGradient(
  coords: readonly RouteCoordInput[],
  options: RouteGradientOptions = {}
): RouteGradientResult {
  const path = buildRoutePath(coords);
  const profile = buildGradeProfile(path, {
    windowMeters: options.windowMeters ?? 50,
    resolutionMeters: options.resolutionMeters,
  });
  const runs: GradientRun[] = [];
  const cells = profile.grade.length;
  let maxAbs = 0;
  let maxSigned = 0;
  for (let i = 0; i < cells; i++) {
    const start = profile.dist[i] as number;
    const end = profile.dist[i + 1] as number;
    if (end - start <= 0) continue;
    const gradePct = (profile.grade[i] as number) * 100;
    const { band, direction } = classifyGrade(gradePct);
    const last = runs[runs.length - 1];
    if (last && last.band === band && last.direction === direction && last.endMeters === start) {
      last.endMeters = end;
      if (Math.abs(gradePct) > maxAbs) {
        maxAbs = Math.abs(gradePct);
        maxSigned = gradePct;
      }
      last.maxGradePercent = maxSigned;
    } else {
      maxAbs = Math.abs(gradePct);
      maxSigned = gradePct;
      runs.push({ startMeters: start, endMeters: end, band, direction, averageGradePercent: 0, maxGradePercent: gradePct });
    }
  }
  for (const run of runs) {
    run.averageGradePercent = netGradePercent(profile.dist, profile.ele, run.startMeters, run.endMeters);
  }
  return { totalMeters: profile.totalMeters, runs, hasElevation: path.hasElevation };
}

function netGradePercent(dist: Float64Array, ele: Float64Array, a: number, b: number): number {
  // Runs start/end on grid nodes, so exact node lookup is enough.
  const ia = findNode(dist, a);
  const ib = findNode(dist, b);
  const run = b - a;
  return run > 0 ? (((ele[ib] as number) - (ele[ia] as number)) / run) * 100 : 0;
}

function findNode(dist: Float64Array, x: number): number {
  let lo = 0;
  let hi = dist.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((dist[mid] as number) < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// ---------------------------------------------------------------------------
// line-gradient expression
// ---------------------------------------------------------------------------

/** MapLibre expression literal (kept structural to avoid importing maplibre types here). */
export type LineGradientExpression = [
  'interpolate',
  ['linear'],
  ['line-progress'],
  ...(number | string)[],
];

export interface LineGradientOptions {
  colors?: Partial<Record<GradientBand, string>>;
  /** Maximum number of numeric stops (each band run uses two). Default 256, minimum 2. */
  maxStops?: number;
  /** Width of the hard edge as a fraction of line length. Default 1e-6. */
  edgeEpsilon?: number;
  /** Runs shorter than this many meters are merged into a neighbour first. Default 10. */
  minRunMeters?: number;
}

interface ColorRun {
  start: number;
  end: number;
  band: GradientBand;
}

/** Merges adjacent runs of the same band (direction is irrelevant once coloured). */
function coalesce(runs: ColorRun[]): ColorRun[] {
  const out: ColorRun[] = [];
  for (const r of runs) {
    const last = out[out.length - 1];
    if (last && last.band === r.band) last.end = r.end;
    else out.push({ ...r });
  }
  return out;
}

/**
 * Removes the shortest run (absorbing it into the neighbour with the closer band, ties go to
 * the longer neighbour) until all runs are at least `minLen` long and there are at most
 * `maxRuns`. Total coverage is preserved.
 */
function mergeShortRuns(input: ColorRun[], maxRuns: number, minLen: number): ColorRun[] {
  let runs = coalesce(input);
  while (runs.length > 1) {
    let idx = -1;
    let shortest = Number.POSITIVE_INFINITY;
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i] as ColorRun;
      const len = r.end - r.start;
      if (len < shortest) {
        shortest = len;
        idx = i;
      }
    }
    if (runs.length <= maxRuns && shortest >= minLen) break;
    const victim = runs[idx] as ColorRun;
    const prev = runs[idx - 1];
    const next = runs[idx + 1];
    let target: ColorRun;
    if (!prev) target = next as ColorRun;
    else if (!next) target = prev;
    else {
      const dPrev = Math.abs(BAND_ORDER[prev.band] - BAND_ORDER[victim.band]);
      const dNext = Math.abs(BAND_ORDER[next.band] - BAND_ORDER[victim.band]);
      if (dPrev !== dNext) target = dPrev < dNext ? prev : next;
      else target = prev.end - prev.start >= next.end - next.start ? prev : next;
    }
    if (target === prev) target.end = victim.end;
    else target.start = victim.start;
    runs.splice(idx, 1);
    runs = coalesce(runs);
  }
  return runs;
}

/**
 * Builds a `line-gradient` paint value with hard band edges:
 * `['interpolate', ['linear'], ['line-progress'], 0, c0, e1 - ε, c0, e1, c1, …, 1, cN]`.
 *
 * Guarantees: stop positions are finite, within [0, 1] and strictly increasing (MapLibre
 * rejects anything else); at least two stops; at most `maxStops` stops. Degenerate input
 * (empty, single point, zero length, no elevation) yields a single-colour gradient.
 */
export function buildLineGradientExpression(
  gradient: RouteGradientResult,
  options: LineGradientOptions = {}
): LineGradientExpression {
  const colors = { ...GRADIENT_BAND_COLORS, ...options.colors };
  const maxStops = Math.max(2, Math.floor(options.maxStops ?? 256));
  const eps = Math.min(1e-3, Math.max(1e-9, options.edgeEpsilon ?? 1e-6));
  const total = gradient.totalMeters;

  const constant = (band: GradientBand): LineGradientExpression => [
    'interpolate',
    ['linear'],
    ['line-progress'],
    0,
    colors[band],
    1,
    colors[band],
  ];

  if (!(total > 0) || gradient.runs.length === 0) return constant('easy');

  const raw: ColorRun[] = gradient.runs
    .filter((r) => Number.isFinite(r.startMeters) && Number.isFinite(r.endMeters) && r.endMeters > r.startMeters)
    .map((r) => ({ start: r.startMeters / total, end: r.endMeters / total, band: r.band }));
  if (raw.length === 0) return constant('easy');
  // Force full coverage of [0, 1] with no gaps.
  (raw[0] as ColorRun).start = 0;
  for (let i = 1; i < raw.length; i++) (raw[i] as ColorRun).start = (raw[i - 1] as ColorRun).end;
  (raw[raw.length - 1] as ColorRun).end = 1;

  // Each run emits two stops; every run must be wider than the edge so the inner stops stay ordered.
  const maxRuns = Math.max(1, Math.floor(maxStops / 2));
  const minFrac = Math.max(4 * eps, (options.minRunMeters ?? 10) / total);
  const runs = mergeShortRuns(raw, maxRuns, minFrac);
  if (runs.length === 1) return constant((runs[0] as ColorRun).band);

  const stops: Array<[number, string]> = [];
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i] as ColorRun;
    const color = colors[r.band];
    stops.push([i === 0 ? 0 : r.start, color]);
    stops.push([i === runs.length - 1 ? 1 : r.end - eps, color]);
  }

  // Defensive pass: enforce strictly increasing positions within [0, 1].
  const fixed: Array<[number, string]> = [];
  for (const [pos, color] of stops) {
    const prev = fixed[fixed.length - 1];
    let p = Math.min(1, Math.max(0, pos));
    if (prev && p <= prev[0]) p = prev[0] + eps;
    if (p > 1) {
      // No room left: replace the final colour instead of overflowing.
      if (prev) prev[1] = color;
      continue;
    }
    fixed.push([p, color]);
  }
  if (fixed.length < 2) return constant((runs[0] as ColorRun).band);

  const expr: LineGradientExpression = ['interpolate', ['linear'], ['line-progress']];
  for (const [p, c] of fixed) expr.push(p, c);
  return expr;
}

// ---------------------------------------------------------------------------
// Composition summary
// ---------------------------------------------------------------------------

export interface GradientBandSummary {
  band: GradientBand;
  label: string;
  color: string;
  distanceMeters: number;
  /** Exact share of the route, 0–100. */
  percent: number;
  /** Whole-number share; the four values always sum to exactly 100 (largest remainder). */
  roundedPercent: number;
  climbMeters: number;
  descentMeters: number;
}

/** Distance and share of route per band, in band order (all four bands always present). */
export function summarizeGradientComposition(
  gradient: RouteGradientResult,
  colors: Partial<Record<GradientBand, string>> = {}
): GradientBandSummary[] {
  const palette = { ...GRADIENT_BAND_COLORS, ...colors };
  const rows: GradientBandSummary[] = GRADIENT_BANDS.map((def) => ({
    band: def.band,
    label: def.label,
    color: palette[def.band],
    distanceMeters: 0,
    percent: 0,
    roundedPercent: 0,
    climbMeters: 0,
    descentMeters: 0,
  }));
  let covered = 0;
  for (const run of gradient.runs) {
    const len = Math.max(0, run.endMeters - run.startMeters);
    const row = rows[BAND_ORDER[run.band]] as GradientBandSummary;
    row.distanceMeters += len;
    if (run.direction === 'climb') row.climbMeters += len;
    else if (run.direction === 'descent') row.descentMeters += len;
    covered += len;
  }
  if (covered <= 0) {
    const easy = rows[0] as GradientBandSummary;
    easy.percent = 100;
    easy.roundedPercent = 100;
    return rows;
  }
  for (const row of rows) row.percent = (row.distanceMeters / covered) * 100;

  const floors = rows.map((r) => Math.floor(r.percent));
  let remainder = 100 - floors.reduce((a, b) => a + b, 0);
  const order = rows
    .map((r, i) => ({ i, frac: r.percent - (floors[i] as number) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (remainder <= 0) break;
    floors[i] = (floors[i] as number) + 1;
    remainder--;
  }
  rows.forEach((r, i) => {
    r.roundedPercent = floors[i] as number;
  });
  return rows;
}
