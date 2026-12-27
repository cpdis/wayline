/**
 * Race-day pace card (plan Part B, Wave 2 item 7): input parsing, per-room persistence, ETA stop
 * selection, and the layout of the shareable PNG. Pure apart from localStorage; the canvas
 * drawing itself (PaceCardModal) only replays the layout produced here.
 */
import type { DistanceUnit, FlatSpeeds, MapComment, Sport } from '../types/route';
import { formatDistance, formatElevation } from './geo';
import {
  computePacePlan,
  etaAtPoints,
  formatClockDuration,
  formatPace,
  METERS_PER_KM,
  speedKmhToSecondsPerKm,
  unitMeters,
  type EtaResult,
  type PacePlan,
  type PaceSplit,
} from './paceCalculator';
import type { RouteCoordInput } from './routeProfile';

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

export type PaceTargetMode = 'pace' | 'finish';

export interface PaceCardInputs {
  mode: PaceTargetMode;
  /** Running: flat-equivalent pace `m:ss` per app unit. */
  paceText: string;
  /** Cycling: flat speed per hour in the app unit. */
  speedText: string;
  /** `h:mm:ss` or `mm:ss`. */
  finishText: string;
  /** `HH:MM` (24 h) or empty for no clock times. */
  startText: string;
}

export const DEFAULT_PACE_INPUTS: PaceCardInputs = {
  mode: 'pace',
  paceText: '5:00',
  speedText: '24',
  finishText: '1:00:00',
  startText: '',
};

const STORAGE_PREFIX = 'wayline:pace_card_v1:';

/** What a card starts from when the runner has not typed a pace or speed for this route. */
export type PaceStart = Pick<PaceCardInputs, 'paceText' | 'speedText'>;

/** The run pace and ride speed from Settings, as the card's fields show them. */
export function paceStartFrom(speeds: FlatSpeeds, unit: DistanceUnit): PaceStart {
  return {
    paceText: formatRunPaceInput(speeds.runSecondsPerKm, unit),
    speedText: formatRideSpeedInput(speeds.rideKmh, unit),
  };
}

/**
 * Cards saved before the pace setting existed always stored both fields, typed or not, so the old
 * starting values there mean "not typed".
 */
const UNVERSIONED_START: PaceStart = { paceText: '5:30', speedText: '25' };

export function loadPaceInputs(roomId: string, start: PaceStart): PaceCardInputs {
  const fresh = { ...DEFAULT_PACE_INPUTS, ...start };
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + roomId);
    if (!raw) return fresh;
    const p = JSON.parse(raw) as Partial<Record<keyof PaceCardInputs | 'v', unknown>>;
    const str = (v: unknown, d: string) => (typeof v === 'string' && v.length <= 16 ? v : d);
    const typed = (key: keyof PaceStart) =>
      p.v === undefined && p[key] === UNVERSIONED_START[key] ? start[key] : str(p[key], start[key]);
    return {
      mode: p.mode === 'finish' ? 'finish' : 'pace',
      paceText: typed('paceText'),
      speedText: typed('speedText'),
      finishText: str(p.finishText, DEFAULT_PACE_INPUTS.finishText),
      startText: str(p.startText, DEFAULT_PACE_INPUTS.startText),
    };
  } catch {
    return fresh;
  }
}

/** Leaves out a pace or speed that still matches `start`, so the card keeps following Settings. */
export function savePaceInputs(roomId: string, inputs: PaceCardInputs, start: PaceStart): void {
  const { paceText, speedText, ...rest } = inputs;
  const stored = {
    v: 2,
    ...rest,
    ...(paceText === start.paceText ? {} : { paceText }),
    ...(speedText === start.speedText ? {} : { speedText }),
  };
  try {
    localStorage.setItem(STORAGE_PREFIX + roomId, JSON.stringify(stored));
  } catch {
    // Storage blocked or full: the card still works for this session.
  }
}

/**
 * Adds the colons to a duration as it is typed, because the iPhone number pad has
 * none: `530` → `5:30`, `14500` → `1:45:00`. Colons typed by hand stay where they
 * are until a group after one overflows two digits (`1:450` → `14:50`).
 */
export function formatDurationInput(text: string): string {
  if (!/^[\d:]+$/.test(text)) return text;
  const groups = text.split(':');
  const overflows = groups.length === 1 ? text.length > 2 : groups.slice(1).some((g) => g.length > 2);
  if (!overflows) return text;
  return groups.join('').replace(/\B(?=(?:\d{2}){1,2}$)/g, ':');
}

/** `m:ss` (or `h:mm:ss`) → seconds; null when malformed or not positive. */
export function parseDuration(text: string): number | null {
  const t = text.trim();
  if (!/^\d{1,3}(:\d{1,2}){0,2}$/.test(t)) return null;
  const parts = t.split(':').map(Number);
  if (parts.slice(1).some((p) => p >= 60)) return null;
  let seconds = 0;
  for (const p of parts) seconds = seconds * 60 + p;
  // A lone number is minutes ("45" → 45:00).
  if (parts.length === 1) seconds *= 60;
  return seconds > 0 ? seconds : null;
}

/** `HH:MM` → minutes after midnight; null when empty or malformed. */
export function parseStartTime(text: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

export function parseSpeed(text: string): number | null {
  const t = text.trim().replace(',', '.');
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(t)) return null;
  const v = Number(t);
  return v >= 3 && v <= 120 ? v : null;
}

/** Flat run pace as typed (`m:ss` per unit) → seconds per km; null outside 2:00–30:00 per unit. */
export function parseRunPace(text: string, unit: DistanceUnit): number | null {
  const seconds = parseDuration(text);
  if (!seconds || seconds < 120 || seconds > 30 * 60) return null;
  return (seconds * METERS_PER_KM) / unitMeters(unit);
}

export function formatRunPaceInput(secondsPerKm: number, unit: DistanceUnit): string {
  return formatClockDuration((secondsPerKm * unitMeters(unit)) / METERS_PER_KM);
}

/** Flat ride speed as typed (km/h or mph) → km/h; null when out of range. */
export function parseRideSpeed(text: string, unit: DistanceUnit): number | null {
  const speed = parseSpeed(text);
  return speed === null ? null : (speed * unitMeters(unit)) / METERS_PER_KM;
}

export function formatRideSpeedInput(kmh: number, unit: DistanceUnit): string {
  return String(Math.round(((kmh * METERS_PER_KM) / unitMeters(unit)) * 10) / 10);
}

export type PaceTargetResult =
  | { ok: true; target: { kind: 'pace'; seconds: number; per: DistanceUnit } | { kind: 'finish'; seconds: number } }
  | { ok: false; field: 'pace' | 'speed' | 'finish'; message: string };

/** Turns the form into a computePacePlan target. Cycling pace comes from a speed. */
export function resolvePaceTarget(inputs: PaceCardInputs, sport: Sport, unit: DistanceUnit): PaceTargetResult {
  if (inputs.mode === 'finish') {
    const seconds = parseDuration(inputs.finishText);
    return seconds && seconds <= 72 * 3600
      ? { ok: true, target: { kind: 'finish', seconds } }
      : { ok: false, field: 'finish', message: 'Enter a finish time like 1:45:00' };
  }
  if (sport === 'bike') {
    const speed = parseSpeed(inputs.speedText);
    if (!speed) return { ok: false, field: 'speed', message: `Enter a flat speed in ${unit === 'mi' ? 'mph' : 'km/h'}` };
    const kmh = unit === 'mi' ? (speed * unitMeters('mi')) / METERS_PER_KM : speed;
    return { ok: true, target: { kind: 'pace', seconds: speedKmhToSecondsPerKm(kmh), per: 'km' } };
  }
  const seconds = parseDuration(inputs.paceText);
  return seconds && seconds >= 120 && seconds <= 30 * 60
    ? { ok: true, target: { kind: 'pace', seconds, per: unit } }
    : { ok: false, field: 'pace', message: `Enter a pace like 5:30 per ${unit}` };
}

/** Start as epoch ms: today at the given local time (the date only matters for display). */
export function startTimeFor(text: string, today: Date = new Date()): number | null {
  const minutes = parseStartTime(text);
  if (minutes === null) return null;
  const d = new Date(today.getFullYear(), today.getMonth(), today.getDate(), Math.floor(minutes / 60), minutes % 60);
  return d.getTime();
}

// ---------------------------------------------------------------------------
// Plan + stops
// ---------------------------------------------------------------------------

/** Pins further than this from the route are not stops on it. */
export const MAX_STOP_OFF_ROUTE_METERS = 150;

export interface PaceStop extends EtaResult {
  label: string;
}

/** ETAs at every unresolved comment pin with text that lies on (near) the route, in route order. */
export function selectEtaStops(
  plan: PacePlan,
  comments: readonly MapComment[],
  maxOffRouteMeters = MAX_STOP_OFF_ROUTE_METERS
): PaceStop[] {
  const pins = comments
    .filter((c) => !c.resolved && Boolean(c.messages[0]?.text?.trim()))
    .map((c) => ({ id: c.id, lng: c.lng, lat: c.lat }));
  const labels = new Map(comments.map((c) => [c.id, (c.messages[0]?.text ?? '').replace(/\s+/g, ' ').trim()]));
  return etaAtPoints(plan, pins)
    .filter((e) => e.offRouteMeters <= maxOffRouteMeters)
    .map((e) => ({ ...e, label: labels.get(e.id) ?? 'Pin' }))
    .sort((a, b) => a.alongMeters - b.alongMeters);
}

export interface PaceCardPlanInput {
  coords: readonly RouteCoordInput[];
  sport: Sport;
  unit: DistanceUnit;
  inputs: PaceCardInputs;
  comments: readonly MapComment[];
  now?: Date;
  /** Route distance from the routed legs, so the card matches the route stats. */
  totalMeters?: number;
}

export type PaceCardComputation =
  | { ok: true; plan: PacePlan; stops: PaceStop[] }
  | { ok: false; field: 'pace' | 'speed' | 'finish' | 'route'; message: string };

export function computePaceCard(input: PaceCardPlanInput): PaceCardComputation {
  if (input.coords.length < 2) return { ok: false, field: 'route', message: 'Plot a route first' };
  const target = resolvePaceTarget(input.inputs, input.sport, input.unit);
  if (!target.ok) return target;
  const startTime = startTimeFor(input.inputs.startText, input.now) ?? undefined;
  const plan = computePacePlan(input.coords, {
    target: target.target,
    sport: input.sport,
    unit: input.unit,
    startTime,
    totalMeters: input.totalMeters,
  });
  if (!(plan.totalDistanceMeters > 0)) return { ok: false, field: 'route', message: 'Plot a route first' };
  return { ok: true, plan, stops: selectEtaStops(plan, input.comments) };
}

/** Honest one-line description of the model in use. */
export function paceModelLabel(plan: Pick<PacePlan, 'model'>): string {
  return plan.model === 'minetti-2002'
    ? 'Grade-adjusted for running (Minetti 2002 energy cost). Real descents are usually a little slower than the model.'
    : 'Cycling estimate: a simple speed heuristic (slower on climbs, capped gain on descents). Not a power or physiological model.';
}

// ---------------------------------------------------------------------------
// Split condensing (long rides) and the PNG layout
// ---------------------------------------------------------------------------

export interface DisplaySplit {
  label: string;
  /** Cumulative distance at the end of the row. */
  endMeters: number;
  splitSeconds: number;
  cumulativeSeconds: number;
  averageGradePercent: number;
  clockTimeMs: number | null;
}

/** Groups consecutive splits so at most `maxRows` rows remain (e.g. 100 km ride → 5 km rows). */
export function condenseSplits(splits: readonly PaceSplit[], unit: DistanceUnit, maxRows: number): DisplaySplit[] {
  const stride = Math.max(1, Math.ceil(splits.length / Math.max(1, maxRows)));
  const out: DisplaySplit[] = [];
  for (let i = 0; i < splits.length; i += stride) {
    const group = splits.slice(i, i + stride);
    const first = group[0] as PaceSplit;
    const last = group[group.length - 1] as PaceSplit;
    const dist = last.endMeters - first.startMeters;
    let gradeWeighted = 0;
    for (const s of group) gradeWeighted += s.averageGradePercent * s.distanceMeters;
    out.push({
      label: stride === 1 ? String(first.index) : formatDistance(last.endMeters, unit),
      endMeters: last.endMeters,
      splitSeconds: group.reduce((a, s) => a + s.splitSeconds, 0),
      cumulativeSeconds: last.cumulativeSeconds,
      averageGradePercent: dist > 0 ? gradeWeighted / dist : 0,
      clockTimeMs: last.clockTimeMs,
    });
  }
  return out;
}

export type CardItem =
  | {
      kind: 'text';
      x: number;
      y: number;
      text: string;
      size: number;
      weight: 400 | 500 | 600 | 700 | 800;
      mono?: boolean;
      color: string;
      align?: 'left' | 'right';
      maxWidth?: number;
    }
  | { kind: 'rect'; x: number; y: number; w: number; h: number; color: string; radius: number }
  | { kind: 'line'; x1: number; y1: number; x2: number; y2: number; color: string; width: number }
  | { kind: 'area'; points: Array<[number, number]>; baseline: number; stroke: string; fill: string };

export interface PaceCardLayout {
  width: number;
  height: number;
  background: string;
  items: CardItem[];
}

export const CARD_COLORS = {
  background: '#ffffff',
  ink: '#0f172a',
  ink2: '#475569',
  ink3: '#94a3b8',
  hairline: '#e2e8f0',
  subtle: '#f1f5f9',
  accent: '#ea580c',
} as const;

export interface PaceCardModelInput {
  title: string;
  plan: PacePlan;
  stops: readonly PaceStop[];
  /** BCP 47 locale for clock times. Default en-GB (24 h). */
  locale?: string;
  timeZone?: string;
}

const MAX_STOP_ROWS = 12;
// 22 per column keeps a marathon in km (43 splits) uncondensed.
const MAX_SPLIT_ROWS_PER_COLUMN = 22;

function clock(ms: number | null, locale: string, timeZone?: string): string {
  if (ms === null) return '';
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', timeZone }).format(new Date(ms));
}

function signedPct(v: number): string {
  const r = Math.abs(v) < 0.05 ? 0 : v;
  return `${r >= 0 ? '+' : '−'}${Math.abs(r).toFixed(1)}%`;
}

/**
 * Positions every element of the 1080-px-wide PNG card. Splits use one column, or two when there
 * are more than MAX_SPLIT_ROWS_PER_COLUMN rows (long routes are condensed to at most two full
 * columns). Height grows with content.
 */
export function layoutPaceCard(input: PaceCardModelInput): PaceCardLayout {
  const { plan } = input;
  const locale = input.locale ?? 'en-GB';
  const tz = input.timeZone;
  const unit = plan.unit;
  const W = 1080;
  const M = 64;
  const C = CARD_COLORS;
  const items: CardItem[] = [];
  const text = (
    x: number,
    y: number,
    t: string,
    size: number,
    weight: 400 | 500 | 600 | 700 | 800,
    color: string,
    extra: Partial<Extract<CardItem, { kind: 'text' }>> = {}
  ) => items.push({ kind: 'text', x, y, text: t, size, weight, color, ...extra });

  let y = M;
  // Header
  items.push({ kind: 'rect', x: M, y, w: 10, h: 10, color: C.accent, radius: 5 });
  text(M + 20, y + 10, 'WAYLINE · RACE-DAY PACE CARD', 20, 700, C.accent);
  y += 34;
  text(M, y + 44, input.title.trim() || 'Untitled route', 46, 800, C.ink, { maxWidth: W - 2 * M });
  y += 62;
  const sub = [
    formatDistance(plan.totalDistanceMeters, unit),
    `+${formatElevation(plan.ascentMeters, unit)} / −${formatElevation(plan.descentMeters, unit)}`,
    plan.sport === 'bike' ? 'Ride' : 'Run',
  ].join('  ·  ');
  text(M, y + 26, sub, 24, 500, C.ink2);
  y += 52;

  // Totals tiles
  const tiles: Array<[string, string]> = [
    ['Finish time', formatClockDuration(plan.totalSeconds)],
    ['Average pace', formatPace(plan.averagePaceSecondsPerKm, unit)],
    [plan.sport === 'bike' ? 'Flat-speed pace' : 'Flat pace', formatPace(plan.flatPaceSecondsPerKm, unit)],
  ];
  if (plan.startTimeMs !== null && plan.finishTimeMs !== null) {
    tiles.push(['Start → finish', `${clock(plan.startTimeMs, locale, tz)} → ${clock(plan.finishTimeMs, locale, tz)}`]);
  }
  const gap = 16;
  const tileW = (W - 2 * M - gap * (tiles.length - 1)) / tiles.length;
  const tileH = 108;
  tiles.forEach(([label, value], i) => {
    const x = M + i * (tileW + gap);
    items.push({ kind: 'rect', x, y, w: tileW, h: tileH, color: C.subtle, radius: 18 });
    text(x + 20, y + 36, label, 19, 500, C.ink2, { maxWidth: tileW - 40 });
    text(x + 20, y + 84, value, tiles.length > 3 ? 30 : 36, 700, C.ink, { mono: true, maxWidth: tileW - 40 });
  });
  y += tileH + 28;

  // Elevation profile
  const profileH = 120;
  const dist = plan.profile.dist;
  const ele = plan.profile.ele;
  if (dist.length >= 2 && plan.totalDistanceMeters > 0) {
    let lo = Infinity;
    let hi = -Infinity;
    for (const e of ele) {
      if (e < lo) lo = e;
      if (e > hi) hi = e;
    }
    const span = Math.max(20, hi - lo);
    const step = Math.max(1, Math.floor(dist.length / 240));
    const points: Array<[number, number]> = [];
    for (let i = 0; i < dist.length; i += step) {
      points.push([
        M + ((dist[i] as number) / plan.totalDistanceMeters) * (W - 2 * M),
        y + 8 + (1 - ((ele[i] as number) - lo) / span) * (profileH - 16),
      ]);
    }
    const lastIdx = dist.length - 1;
    points.push([W - M, y + 8 + (1 - ((ele[lastIdx] as number) - lo) / span) * (profileH - 16)]);
    items.push({ kind: 'area', points, baseline: y + profileH, stroke: C.accent, fill: 'rgba(234, 88, 12, 0.12)' });
    // Stop markers on the profile
    for (const s of input.stops.slice(0, MAX_STOP_ROWS)) {
      const x = M + (s.alongMeters / plan.totalDistanceMeters) * (W - 2 * M);
      items.push({ kind: 'line', x1: x, y1: y, x2: x, y2: y + profileH, color: C.ink3, width: 2 });
    }
    y += profileH + 28;
  }

  // Splits
  const hasClock = plan.startTimeMs !== null;
  const columnsNeeded = plan.splits.length > MAX_SPLIT_ROWS_PER_COLUMN ? 2 : 1;
  const rows = condenseSplits(plan.splits, unit, MAX_SPLIT_ROWS_PER_COLUMN * columnsNeeded);
  const perColumn = Math.ceil(rows.length / columnsNeeded);
  const colGap = 40;
  const colW = (W - 2 * M - colGap * (columnsNeeded - 1)) / columnsNeeded;
  const rowH = 38;
  text(M, y + 26, `Splits (${unit})`, 26, 700, C.ink);
  y += 44;
  for (let col = 0; col < columnsNeeded; col++) {
    const x0 = M + col * (colW + colGap);
    // Column anchors (right edges for numbers)
    const cols = hasClock
      ? [x0, x0 + colW * 0.42, x0 + colW * 0.66, x0 + colW * 0.84, x0 + colW]
      : [x0, x0 + colW * 0.5, x0 + colW * 0.76, x0 + colW];
    const head = hasClock ? ['#', 'Split', 'Total', 'Grade', 'Clock'] : ['#', 'Split', 'Total', 'Grade'];
    head.forEach((h, i) => text(cols[i] as number, y + 20, h, 17, 600, C.ink3, { align: i === 0 ? 'left' : 'right' }));
    items.push({ kind: 'line', x1: x0, y1: y + 32, x2: x0 + colW, y2: y + 32, color: C.hairline, width: 2 });
    rows.slice(col * perColumn, (col + 1) * perColumn).forEach((r, i) => {
      const ry = y + 32 + (i + 1) * rowH - 10;
      const cells = [
        r.label,
        formatClockDuration(r.splitSeconds),
        formatClockDuration(r.cumulativeSeconds),
        signedPct(r.averageGradePercent),
      ];
      if (hasClock) cells.push(clock(r.clockTimeMs, locale, tz));
      cells.forEach((c, j) =>
        text(cols[j] as number, ry, c, 20, j === 1 ? 600 : 500, j === 1 ? C.ink : C.ink2, {
          mono: true,
          align: j === 0 ? 'left' : 'right',
        })
      );
    });
  }
  y += 32 + perColumn * rowH + 24;

  // Stops
  if (input.stops.length > 0) {
    text(M, y + 26, 'Stops', 26, 700, C.ink);
    y += 44;
    const shown = input.stops.slice(0, MAX_STOP_ROWS);
    for (const s of shown) {
      items.push({ kind: 'rect', x: M, y: y + 9, w: 12, h: 12, color: C.accent, radius: 6 });
      text(M + 26, y + 22, s.label, 21, 600, C.ink, { maxWidth: (W - 2 * M) * 0.5 });
      const when = `${formatDistance(s.alongMeters, unit)}  ·  ${formatClockDuration(s.elapsedSeconds)}${
        s.clockTimeMs !== null ? `  ·  ${clock(s.clockTimeMs, locale, tz)}` : ''
      }`;
      text(W - M, y + 22, when, 20, 500, C.ink2, { mono: true, align: 'right' });
      y += 40;
    }
    if (input.stops.length > shown.length) {
      text(M + 26, y + 20, `+ ${input.stops.length - shown.length} more`, 18, 500, C.ink3);
      y += 34;
    }
    y += 12;
  }

  // Footer
  items.push({ kind: 'line', x1: M, y1: y, x2: W - M, y2: y, color: C.hairline, width: 2 });
  y += 14;
  const model =
    plan.model === 'minetti-2002' ? 'Grade-adjusted (Minetti 2002)' : 'Cycling estimate (simple speed model)';
  text(M, y + 24, model, 18, 500, C.ink3);
  text(W - M, y + 24, 'wayline.run', 18, 700, C.ink2, { align: 'right' });
  y += 40 + M / 2;

  return { width: W, height: Math.ceil(y), background: C.background, items };
}
