import { describe, expect, it } from 'vitest';
import {
  buildSignatureIndex,
  findBySignature,
  keysToPrune,
  legSignature,
  segmentCacheLimits,
} from './segmentCachePolicy';

const leg = (i: number, prefs = '', prev = '_', next = '_') =>
  `v5|${prev}|${i},0->${i + 1},0|${next}|direct|run${prefs}`;

describe('legSignature', () => {
  it('drops neighbour context but keeps prefs and turnaround flags', () => {
    expect(legSignature('v5|1,1|2,2->3,3|4,4|trail|run|road|ut')).toBe('v5|2,2->3,3|trail|run|road|ut');
  });
  it('leaves manual and placeholder keys alone', () => {
    expect(legSignature('v5|1,1->2,2|manual|run')).toBe('v5|1,1->2,2|manual|run');
    expect(legSignature('pending:abc')).toBe('pending:abc');
  });
});

describe('keysToPrune', () => {
  it('keeps a 126-leg route through a preference toggle and back', () => {
    const original = Array.from({ length: 126 }, (_, i) => leg(i));
    const toggled = Array.from({ length: 126 }, (_, i) => leg(i, '|road'));
    // While the toggle is on, the toggled legs are active: the originals must survive.
    expect(keysToPrune([...original, ...toggled], toggled)).toEqual([]);
  });
  it('prunes the oldest inactive keys once over the cap', () => {
    const active = Array.from({ length: 10 }, (_, i) => leg(i));
    const junk = Array.from({ length: 200 }, (_, i) => leg(1000 + i));
    const pruned = keysToPrune([...junk, ...active], active);
    const { target } = segmentCacheLimits(10);
    expect(pruned).toHaveLength(210 - target);
    expect(pruned[0]).toBe(junk[0]);
    expect(pruned.some((k) => active.includes(k))).toBe(false);
  });
  it('keeps a leg cached under an older neighbour context', () => {
    const old = leg(5, '', '9,9', '8,8');
    const current = leg(5, '', '7,7', '8,8');
    const junk = Array.from({ length: 300 }, (_, i) => leg(1000 + i));
    expect(keysToPrune([old, ...junk], [current])).not.toContain(old);
  });
});

describe('findBySignature', () => {
  it('finds the same leg under another context', () => {
    const cache = { [leg(1, '', '0,0', '2,0')]: 'geometry' };
    const key = leg(1, '', '5,5', '2,0');
    expect(findBySignature(cache, key)).toBe('geometry');
    expect(findBySignature(cache, key, buildSignatureIndex(Object.keys(cache)))).toBe('geometry');
  });
  it('does not match a different preference set', () => {
    const cache = { [leg(1)]: 'geometry' };
    expect(findBySignature(cache, leg(1, '|road'))).toBeUndefined();
  });
});
