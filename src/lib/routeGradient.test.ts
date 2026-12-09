import { describe, expect, it } from 'vitest';
import {
  buildLineGradientExpression,
  classifyGrade,
  computeRouteGradient,
  GRADIENT_BAND_COLORS,
  summarizeGradientComposition,
  type LineGradientExpression,
} from './routeGradient';
import type { RouteCoordInput } from './routeProfile';
import { meridianRoute, mulberry32 } from './testRoutes';

function assertValidExpression(expr: LineGradientExpression, maxStops = 256) {
  expect(expr[0]).toBe('interpolate');
  expect(expr[1]).toEqual(['linear']);
  expect(expr[2]).toEqual(['line-progress']);
  const body = expr.slice(3);
  expect(body.length % 2).toBe(0);
  const positions: number[] = [];
  for (let i = 0; i < body.length; i += 2) {
    const pos = body[i];
    const color = body[i + 1];
    expect(typeof pos).toBe('number');
    expect(typeof color).toBe('string');
    expect(color).toMatch(/^#[0-9a-f]{6}$/);
    positions.push(pos as number);
  }
  expect(positions.length).toBeGreaterThanOrEqual(2);
  expect(positions.length).toBeLessThanOrEqual(maxStops);
  expect(positions[0]).toBe(0);
  expect(positions[positions.length - 1]).toBe(1);
  for (let i = 1; i < positions.length; i++) {
    expect(Number.isFinite(positions[i])).toBe(true);
    expect(positions[i]!).toBeGreaterThan(positions[i - 1]!);
  }
}

/** 1 km flat, 500 m +5%, 400 m +9%, 300 m +15%, 600 m -5%, 1 km flat. */
function stagedProfile(d: number): number {
  const legs: Array<[number, number]> = [
    [1000, 0],
    [500, 0.05],
    [400, 0.09],
    [300, 0.15],
    [600, -0.05],
    [1000, 0],
  ];
  let ele = 100;
  let at = 0;
  for (const [len, g] of legs) {
    const take = Math.max(0, Math.min(len, d - at));
    ele += take * g;
    at += len;
  }
  return ele;
}

describe('classifyGrade', () => {
  it('uses the plan bands by absolute grade and keeps direction', () => {
    expect(classifyGrade(2.9)).toEqual({ band: 'easy', direction: 'flat' });
    expect(classifyGrade(-2.9)).toEqual({ band: 'easy', direction: 'flat' });
    expect(classifyGrade(3)).toEqual({ band: 'moderate', direction: 'climb' });
    expect(classifyGrade(-5)).toEqual({ band: 'moderate', direction: 'descent' });
    expect(classifyGrade(8)).toEqual({ band: 'steep', direction: 'climb' });
    expect(classifyGrade(-12)).toEqual({ band: 'severe', direction: 'descent' });
    expect(classifyGrade(Number.NaN).band).toBe('easy');
  });
});

describe('computeRouteGradient', () => {
  const gradient = computeRouteGradient(meridianRoute(3800, stagedProfile));

  it('finds each band with descents distinguishable from climbs', () => {
    const bands = gradient.runs.map((r) => `${r.band}:${r.direction}`);
    expect(bands).toContain('moderate:climb');
    expect(bands).toContain('steep:climb');
    expect(bands).toContain('severe:climb');
    expect(bands).toContain('moderate:descent');
    const descent = gradient.runs.find((r) => r.direction === 'descent');
    expect(descent?.averageGradePercent).toBeLessThan(-3);
    // Runs tile the route without gaps.
    expect(gradient.runs[0]?.startMeters).toBe(0);
    expect(gradient.runs[gradient.runs.length - 1]?.endMeters).toBeCloseTo(3800, 6);
    for (let i = 1; i < gradient.runs.length; i++) {
      expect(gradient.runs[i]?.startMeters).toBe(gradient.runs[i - 1]?.endMeters);
    }
  });

  it('summarises composition to 100%', () => {
    const summary = summarizeGradientComposition(gradient);
    expect(summary.map((s) => s.band)).toEqual(['easy', 'moderate', 'steep', 'severe']);
    const pct = summary.reduce((a, s) => a + s.percent, 0);
    expect(pct).toBeCloseTo(100, 9);
    expect(summary.reduce((a, s) => a + s.roundedPercent, 0)).toBe(100);
    const dist = summary.reduce((a, s) => a + s.distanceMeters, 0);
    expect(dist).toBeCloseTo(3800, 6);
    const moderate = summary[1]!;
    expect(moderate.climbMeters).toBeGreaterThan(300);
    expect(moderate.descentMeters).toBeGreaterThan(400);
    // Easy is ~2 km of 3.8 km (smoothing blurs edges by a few tens of meters).
    expect(summary[0]!.percent).toBeGreaterThan(48);
    expect(summary[0]!.percent).toBeLessThan(58);
  });

  it('summarises degenerate input as 100% easy', () => {
    const summary = summarizeGradientComposition(computeRouteGradient([]));
    expect(summary[0]?.percent).toBe(100);
    expect(summary.reduce((a, s) => a + s.roundedPercent, 0)).toBe(100);
  });
});

describe('buildLineGradientExpression', () => {
  it('emits hard band edges with plan colours', () => {
    const expr = buildLineGradientExpression(computeRouteGradient(meridianRoute(3800, stagedProfile)));
    assertValidExpression(expr);
    const colors = new Set(expr.slice(3).filter((v) => typeof v === 'string'));
    expect(colors).toEqual(new Set(Object.values(GRADIENT_BAND_COLORS)));
  });

  const adversarial: Record<string, RouteCoordInput[]> = {
    empty: [],
    singlePoint: [[115.86, -31.95, 10]],
    duplicatePoints: [
      [115.86, -31.95, 10],
      [115.86, -31.95, 50],
      [115.86, -31.95, 10],
    ],
    zeroLengthSegments: meridianRoute(500, (d) => d * 0.2).flatMap((c) => [c, c, c]),
    missingElevation: meridianRoute(800, () => Number.NaN),
    partialElevation: meridianRoute(800, (d) => (d % 100 === 0 ? d * 0.1 : Number.NaN)),
    noElevationTuple: meridianRoute(300, () => 0).map(([lng, lat]) => [lng, lat] as const),
    tiny: meridianRoute(3, (d) => d * 0.5, 1),
    nonFiniteCoords: [
      [Number.NaN, 0, 0],
      [115.86, -31.95, 0],
      [115.86, -31.949, 30],
    ],
  };

  for (const [name, coords] of Object.entries(adversarial)) {
    it(`stays strictly increasing on ${name}`, () => {
      assertValidExpression(buildLineGradientExpression(computeRouteGradient(coords)));
    });
  }

  it('caps the stop count and still covers [0, 1] on very jagged input', () => {
    const rand = mulberry32(7);
    const coords = meridianRoute(20000, () => rand() * 30, 10);
    const gradient = computeRouteGradient(coords, { windowMeters: 10 });
    expect(gradient.runs.length).toBeGreaterThan(200);
    for (const maxStops of [2, 3, 16, 64]) {
      assertValidExpression(buildLineGradientExpression(gradient, { maxStops }), maxStops);
    }
  });

  it('nudges hand-made overlapping or zero-width runs into valid stops', () => {
    const expr = buildLineGradientExpression({
      totalMeters: 100,
      hasElevation: true,
      runs: [
        { startMeters: 0, endMeters: 0, band: 'steep', direction: 'climb', averageGradePercent: 8, maxGradePercent: 8 },
        { startMeters: 0, endMeters: 50, band: 'easy', direction: 'flat', averageGradePercent: 0, maxGradePercent: 1 },
        { startMeters: 40, endMeters: 50, band: 'severe', direction: 'climb', averageGradePercent: 12, maxGradePercent: 14 },
        { startMeters: 50, endMeters: 50.000001, band: 'moderate', direction: 'descent', averageGradePercent: -4, maxGradePercent: -4 },
        { startMeters: 50, endMeters: 100, band: 'moderate', direction: 'climb', averageGradePercent: 4, maxGradePercent: 5 },
      ],
    }, { minRunMeters: 0 });
    assertValidExpression(expr);
  });
});
