import { describe, expect, it } from 'vitest';
import { freshBudget, PRESENCE_LIMITS, SYNC_REQUEST_LIMITS, take, takeUpdate, UPDATE_BYTE_LIMITS } from './budget';

describe('socket budgets', () => {
  it('allow a burst, then refill over time', () => {
    const b = freshBudget(0);
    let allowed = 0;
    for (let i = 0; i < 100; i++) if (take(b.presence, PRESENCE_LIMITS, 1, 0)) allowed++;
    expect(allowed).toBe(PRESENCE_LIMITS.capacity);
    expect(take(b.presence, PRESENCE_LIMITS, 1, 0)).toBe(false);
    expect(take(b.presence, PRESENCE_LIMITS, 1, 100)).toBe(true);
  });

  it('allow only a handful of full-state requests', () => {
    const b = freshBudget(0);
    const results = Array.from({ length: 10 }, () => take(b.syncRequest, SYNC_REQUEST_LIMITS, 1, 1000));
    expect(results.filter(Boolean)).toHaveLength(SYNC_REQUEST_LIMITS.capacity);
  });

  it('charge updates by count and bytes together', () => {
    const b = freshBudget(0);
    expect(takeUpdate(b, UPDATE_BYTE_LIMITS.capacity, 0)).toBe(true);
    const countBefore = b.updateCount.tokens;
    expect(takeUpdate(b, 1024, 0)).toBe(false);
    expect(b.updateCount.tokens).toBe(countBefore);
    expect(takeUpdate(b, 1024, 1000)).toBe(true);
  });

  it('never refills from a clock that went backwards', () => {
    const b = freshBudget(10_000);
    b.presence.tokens = 0;
    expect(take(b.presence, PRESENCE_LIMITS, 1, 5_000)).toBe(false);
  });
});
