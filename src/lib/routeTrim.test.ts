import { describe, expect, it } from 'vitest';
import { keepWaypointRange } from './routeTrim';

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
