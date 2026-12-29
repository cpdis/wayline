import { describe, expect, it } from 'vitest';
import { axisTop, sourceLabel, summariseVisits } from './visitSummary';

describe('summariseVisits', () => {
  const summary = summariseVisits({
    today: '2027-01-02',
    days: 7,
    rows: [
      { day: '2027-01-01', source: 'direct', step: 'visit', total: 2 },
      { day: '2027-01-01', source: '1a', step: 'visit', total: 5 },
      { day: '2027-01-02', source: '1a', step: 'visit', total: 1 },
      { day: '2027-01-02', source: '1a', step: 'route', total: 1 },
      { day: '2027-01-02', source: '10', step: 'visit', total: 4 },
      { day: '2027-01-02', source: 'other', step: 'visit', total: 1 },
      { day: '2026-12-01', source: '1a', step: 'visit', total: 99 },
    ],
  });

  it('lists every Reel in number order, then unknown codes, then no code', () => {
    expect(summary.sources.map((s) => s.source)).toEqual(['1a', '1b', '1c', '2', '3', '10', 'other', 'direct']);
    expect(summary.sources[0]?.totals).toEqual({ visit: 6, route: 1, second_person: 0, account: 0 });
  });

  it('fills every day of the period, across a year end, and leaves out older rows', () => {
    expect(summary.days.map((d) => d.day)).toEqual([
      '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02',
    ]);
    expect(summary.days[5]?.visits).toEqual([
      { label: 'Reel 1a: group chat', total: 5 },
      { label: 'No code', total: 2 },
    ]);
    expect(summary.total.visit).toBe(13);
  });

  it('names a Reel it does not know by its code', () => {
    expect(sourceLabel('4b')).toBe('Reel 4b');
  });
});

it.each([[0, 4], [4, 4], [5, 6], [11, 20], [60, 60], [61, 80], [950, 1000]])('axis for %i tops out at %i', (max, top) => {
  expect(axisTop(max)).toBe(top);
});
