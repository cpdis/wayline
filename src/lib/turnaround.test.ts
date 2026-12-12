import { describe, expect, it } from 'vitest';
import type { Waypoint } from '../types/route';
import { buildLegKey, isTurnaround } from './routing';

const wp = (id: string, lng: number, lat: number): Waypoint => ({ id, lng, lat, modeFromPrev: 'trail' });

describe('isTurnaround', () => {
  it('is true where an out-and-back doubles back', () => {
    expect(isTurnaround(wp('a', 115.75, -31.9), wp('b', 115.76, -31.9), wp('c', 115.75, -31.9))).toBe(true);
  });
  it('is false for straight on and ordinary turns', () => {
    expect(isTurnaround(wp('a', 115.75, -31.9), wp('b', 115.76, -31.9), wp('c', 115.77, -31.9))).toBe(false);
    expect(isTurnaround(wp('a', 115.75, -31.9), wp('b', 115.76, -31.9), wp('c', 115.76, -31.91))).toBe(false);
    expect(isTurnaround(undefined, wp('b', 115.76, -31.9), wp('c', 115.75, -31.9))).toBe(false);
  });
  it('gives legs at a turnaround their own cache key', () => {
    const out = [wp('a', 115.75, -31.9), wp('b', 115.76, -31.9), wp('c', 115.77, -31.9)];
    const back = [...out, wp('d', 115.76, -31.9), wp('e', 115.75, -31.9)];
    expect(buildLegKey(out, 1, 'run')).not.toContain('|ut');
    expect(buildLegKey(back, 1, 'run')).toContain('|ut');
    expect(buildLegKey(back, 2, 'run')).toContain('|ut');
    expect(buildLegKey(back, 0, 'run')).not.toContain('|ut');
  });
});
