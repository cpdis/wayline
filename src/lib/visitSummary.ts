import {
  DIRECT_SOURCE,
  isReelCode,
  OTHER_SOURCE,
  VISIT_STEPS,
  type VisitCounts,
  type VisitStep,
} from '../../shared/visits';

/** The Reels made so far. They are listed even before their first visit. */
const REEL_NAMES: Record<string, string> = {
  '1a': 'group chat',
  '1b': 'group chat',
  '1c': 'group chat',
  '2': 'Spice, Perth',
  '3': 'the map wakes up',
};

export type StepTotals = Record<VisitStep, number>;

export interface SourceRow {
  source: string;
  label: string;
  totals: StepTotals;
}

export interface DayRow {
  /** UTC day, `YYYY-MM-DD`. */
  day: string;
  totals: StepTotals;
  /** Visits by source, largest first, without zeroes. */
  visits: { label: string; total: number }[];
}

const none = (): StepTotals => ({ visit: 0, route: 0, second_person: 0, account: 0 });

export function sourceLabel(source: string): string {
  if (source === DIRECT_SOURCE) return 'No code';
  if (source === OTHER_SOURCE) return 'Unknown code';
  const name = REEL_NAMES[source];
  return name ? `Reel ${source}: ${name}` : `Reel ${source}`;
}

/** Reels in number order, then unknown codes, then visits without one. */
function sourceOrder(a: string, b: string): number {
  const rank = (s: string) => (isReelCode(s) ? 0 : s === OTHER_SOURCE ? 1 : 2);
  return rank(a) - rank(b) || a.localeCompare(b, 'en', { numeric: true });
}

export function summariseVisits(data: VisitCounts): {
  sources: SourceRow[];
  total: StepTotals;
  days: DayRow[];
} {
  const bySource = new Map<string, StepTotals>(
    [...Object.keys(REEL_NAMES), DIRECT_SOURCE].map((s) => [s, none()])
  );
  const end = Date.parse(`${data.today}T00:00:00Z`);
  const byDay = new Map<string, DayRow>();
  for (let i = data.days - 1; i >= 0; i--) {
    const day = new Date(end - i * 86_400_000).toISOString().slice(0, 10);
    byDay.set(day, { day, totals: none(), visits: [] });
  }
  const total = none();

  for (const row of data.rows) {
    const day = byDay.get(row.day);
    if (!day || !VISIT_STEPS.includes(row.step)) continue;
    const source = bySource.get(row.source) ?? none();
    bySource.set(row.source, source);
    source[row.step] += row.total;
    day.totals[row.step] += row.total;
    total[row.step] += row.total;
    if (row.step === 'visit') day.visits.push({ label: sourceLabel(row.source), total: row.total });
  }

  const days = [...byDay.values()];
  for (const day of days) day.visits.sort((a, b) => b.total - a.total);
  return {
    sources: [...bySource.entries()]
      .sort(([a], [b]) => sourceOrder(a, b))
      .map(([source, totals]) => ({ source, label: sourceLabel(source), totals })),
    total,
    days,
  };
}

/** A round axis top at or above the largest value, with whole-number halves. */
export function axisTop(max: number): number {
  if (max <= 4) return 4;
  const power = 10 ** Math.floor(Math.log10(max));
  const step = [1, 2, 4, 6, 8, 10].find((s) => s * power >= max) ?? 10;
  return step * power;
}
