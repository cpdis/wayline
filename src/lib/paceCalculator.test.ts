import { describe, expect, it } from 'vitest';
import type { RouteSegment } from '../types/route';
import {
  bikeTimeRatio,
  computePacePlan,
  etaAtPoints,
  formatClockDuration,
  formatPaceSummary,
  METERS_PER_MILE,
  minettiCostOfRunning,
  minettiCostRatio,
  timeAtDistance,
} from './paceCalculator';
import { flattenSegmentCoords } from './routeProfile';
import { meridianRoute, METERS_PER_DEG_LAT, mulberry32, type Coord } from './testRoutes';

const flat = () => 20;
const sumSplits = (plan: ReturnType<typeof computePacePlan>) =>
  plan.splits.reduce((acc, s) => acc + s.splitSeconds, 0);

/** Rolling hills: 40 m amplitude, 2 km wavelength. */
const hills = (d: number) => 50 + 40 * Math.sin((2 * Math.PI * d) / 2000);

describe('Minetti (2002) cost curve', () => {
  it('normalises flat ground to 1', () => {
    expect(minettiCostOfRunning(0)).toBeCloseTo(3.6, 12);
    expect(minettiCostRatio(0)).toBe(1);
  });

  it('makes uphill costlier, moderate downhill cheaper, steep downhill costlier again', () => {
    expect(minettiCostRatio(0.05)).toBeGreaterThan(1);
    expect(minettiCostRatio(0.2)).toBeGreaterThan(minettiCostRatio(0.05));
    expect(minettiCostRatio(-0.05)).toBeLessThan(1);
    expect(minettiCostRatio(-0.1)).toBeLessThan(minettiCostRatio(-0.05));
    // Past the optimum (~ -20%) cost rises again; at the -45% limit it exceeds flat.
    expect(minettiCostRatio(-0.4)).toBeGreaterThan(minettiCostRatio(-0.2));
    expect(minettiCostRatio(-0.45)).toBeGreaterThan(1);
  });

  it('clamps to the ±45% validity range and tolerates NaN', () => {
    expect(minettiCostRatio(0.9)).toBe(minettiCostRatio(0.45));
    expect(minettiCostRatio(-2)).toBe(minettiCostRatio(-0.45));
    expect(minettiCostRatio(Number.NaN)).toBe(1);
  });

  it('uses a separate heuristic for bikes (flat = 1, monotonic climb, floored descent)', () => {
    expect(bikeTimeRatio(0)).toBe(1);
    expect(bikeTimeRatio(0.08)).toBeCloseTo(1.8, 10);
    expect(bikeTimeRatio(-0.05)).toBeCloseTo(0.8, 10);
    expect(bikeTimeRatio(-0.3)).toBe(0.6);
  });
});

describe('computePacePlan', () => {
  it('reproduces the target pace exactly on a flat route', () => {
    const plan = computePacePlan(meridianRoute(10000, flat), { target: { kind: 'pace', seconds: 300 } });
    expect(plan.totalDistanceMeters).toBeCloseTo(10000, 6);
    expect(plan.totalSeconds).toBeCloseTo(3000, 6);
    expect(plan.splits).toHaveLength(10);
    for (const s of plan.splits) expect(s.paceSecondsPerUnit).toBeCloseTo(300, 6);
    expect(plan.flatPaceSecondsPerKm).toBe(300);
    expect(plan.ascentMeters).toBe(0);
  });

  it('solves a target finish time exactly on a hilly route', () => {
    const coords = meridianRoute(12345, hills);
    const plan = computePacePlan(coords, { target: { kind: 'finish', seconds: 3600 } });
    expect(Math.abs(plan.totalSeconds - 3600)).toBeLessThan(1);
    expect(plan.totalSeconds).toBe(3600);
    // Re-running with the solved flat pace gives the same finish time.
    const check = computePacePlan(coords, { target: { kind: 'pace', seconds: plan.flatPaceSecondsPerKm } });
    expect(Math.abs(check.totalSeconds - 3600)).toBeLessThan(1e-6);
    // Hills cost time overall, so the flat-equivalent pace must be faster than the average.
    expect(plan.flatPaceSecondsPerKm).toBeLessThan(plan.averagePaceSecondsPerKm);
  });

  it('split times sum to the total, including a partial last split', () => {
    const plan = computePacePlan(meridianRoute(10500, hills), { target: { kind: 'pace', seconds: 330 } });
    expect(plan.splits).toHaveLength(11);
    const last = plan.splits[10];
    expect(last?.distanceMeters).toBeCloseTo(500, 6);
    expect(last?.cumulativeSeconds).toBe(plan.totalSeconds);
    expect(sumSplits(plan)).toBeCloseTo(plan.totalSeconds, 6);
    const ascent = plan.splits.reduce((a, s) => a + s.ascentMeters, 0);
    expect(ascent).toBeCloseTo(plan.ascentMeters, 6);
  });

  it('slows uphill splits and speeds gentle downhill splits relative to flat pace', () => {
    // 1 km at +6% then 1 km at -6%.
    const ele = (d: number) => (d <= 1000 ? d * 0.06 : 60 - (d - 1000) * 0.06);
    const plan = computePacePlan(meridianRoute(2000, ele), { target: { kind: 'pace', seconds: 300 } });
    const [up, down] = plan.splits;
    expect(up?.paceSecondsPerUnit).toBeGreaterThan(300);
    expect(down?.paceSecondsPerUnit).toBeLessThan(300);
    expect(up?.averageGradePercent).toBeGreaterThan(5);
    expect(down?.averageGradePercent).toBeLessThan(-5);
  });

  it('supports miles for splits and for the pace input', () => {
    const coords = meridianRoute(5 * METERS_PER_MILE, flat, 8);
    const plan = computePacePlan(coords, { target: { kind: 'pace', seconds: 480, per: 'mi' }, unit: 'mi' });
    expect(plan.splits).toHaveLength(5);
    expect(plan.totalSeconds).toBeCloseTo(2400, 6);
    for (const s of plan.splits) expect(s.paceSecondsPerUnit).toBeCloseTo(480, 6);
    // Same pace expressed per km, displayed in miles.
    const perKm = computePacePlan(coords, { target: { kind: 'pace', seconds: 480 / 1.609344 }, unit: 'mi' });
    expect(perKm.totalSeconds).toBeCloseTo(2400, 6);
  });

  it('adds clock times from an optional start time', () => {
    const start = Date.UTC(2026, 11, 8, 6, 0, 0);
    const plan = computePacePlan(meridianRoute(5000, flat), {
      target: { kind: 'pace', seconds: 300 },
      startTime: new Date(start),
    });
    expect(plan.startTimeMs).toBe(start);
    expect(plan.finishTimeMs).toBeCloseTo(start + 1500 * 1000, 3);
    expect(plan.splits[0]?.clockTimeMs).toBeCloseTo(start + 300 * 1000, 3);
  });

  it('smooths DEM noise so it does not inflate the time', () => {
    const rand = mulberry32(42);
    const noisy = meridianRoute(10000, () => 20 + (rand() - 0.5) * 4, 10);
    const target = { kind: 'pace', seconds: 300 } as const;
    const raw = computePacePlan(noisy, { target, smoothingWindowMeters: 0 });
    const smoothed = computePacePlan(noisy, { target });
    const rawError = raw.totalSeconds / 3000 - 1;
    const smoothError = smoothed.totalSeconds / 3000 - 1;
    expect(rawError).toBeGreaterThan(0.05);
    expect(Math.abs(smoothError)).toBeLessThan(0.02);
    expect(smoothed.ascentMeters).toBeLessThan(raw.ascentMeters / 3);
  });

  it('handles missing elevation, duplicates, single points and empty input', () => {
    const coords: Coord[] = meridianRoute(3000, hills);
    coords[5] = [coords[5]![0], coords[5]![1], Number.NaN];
    coords.splice(10, 0, coords[10]!, coords[10]!);
    const plan = computePacePlan(coords, { target: { kind: 'pace', seconds: 300 } });
    expect(Number.isFinite(plan.totalSeconds)).toBe(true);

    const noEle = computePacePlan(
      meridianRoute(2000, () => Number.NaN),
      { target: { kind: 'pace', seconds: 300 } }
    );
    expect(noEle.totalSeconds).toBeCloseTo(600, 6);

    const single = computePacePlan([[115, -31, 5]], { target: { kind: 'finish', seconds: 100 } });
    expect(single.totalSeconds).toBe(0);
    expect(single.splits).toHaveLength(0);

    const empty = computePacePlan([], { target: { kind: 'pace', seconds: 300 } });
    expect(empty.totalSeconds).toBe(0);
    expect(etaAtPoints(empty, [{ id: 'a', lng: 0, lat: 0 }])).toEqual([]);

    expect(() => computePacePlan(coords, { target: { kind: 'pace', seconds: 0 } })).toThrow(RangeError);
  });

  it('builds the coordinate list from routed segments without duplicate junctions', () => {
    const a = meridianRoute(1000, flat);
    const b = meridianRoute(1000, flat, 10, 115.86, a[a.length - 1]![1]);
    const seg = (coords: Coord[], pending = false): RouteSegment => ({
      key: 'k',
      fromId: 'a',
      toId: 'b',
      mode: 'trail',
      sport: 'run',
      coords,
      distanceMeters: 1000,
      ascentMeters: 0,
      descentMeters: 0,
      durationSeconds: 0,
      provider: 'manual',
      maneuvers: [],
      elevationPending: pending || undefined,
    });
    const flatCoords = flattenSegmentCoords([seg(a), seg(b, true)]);
    expect(flatCoords).toHaveLength(a.length + b.length - 1);
    expect(Number.isNaN(flatCoords[flatCoords.length - 1]![2])).toBe(true);
    const plan = computePacePlan(flatCoords, { target: { kind: 'pace', seconds: 300 } });
    expect(plan.totalSeconds).toBeCloseTo(600, 6);
  });
});

describe('etaAtPoints', () => {
  const lng = 115.86;
  const lat0 = -31.95;
  const latAt = (d: number) => lat0 + d / METERS_PER_DEG_LAT;
  const eastOffset = (m: number) => m / (METERS_PER_DEG_LAT * Math.cos((lat0 * Math.PI) / 180));

  it('snaps off-route pins to the nearest along-route position', () => {
    const start = Date.UTC(2026, 11, 8, 6, 0, 0);
    const plan = computePacePlan(meridianRoute(10000, flat), {
      target: { kind: 'pace', seconds: 300 },
      startTime: start,
    });
    const [water, before] = etaAtPoints(plan, [
      { id: 'water', lng: lng + eastOffset(20), lat: latAt(2500) },
      { id: 'before', lng, lat: latAt(-300) },
    ]);
    expect(water?.id).toBe('water');
    expect(water?.alongMeters).toBeCloseTo(2500, 0);
    expect(water?.offRouteMeters).toBeCloseTo(20, 0);
    expect(water?.elapsedSeconds).toBeCloseTo(750, 0);
    expect(water?.clockTimeMs).toBeCloseTo(start + 750_000, -3);
    expect(before?.alongMeters).toBe(0);
    expect(before?.elapsedSeconds).toBe(0);
  });

  it('returns the first pass on an out-and-back', () => {
    const out = meridianRoute(5000, flat);
    const back = [...out].reverse().slice(1);
    const plan = computePacePlan([...out, ...back], { target: { kind: 'pace', seconds: 300 } });
    expect(plan.totalDistanceMeters).toBeCloseTo(10000, 6);
    const [p2k, turn] = etaAtPoints(plan, [
      { id: '2k', lng: lng + eastOffset(5), lat: latAt(2000) },
      { id: 'turn', lng, lat: latAt(5000) },
    ]);
    expect(p2k?.alongMeters).toBeCloseTo(2000, 0);
    expect(p2k?.elapsedSeconds).toBeCloseTo(600, 0);
    expect(turn?.alongMeters).toBeCloseTo(5000, 0);
  });

  it('agrees with timeAtDistance', () => {
    const plan = computePacePlan(meridianRoute(4000, hills), { target: { kind: 'pace', seconds: 300 } });
    const [eta] = etaAtPoints(plan, [{ id: 'x', lng, lat: latAt(1234) }]);
    expect(eta?.elapsedSeconds).toBeCloseTo(timeAtDistance(plan, 1234), 3);
  });
});

describe('formatPaceSummary', () => {
  it('produces a plain-text summary with splits, finish and stops', () => {
    const start = Date.UTC(2026, 11, 8, 6, 0, 0);
    const plan = computePacePlan(meridianRoute(3000, flat), {
      target: { kind: 'pace', seconds: 300 },
      startTime: start,
    });
    const stops = etaAtPoints(plan, [{ id: 'c1', lng: 115.86, lat: -31.95 + 1500 / METERS_PER_DEG_LAT }]).map(
      (e) => ({ ...e, label: 'Water' })
    );
    const text = formatPaceSummary(plan, { title: 'Sunday long run', stops, timeZone: 'UTC' });
    expect(text).toContain('Sunday long run · 3.00 km');
    expect(text).toContain('Flat pace: 5:00 /km');
    expect(text).toContain('Finish: 15:00');
    expect(text).toContain('start 06:00 → finish 06:15');
    expect(text).toContain('Splits:');
    expect(text).toContain('Water · 1.50 km · 7:30 (06:07)');
    expect(text.split('\n').filter((l) => /^\s+\d+\s/.test(l))).toHaveLength(3);
  });

  it('formats durations', () => {
    expect(formatClockDuration(59.6)).toBe('1:00');
    expect(formatClockDuration(3725)).toBe('1:02:05');
  });
});
