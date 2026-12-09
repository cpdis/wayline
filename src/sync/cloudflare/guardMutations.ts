import type { RoomActionsContextValue } from '../RoomContext';

/** Document mutations a view-role client must never perform. Presence and selection stay live. */
export const MUTATING_ACTIONS = [
  'setTitle',
  'setSport',
  'setDefaultMode',
  'setChaosMode',
  'setPreferLaneways',
  'setPreferRoads',
  'createVariant',
  'renameVariant',
  'deleteVariant',
  'adoptVariantAsMain',
  'addWaypoint',
  'appendWaypoints',
  'insertWaypointAt',
  'moveWaypoint',
  'removeWaypoint',
  'setWaypointMode',
  'reverseRoute',
  'makeOutAndBack',
  'closeLoop',
  'clearRoute',
  'cacheSegments',
  'addComment',
  'replyComment',
  'toggleResolveComment',
  'deleteComment',
  'undo',
  'redo',
] as const satisfies readonly (keyof RoomActionsContextValue)[];

/**
 * Defence in depth for view-only: every mutating action becomes a no-op while the role is not
 * `edit`, so the local document cannot drift from the room. The server remains the authority
 * (it drops a viewer's writes whatever the client does). Id-returning actions return ''.
 */
export function guardMutations(
  actions: RoomActionsContextValue,
  canEdit: () => boolean
): RoomActionsContextValue {
  const guarded: Record<string, unknown> = { ...actions };
  for (const name of MUTATING_ACTIONS) {
    const action = actions[name] as (...args: unknown[]) => unknown;
    const blocked = name === 'createVariant' || name === 'addComment' ? '' : undefined;
    guarded[name] = (...args: unknown[]) => (canEdit() ? action(...args) : blocked);
  }
  return guarded as unknown as RoomActionsContextValue;
}
