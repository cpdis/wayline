import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RoomActionsContextValue } from './RoomContext';
import { guardRouteLock, ROUTE_LOCKED_ACTIONS, ROUTE_LOCKED_EVENT } from './routeLock';

const OPEN = ['setTitle', 'addComment', 'replyComment', 'setRouteLocked', 'updatePresence', 'castVote'] as const;

function fakeActions() {
  const calls: string[] = [];
  const names = [...ROUTE_LOCKED_ACTIONS, ...OPEN];
  const actions = Object.fromEntries(
    names.map((name) => [
      name,
      vi.fn((...args: unknown[]) => {
        calls.push(`${name}(${args.join(',')})`);
        return name === 'createVariant' || name === 'addComment' ? `id_${name}` : undefined;
      }),
    ])
  ) as unknown as RoomActionsContextValue;
  return { actions, calls };
}

describe('guardRouteLock', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('passes everything through while unlocked', () => {
    const { actions, calls } = fakeActions();
    const guarded = guardRouteLock(actions, () => false);
    guarded.addWaypoint(1, 2, 'trail');
    expect(guarded.createVariant()).toBe('id_createVariant');
    expect(calls).toEqual(['addWaypoint(1,2,trail)', 'createVariant()']);
  });

  it('blocks every route edit while locked and says so once per attempt', () => {
    const { actions, calls } = fakeActions();
    const dispatch = vi.fn();
    vi.stubGlobal('window', { dispatchEvent: dispatch });
    const guarded = guardRouteLock(actions, () => true) as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const name of ROUTE_LOCKED_ACTIONS) {
      const result = guarded[name]!();
      expect(result).toBe(name === 'createVariant' ? '' : undefined);
    }
    expect(calls).toEqual([]);
    expect(dispatch).toHaveBeenCalledTimes(ROUTE_LOCKED_ACTIONS.length);
    expect((dispatch.mock.calls[0]![0] as Event).type).toBe(ROUTE_LOCKED_EVENT);
  });

  it('keeps title, comments, presence, votes and the lock toggle itself open', () => {
    const { actions, calls } = fakeActions();
    const guarded = guardRouteLock(actions, () => true);
    guarded.setTitle('Loop');
    expect(guarded.addComment(1, 2, 'hi')).toBe('id_addComment');
    guarded.setRouteLocked(false);
    expect(calls).toEqual(['setTitle(Loop)', 'addComment(1,2,hi)', 'setRouteLocked(false)']);
  });

  it('reads the lock at call time, so a remote unlock applies straight away', () => {
    const { actions, calls } = fakeActions();
    let locked = true;
    const guarded = guardRouteLock(actions, () => locked);
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    guarded.removeWaypoint('a');
    locked = false;
    guarded.removeWaypoint('a');
    expect(calls).toEqual(['removeWaypoint(a)']);
  });
});
