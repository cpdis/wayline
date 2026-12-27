import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { estimateMovingTimeSeconds } from './geo';
import type { MapComment } from '../types/route';
import { computePacePlan } from './paceCalculator';
import {
  computePaceCard,
  condenseSplits,
  DEFAULT_PACE_INPUTS,
  formatRideSpeedInput,
  formatRunPaceInput,
  loadPaceInputs,
  paceStartFrom,
  parseRideSpeed,
  parseRunPace,
  formatDurationInput,
  layoutPaceCard,
  parseDuration,
  parseStartTime,
  resolvePaceTarget,
  savePaceInputs,
  selectEtaStops,
  type CardItem,
} from './paceCard';
import { METERS_PER_DEG_LAT, meridianRoute } from './testRoutes';

const hilly = meridianRoute(10_000, (d) => 50 + 40 * Math.sin(d / 900));

function pin(id: string, text: string, alongMeters: number, offEastMeters = 0, resolved = false): MapComment {
  const lat = -31.95 + alongMeters / METERS_PER_DEG_LAT;
  const lng = 115.86 + offEastMeters / (METERS_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180));
  return {
    id,
    lng,
    lat,
    resolved,
    createdAt: 0,
    messages: [{ id: `${id}m`, authorId: 'u', authorName: 'A', authorColor: '#000', text, createdAt: 0 } as MapComment['messages'][number]],
  };
}

describe('pace card inputs', () => {
  it('parses durations, start times and rejects junk', () => {
    expect(parseDuration('5:30')).toBe(330);
    expect(parseDuration('1:45:00')).toBe(6300);
    expect(parseDuration('45')).toBe(2700);
    expect(parseDuration('5:75')).toBeNull();
    expect(parseDuration('abc')).toBeNull();
    expect(parseDuration('0:00')).toBeNull();
    expect(parseStartTime('06:30')).toBe(390);
    expect(parseStartTime('24:00')).toBeNull();
    expect(parseStartTime('')).toBeNull();
  });

  it('adds colons to durations typed on a digits-only keypad', () => {
    const type = (keys: string, from = '') => [...keys].reduce((text, key) => formatDurationInput(text + key), from);
    expect(type('530')).toBe('5:30');
    expect(type('1030')).toBe('10:30');
    expect(type('5000')).toBe('50:00');
    expect(type('14500')).toBe('1:45:00');
    expect(type('103000')).toBe('10:30:00');
    // Retyping after a backspace, and typing the colons by hand.
    expect(type('45', '5:')).toBe('5:45');
    expect(type('5:30')).toBe('5:30');
    expect(type('1:45:00')).toBe('1:45:00');
    expect(formatDurationInput('45')).toBe('45');
    expect(formatDurationInput('')).toBe('');
    expect(formatDurationInput('abc')).toBe('abc');
  });

  it('resolves run pace per app unit, bike speed, and finish time', () => {
    expect(resolvePaceTarget({ ...DEFAULT_PACE_INPUTS, paceText: '8:00' }, 'run', 'mi')).toEqual({
      ok: true,
      target: { kind: 'pace', seconds: 480, per: 'mi' },
    });
    const bike = resolvePaceTarget({ ...DEFAULT_PACE_INPUTS, speedText: '30' }, 'bike', 'km');
    expect(bike.ok && bike.target.kind === 'pace' && bike.target.seconds).toBe(120);
    expect(resolvePaceTarget({ ...DEFAULT_PACE_INPUTS, mode: 'finish', finishText: '50:00' }, 'run', 'km')).toEqual({
      ok: true,
      target: { kind: 'finish', seconds: 3000 },
    });
    expect(resolvePaceTarget({ ...DEFAULT_PACE_INPUTS, paceText: '0:30' }, 'run', 'km').ok).toBe(false);
  });
});

describe('ETA stops', () => {
  it('keeps unresolved pins near the route, in route order, and hides far-off ones', () => {
    const plan = computePacePlan(hilly, { target: { kind: 'pace', seconds: 300 }, unit: 'km' });
    const stops = selectEtaStops(plan, [
      pin('b', 'Water fountain', 6000, 20),
      pin('a', 'Regroup', 2000),
      pin('far', 'Cafe in town', 5000, 900),
      pin('done', 'Old note', 3000, 0, true),
      pin('empty', '   ', 4000),
    ]);
    expect(stops.map((s) => s.id)).toEqual(['a', 'b']);
    expect(stops[0]!.alongMeters).toBeCloseTo(2000, -1);
    expect(stops[1]!.label).toBe('Water fountain');
  });

  it('computes the whole card with clock times from the start time', () => {
    const now = new Date(2026, 11, 8, 12, 0);
    const result = computePaceCard({
      coords: hilly,
      sport: 'run',
      unit: 'km',
      inputs: { ...DEFAULT_PACE_INPUTS, mode: 'finish', finishText: '50:00', startText: '06:30' },
      comments: [pin('a', 'Water', 5000)],
      now,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.totalSeconds).toBeCloseTo(3000, 6);
    expect(result.plan.startTimeMs).toBe(new Date(2026, 11, 8, 6, 30).getTime());
    expect(result.stops[0]!.clockTimeMs).toBeGreaterThan(result.plan.startTimeMs!);
  });

  it('refuses an empty route', () => {
    expect(computePaceCard({ coords: [], sport: 'run', unit: 'km', inputs: DEFAULT_PACE_INPUTS, comments: [] }).ok).toBe(false);
  });
});

describe('condenseSplits', () => {
  it('groups long rides into at most maxRows rows with exact totals', () => {
    const ride = meridianRoute(100_000, () => 10, 50);
    const plan = computePacePlan(ride, { target: { kind: 'pace', seconds: 120 }, sport: 'bike', unit: 'km' });
    expect(plan.splits).toHaveLength(100);
    const rows = condenseSplits(plan.splits, 'km', 42);
    expect(rows.length).toBeLessThanOrEqual(42);
    expect(rows[rows.length - 1]!.cumulativeSeconds).toBeCloseTo(plan.totalSeconds, 6);
    expect(rows.reduce((a, r) => a + r.splitSeconds, 0)).toBeCloseTo(plan.totalSeconds, 6);
    expect(rows[0]!.label).toBe('3.00 km');
    expect(condenseSplits(plan.splits.slice(0, 5), 'km', 42).map((r) => r.label)).toEqual(['1', '2', '3', '4', '5']);
  });
});

describe('layoutPaceCard', () => {
  const texts = (items: CardItem[]) => items.flatMap((i) => (i.kind === 'text' ? [i.text] : []));

  function inBounds(layout: ReturnType<typeof layoutPaceCard>) {
    for (const item of layout.items) {
      if (item.kind === 'text') {
        expect(item.x).toBeGreaterThanOrEqual(0);
        expect(item.x).toBeLessThanOrEqual(layout.width);
        expect(item.y).toBeLessThanOrEqual(layout.height);
      } else if (item.kind === 'rect') {
        expect(item.x + item.w).toBeLessThanOrEqual(layout.width);
        expect(item.y + item.h).toBeLessThanOrEqual(layout.height);
      }
    }
  }

  it('lays out title, totals, every split, stops and the model label within the card', () => {
    const plan = computePacePlan(hilly, {
      target: { kind: 'pace', seconds: 300 },
      unit: 'km',
      startTime: new Date(2026, 11, 8, 6, 0),
    });
    const stops = selectEtaStops(plan, [pin('a', 'Water fountain · Kings Park', 4200)]);
    const layout = layoutPaceCard({ title: 'Sunday Long Run', plan, stops, timeZone: 'UTC' });
    const t = texts(layout.items);
    expect(layout.width).toBe(1080);
    expect(t).toContain('Sunday Long Run');
    expect(t).toContain('Finish time');
    expect(t.filter((s) => /^\d+$/.test(s))).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
    expect(t).toContain('Water fountain · Kings Park');
    expect(t).toContain('Clock');
    expect(t.some((s) => s.includes('Minetti'))).toBe(true);
    expect(layout.items.some((i) => i.kind === 'area')).toBe(true);
    inBounds(layout);
  });

  it('uses two columns for long routes and grows with content', () => {
    const marathon = meridianRoute(42_195, (d) => 30 + 20 * Math.sin(d / 3000), 25);
    const plan = computePacePlan(marathon, { target: { kind: 'pace', seconds: 330 }, unit: 'km' });
    const short = layoutPaceCard({ title: 'x', plan: computePacePlan(hilly, { target: { kind: 'pace', seconds: 330 } }), stops: [] });
    const long = layoutPaceCard({ title: 'Marathon', plan, stops: [] });
    const splitLabels = texts(long.items).filter((s) => /^\d+$/.test(s));
    expect(splitLabels).toHaveLength(43);
    const xs = new Set(long.items.flatMap((i) => (i.kind === 'text' && i.text === '#' ? [i.x] : [])));
    expect(xs.size).toBe(2);
    expect(long.height).toBeGreaterThan(short.height);
    expect(texts(long.items)).not.toContain('Clock');
    inBounds(long);
  });

  it('labels the bike model honestly', () => {
    const plan = computePacePlan(hilly, { target: { kind: 'pace', seconds: 120 }, sport: 'bike' });
    const t = texts(layoutPaceCard({ title: 'Ride', plan, stops: [] }).items);
    expect(t.some((s) => s.includes('simple speed model'))).toBe(true);
    expect(t.some((s) => s.includes('Minetti'))).toBe(false);
  });
});

describe('flat speed settings', () => {
  it('reads and shows run pace in the chosen unit', () => {
    expect(parseRunPace('5:00', 'km')).toBe(300);
    const perKm = parseRunPace('8:00', 'mi');
    expect(perKm).toBeCloseTo(298.26, 1);
    expect(formatRunPaceInput(perKm as number, 'mi')).toBe('8:00');
    expect(formatRunPaceInput(330, 'mi')).toBe('8:51');
    expect(parseRunPace('0:30', 'km')).toBeNull();
    expect(parseRunPace('', 'km')).toBeNull();
  });

  it('reads and shows ride speed in the chosen unit', () => {
    expect(parseRideSpeed('30', 'km')).toBe(30);
    const kmh = parseRideSpeed('18.5', 'mi');
    expect(formatRideSpeedInput(kmh as number, 'mi')).toBe('18.5');
    expect(formatRideSpeedInput(24, 'mi')).toBe('14.9');
    expect(parseRideSpeed('fast', 'km')).toBeNull();
  });

  it('keeps the default estimate and scales flat and climbing time together', () => {
    expect(estimateMovingTimeSeconds(10_000, 100, 'run')).toBe(3090);
    expect(estimateMovingTimeSeconds(24_000, 600, 'bike')).toBe(7200);
    const speeds = { runSecondsPerKm: 600, rideKmh: 48 };
    expect(estimateMovingTimeSeconds(10_000, 100, 'run', speeds)).toBe(6180);
    expect(estimateMovingTimeSeconds(24_000, 600, 'bike', speeds)).toBe(3600);
  });
});

describe('where the pace card starts', () => {
  const KEY = 'wayline:pace_card_v1:room';
  let store: Map<string, string>;
  beforeEach(() => {
    store = new Map();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const start = paceStartFrom({ runSecondsPerKm: 270, rideKmh: 28 }, 'km');

  it('uses the pace and speed from Settings', () => {
    expect(start).toEqual({ paceText: '4:30', speedText: '28' });
    expect(loadPaceInputs('room', start)).toMatchObject(start);
  });

  it('follows a later change in Settings until a pace is typed for the route', () => {
    savePaceInputs('room', loadPaceInputs('room', start), start);
    const later = { paceText: '6:00', speedText: '20' };
    expect(loadPaceInputs('room', later)).toMatchObject(later);
    savePaceInputs('room', { ...loadPaceInputs('room', later), paceText: '5:30' }, later);
    expect(loadPaceInputs('room', start)).toMatchObject({ paceText: '5:30', speedText: '28' });
  });

  it('treats the old starting values in earlier saved cards as not typed', () => {
    store.set(KEY, JSON.stringify({ mode: 'finish', paceText: '5:30', speedText: '31', finishText: '45:00', startText: '' }));
    expect(loadPaceInputs('room', start)).toMatchObject({ mode: 'finish', paceText: '4:30', speedText: '31', finishText: '45:00' });
  });
});
