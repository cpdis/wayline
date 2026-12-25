import { describe, expect, it } from 'vitest';
import { TurnQueue } from './_fossgis';

describe('TurnQueue', () => {
  it('never lets two calls start within a second, and refuses a long queue', () => {
    const queue = new TurnQueue();
    const now = 1_000_000;
    const waits = Array.from({ length: 6 }, () => queue.take(now));
    expect(waits).toEqual([0, 1100, 2200, null, null, null]);
    // A refused caller took no turn, and an idle queue answers at once.
    expect(queue.take(now + 3_300)).toBe(0);
    expect(queue.take(now + 60_000)).toBe(0);
  });
});
