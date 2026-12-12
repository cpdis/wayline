import { describe, expect, it } from 'vitest';
import type { Waypoint } from '../types/route';
import { keepRouteRange, keepWaypointRange } from './routeTrim';

const pts = ['a', 'b', 'c', 'd'].map((id) => ({ id }));
const ids = (l: { id: string }[] | null) => l?.map((p) => p.id) ?? null;

describe('keepWaypointRange', () => {
  it('start here keeps the point and everything after it', () => {
    expect(ids(keepWaypointRange(pts, 'c', 'd'))).toEqual(['c', 'd']);
  });
  it('end here keeps everything up to and including the point', () => {
    expect(ids(keepWaypointRange(pts, 'a', 'b'))).toEqual(['a', 'b']);
  });
  it('keeps a middle section, in either order', () => {
    expect(ids(keepWaypointRange(pts, 'c', 'b'))).toEqual(['b', 'c']);
  });
  it('is a no-op for the whole route and for unknown ids', () => {
    expect(keepWaypointRange(pts, 'a', 'd')).toBeNull();
    expect(keepWaypointRange(pts, 'zz', 'b')).toBeNull();
  });
});

describe('keepRouteRange', () => {
  const route: Waypoint[] = [
    { id: 'a', lng: 0, lat: 0, modeFromPrev: 'trail' },
    { id: 'b', lng: 1, lat: 0, modeFromPrev: 'direct' },
    { id: 'c', lng: 2, lat: 0, modeFromPrev: 'trail' },
    { id: 'd', lng: 3, lat: 0, modeFromPrev: 'manual' },
  ];
  let n = 0;
  const makeId = () => `n${++n}`;
  const cut = (beforeId: string, lng: number) => ({ beforeId, lng, lat: 0 });

  it('a start cut inside a leg adds a new first point and keeps the rest', () => {
    n = 0;
    const out = keepRouteRange(route, cut('c', 1.5), 'd', makeId);
    expect(ids(out)).toEqual(['n1', 'c', 'd']);
    expect(out?.[0]).toMatchObject({ lng: 1.5, modeFromPrev: 'trail' });
  });
  it('an end cut takes the mode of the leg it cuts', () => {
    n = 0;
    const out = keepRouteRange(route, 'a', cut('b', 0.4), makeId);
    expect(ids(out)).toEqual(['a', 'n1']);
    expect(out?.[1]).toMatchObject({ lng: 0.4, modeFromPrev: 'direct' });
  });
  it('cuts at both ends, given in either order', () => {
    n = 0;
    const out = keepRouteRange(route, cut('d', 2.5), cut('b', 0.5), makeId);
    expect(ids(out)).toEqual(['n1', 'b', 'c', 'n2']);
    expect(out?.map((p) => p.lng)).toEqual([0.5, 1, 2, 2.5]);
    expect(out?.[3]?.modeFromPrev).toBe('manual');
  });
  it('two cuts in the same leg keep just that stretch', () => {
    n = 0;
    const out = keepRouteRange(route, cut('c', 1.2), cut('c', 1.7), makeId);
    expect(out?.map((p) => [p.lng, p.modeFromPrev])).toEqual([
      [1.2, 'trail'],
      [1.7, 'trail'],
    ]);
  });
  it('point ids alone behave like keepWaypointRange', () => {
    expect(ids(keepRouteRange(route, 'b', 'c', makeId))).toEqual(['b', 'c']);
  });
  it('is a no-op for the whole route, unknown ids, or a cut before the first point', () => {
    expect(keepRouteRange(route, 'a', 'd', makeId)).toBeNull();
    expect(keepRouteRange(route, 'zz', 'd', makeId)).toBeNull();
    expect(keepRouteRange(route, cut('a', 0), 'd', makeId)).toBeNull();
  });
});
