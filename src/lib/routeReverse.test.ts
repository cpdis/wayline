import { describe, expect, it } from 'vitest';
import type { Waypoint } from '../types/route';
import { reverseWaypoints } from './routeReverse';

const wp = (id: string, modeFromPrev: Waypoint['modeFromPrev']): Waypoint => ({ id, lng: 0, lat: 0, modeFromPrev });

describe('reverseWaypoints', () => {
  it('keeps each leg on its routing mode', () => {
    // legs: a→b trail, b→c manual, c→d direct
    const out = reverseWaypoints([wp('a', 'trail'), wp('b', 'trail'), wp('c', 'manual'), wp('d', 'direct')]);
    expect(out.map((w) => w.id)).toEqual(['d', 'c', 'b', 'a']);
    // legs: d→c direct, c→b manual, b→a trail
    expect(out.slice(1).map((w) => w.modeFromPrev)).toEqual(['direct', 'manual', 'trail']);
  });
  it('reversing twice gives the original route', () => {
    const list = [wp('a', 'direct'), wp('b', 'trail'), wp('c', 'manual')];
    expect(reverseWaypoints(reverseWaypoints(list))).toEqual(list);
  });
  it('leaves short lists alone', () => {
    expect(reverseWaypoints([wp('a', 'trail')])).toEqual([wp('a', 'trail')]);
  });
});
