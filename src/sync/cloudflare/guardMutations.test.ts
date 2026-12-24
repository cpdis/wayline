import { describe, expect, it, vi } from 'vitest';
import {
  INERT_ROOM_ACCESS_ACTIONS,
  INERT_ROOM_VOTING_ACTIONS,
  type RoomActionsContextValue,
} from '../RoomContext';
import { guardMutations, MUTATING_ACTIONS, VIEWER_ALLOWED_ACTIONS } from './guardMutations';

/** Presence, selection, the owner actions and voting: not document writes, so never blocked. */
const ALWAYS_ALLOWED: readonly string[] = VIEWER_ALLOWED_ACTIONS;

function fakeActions() {
  const calls: string[] = [];
  const names = [...MUTATING_ACTIONS, ...ALWAYS_ALLOWED];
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

describe('guardMutations', () => {
  it('an editor\'s actions pass straight through with their arguments and results', () => {
    const { actions, calls } = fakeActions();
    const guarded = guardMutations(actions, () => true);
    guarded.addWaypoint(1, 2, 'trail');
    guarded.setTitle('Loop');
    expect(guarded.createVariant()).toBe('id_createVariant');
    expect(guarded.addComment(1, 2, 'hi')).toBe('id_addComment');
    expect(calls).toEqual(['addWaypoint(1,2,trail)', 'setTitle(Loop)', 'createVariant()', 'addComment(1,2,hi)']);
  });

  it('for a viewer every mutating action is a no-op', () => {
    const { actions, calls } = fakeActions();
    const guarded = guardMutations(actions, () => false) as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const name of MUTATING_ACTIONS) {
      const result = guarded[name]!('a', 'b');
      expect(result, name).toBe(name === 'createVariant' || name === 'addComment' ? '' : undefined);
    }
    expect(calls).toEqual([]);
  });

  it('a viewer can still move the cursor, switch variant and reach the owner actions', () => {
    const { actions, calls } = fakeActions();
    const guarded = guardMutations(actions, () => false) as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const name of ALWAYS_ALLOWED) guarded[name]!();
    expect(calls).toHaveLength(ALWAYS_ALLOWED.length);
  });

  it('the viewer-allowed list is exactly presence, selection, the owner actions and voting', () => {
    expect([...VIEWER_ALLOWED_ACTIONS].sort()).toEqual(
      ['updatePresence', 'setActiveVariantId', ...Object.keys(INERT_ROOM_ACCESS_ACTIONS), ...Object.keys(INERT_ROOM_VOTING_ACTIONS)].sort()
    );
    expect(MUTATING_ACTIONS.filter((name) => ALWAYS_ALLOWED.includes(name))).toEqual([]);
  });

  it('a viewer\'s vote goes through with its arguments and its result (votes are not document writes)', async () => {
    const { actions, calls } = fakeActions();
    const outcome = { ok: true as const };
    actions.castVote = vi.fn(async (variantId: string, on: boolean) => {
      calls.push(`castVote(${variantId},${on})`);
      return outcome;
    });
    const guarded = guardMutations(actions, () => false);
    expect(await guarded.castVote('var_a', true)).toBe(outcome);
    expect(await guarded.castVote('main', false)).toBe(outcome);
    // …while the same viewer's document writes stay blocked.
    guarded.adoptVariantAsMain('var_a');
    guarded.deleteVariant('var_a');
    expect(calls).toEqual(['castVote(var_a,true)', 'castVote(main,false)']);
  });

  it('reads the role at call time, so a live downgrade takes effect without re-rendering', () => {
    const { actions, calls } = fakeActions();
    let role: 'edit' | 'view' = 'edit';
    const guarded = guardMutations(actions, () => role === 'edit');
    guarded.clearRoute();
    role = 'view';
    guarded.clearRoute();
    guarded.undo();
    role = 'edit';
    guarded.redo();
    expect(calls).toEqual(['clearRoute()', 'redo()']);
  });

  it('covers every action in the context except the ones deliberately left open', () => {
    // Fails when a new action is added to the context without deciding whether viewers may call it.
    const contextActions: Record<keyof RoomActionsContextValue, true> = {
      updatePresence: true, setTitle: true, setSport: true, setDefaultMode: true, setChaosMode: true,
      setPreferLaneways: true, setPreferRoads: true, setRouteLocked: true, setActiveVariantId: true, createVariant: true,
      renameVariant: true, deleteVariant: true, adoptVariantAsMain: true, addWaypoint: true,
      appendWaypoints: true, insertWaypoints: true, insertWaypointAt: true, moveWaypoint: true, removeWaypoint: true, keepRouteSection: true, setWaypointMode: true,
      reverseRoute: true, makeOutAndBack: true, closeLoop: true, clearRoute: true, restoreRouteVersion: true, cacheSegments: true,
      addComment: true, replyComment: true, toggleResolveComment: true, deleteComment: true, undo: true,
      redo: true, lockRoom: true, unlockRoom: true, getViewLink: true, getEditInviteLink: true,
      releaseRoomOwnership: true, castVote: true, setVotingEnabled: true, clearVotes: true,
    };
    const all = Object.keys(contextActions).sort();
    expect([...MUTATING_ACTIONS, ...ALWAYS_ALLOWED].sort()).toEqual(all);
  });
});
