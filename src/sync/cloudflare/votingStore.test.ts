import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ERROR_VOTE_LIMIT, ERROR_VOTE_RATE_LIMITED } from '../../../shared/protocol';
import { createVotingStore } from './votingStore';

function harness() {
  const store = createVotingStore({ timeoutMs: 1000 });
  const sent: string[] = [];
  let online = true;
  let notifications = 0;
  store.subscribe(() => {
    notifications += 1;
  });
  const send = (variantId: string, on: boolean) => {
    if (!online) return false;
    sent.push(`${variantId}:${on ? 'on' : 'off'}`);
    return true;
  };
  return {
    store,
    sent,
    cast: (variantId: string, on: boolean) => store.cast(variantId, on, send),
    goOffline: () => {
      online = false;
    },
    notifications: () => notifications,
  };
}

describe('voting store', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('is unsupported until the server has spoken, and refuses to vote before then', async () => {
    const { store, cast, sent } = harness();
    expect(store.getSnapshot()).toEqual({ supported: false, enabled: false, tallies: {}, mine: [] });
    expect(await cast('main', true)).toMatchObject({ ok: false, code: 'unsupported' });
    store.applyServer({ enabled: false, tallies: {}, mine: [] });
    expect(store.getSnapshot()).toEqual({ supported: true, enabled: false, tallies: {}, mine: [] });
    expect(await cast('main', true)).toMatchObject({ ok: false, code: 'unsupported' });
    expect(sent).toEqual([]);
  });

  it('keeps the same snapshot reference until something changes', () => {
    const { store, notifications } = harness();
    const before = store.getSnapshot();
    expect(store.getSnapshot()).toBe(before);
    store.applyServer({ enabled: true, tallies: { main: 1 }, mine: [] });
    const after = store.getSnapshot();
    expect(after).not.toBe(before);
    expect(store.getSnapshot()).toBe(after);
    expect(notifications()).toBe(1);
  });

  it('shows a vote at once, then settles on the server\'s frame', async () => {
    const { store, cast, sent } = harness();
    store.applyServer({ enabled: true, tallies: { main: 2 }, mine: [] });
    const outcome = cast('var_a', true);
    expect(sent).toEqual(['var_a:on']);
    expect(store.getSnapshot()).toMatchObject({ tallies: { main: 2, var_a: 1 }, mine: ['var_a'] });

    // Somebody else's vote arrives first: ours stays optimistic on top of it.
    store.applyServer({ enabled: true, tallies: { main: 3 }, mine: [] });
    expect(store.getSnapshot()).toMatchObject({ tallies: { main: 3, var_a: 1 }, mine: ['var_a'] });

    store.applyServer({ enabled: true, tallies: { main: 3, var_a: 1 }, mine: ['var_a'] });
    expect(await outcome).toEqual({ ok: true });
    // No double counting once confirmed.
    expect(store.getSnapshot()).toMatchObject({ tallies: { main: 3, var_a: 1 }, mine: ['var_a'] });
  });

  it('withdrawing is optimistic too, and a tally of zero disappears', async () => {
    const { store, cast } = harness();
    store.applyServer({ enabled: true, tallies: { main: 1, var_a: 4 }, mine: ['main', 'var_a'] });
    const outcome = cast('main', false);
    expect(store.getSnapshot()).toMatchObject({ tallies: { var_a: 4 }, mine: ['var_a'] });
    store.applyServer({ enabled: true, tallies: { var_a: 4 }, mine: ['var_a'] });
    expect(await outcome).toEqual({ ok: true });
  });

  it('a refused vote is undone: rate limit', async () => {
    const { store, cast } = harness();
    store.applyServer({ enabled: true, tallies: {}, mine: [] });
    const outcome = cast('main', true);
    expect(store.getSnapshot().mine).toEqual(['main']);
    store.applyVoteError(ERROR_VOTE_RATE_LIMITED, 'You are voting too fast.');
    expect(await outcome).toEqual({ ok: false, code: 'rate_limited', message: 'You are voting too fast.' });
    expect(store.getSnapshot()).toMatchObject({ tallies: {}, mine: [] });
    // The server's follow-up frame changes nothing further.
    store.applyServer({ enabled: true, tallies: {}, mine: [] });
    expect(store.getSnapshot()).toMatchObject({ tallies: {}, mine: [] });
  });

  it('errors answer votes in the order they were sent', async () => {
    const { store, cast } = harness();
    store.applyServer({ enabled: true, tallies: {}, mine: [] });
    const first = cast('var_a', true);
    const second = cast('var_b', true);
    // The room recorded var_a, then refused var_b.
    store.applyServer({ enabled: true, tallies: { var_a: 1 }, mine: ['var_a'] });
    store.applyVoteError(ERROR_VOTE_LIMIT, 'This room has reached its vote limit.');
    expect(await first).toEqual({ ok: true });
    expect(await second).toMatchObject({ ok: false, code: 'unavailable' });
    expect(store.getSnapshot()).toMatchObject({ tallies: { var_a: 1 }, mine: ['var_a'] });
  });

  it('an error for a vote that was already superseded does not undo the newer choice', async () => {
    const { store, cast, sent } = harness();
    store.applyServer({ enabled: true, tallies: {}, mine: [] });
    const first = cast('main', true);
    const second = cast('main', false);
    expect(sent).toEqual(['main:on', 'main:off']);
    expect(await first).toEqual({ ok: true });
    store.applyVoteError(ERROR_VOTE_RATE_LIMITED, 'slow down');
    // Still waiting on the second frame's answer.
    store.applyServer({ enabled: true, tallies: {}, mine: [] });
    expect(await second).toEqual({ ok: true });
    expect(store.getSnapshot().mine).toEqual([]);
  });

  it('voting being turned off cancels unanswered votes and hides everything', async () => {
    const { store, cast } = harness();
    store.applyServer({ enabled: true, tallies: { main: 1 }, mine: [] });
    const outcome = cast('main', true);
    store.applyServer({ enabled: false, tallies: {}, mine: [] });
    expect(await outcome).toMatchObject({ ok: false, code: 'unsupported' });
    expect(store.getSnapshot()).toEqual({ supported: true, enabled: false, tallies: {}, mine: [] });
  });

  it('a dropped connection or an offline socket fails the vote and removes the overlay', async () => {
    const { store, cast, goOffline, sent } = harness();
    store.applyServer({ enabled: true, tallies: { main: 1 }, mine: [] });
    const lost = cast('main', true);
    store.connectionLost();
    expect(await lost).toMatchObject({ ok: false, code: 'network' });
    expect(store.getSnapshot()).toMatchObject({ tallies: { main: 1 }, mine: [] });

    goOffline();
    expect(await cast('main', true)).toMatchObject({ ok: false, code: 'network' });
    expect(sent).toEqual(['main:on']);
    expect(store.getSnapshot().mine).toEqual([]);
  });

  it('an unanswered vote times out instead of staying optimistic forever', async () => {
    const { store, cast } = harness();
    store.applyServer({ enabled: true, tallies: {}, mine: [] });
    const outcome = cast('main', true);
    vi.advanceTimersByTime(999);
    expect(store.getSnapshot().mine).toEqual(['main']);
    vi.advanceTimersByTime(1);
    expect(await outcome).toMatchObject({ ok: false, code: 'network' });
    expect(store.getSnapshot().mine).toEqual([]);
    // The next vote is unaffected by the one that timed out.
    const next = cast('var_a', true);
    store.applyServer({ enabled: true, tallies: { var_a: 1 }, mine: ['var_a'] });
    expect(await next).toEqual({ ok: true });
  });

  it('the server is the authority: a frame that contradicts a settled vote wins', () => {
    const { store } = harness();
    store.applyServer({ enabled: true, tallies: { main: 2 }, mine: ['main'] });
    // Votes cleared by the organizer, or Main reset by an adopt.
    store.applyServer({ enabled: true, tallies: {}, mine: [] });
    expect(store.getSnapshot()).toEqual({ supported: true, enabled: true, tallies: {}, mine: [] });
  });
});
