/**
 * The visit counter's vocabulary, shared by the browser and the Worker. A link such as
 * `wayline.run/?ref=1a` carries a campaign code; only daily totals per code and step are kept.
 */
export const VISIT_STEPS = ['visit', 'route', 'second_person', 'account'] as const;
export type VisitStep = (typeof VISIT_STEPS)[number];

/** A visit whose address had no code. */
export const DIRECT_SOURCE = 'direct';
/** A code that is not shaped like one of ours. */
export const OTHER_SOURCE = 'other';

/** Reel number plus an optional version letter: a new Reel needs no code change. */
const REEL_CODE_RE = /^[1-9]\d?[a-c]?$/;

export function isReelCode(value: string): boolean {
  return REEL_CODE_RE.test(value);
}

/** What a `ref` value counts as. Anything unknown is one bucket, so nobody can invent rows. */
export function visitSource(ref: unknown): string {
  if (typeof ref !== 'string' || !ref.trim()) return DIRECT_SOURCE;
  const code = ref.trim().toLowerCase();
  return code === DIRECT_SOURCE || isReelCode(code) ? code : OTHER_SOURCE;
}

export function isVisitStep(value: unknown): value is VisitStep {
  return VISIT_STEPS.includes(value as VisitStep);
}

export interface VisitCountRow {
  /** UTC day, `YYYY-MM-DD`. */
  day: string;
  source: string;
  step: VisitStep;
  total: number;
}

export interface VisitCounts {
  /** Last day covered (today, UTC). */
  today: string;
  days: number;
  rows: VisitCountRow[];
}

export const VISIT_RANGES = [7, 30, 90] as const;

/** The last part of the owner page's address (OWNER_PAGE_KEY). Long enough that nobody guesses it. */
export const OWNER_KEY_PATTERN = /^[a-z0-9]{20,64}$/;
export const OWNER_KEY_HEADER = 'X-Page-Key';
