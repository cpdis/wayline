import type { RoomActionsContextValue } from './RoomContext';

/**
 * Route lock ("Lock route"): a room-wide flag in meta that freezes the route's shape for
 * everyone, so a stray tap on a phone can't move or add a point. Anyone who can edit can unlock
 * it with one tap. It is a guard against accidents, not access control: the server does not
 * enforce it (that is what the owner's "Who can edit" setting is for).
 */

/** Actions that change the route's geometry or routing (Main or any variant). */
export const ROUTE_LOCKED_ACTIONS = [
  'setSport',
  'setPreferLaneways',
  'setPreferRoads',
  'createVariant',
  'deleteVariant',
  'adoptVariantAsMain',
  'addWaypoint',
  'appendWaypoints',
  'insertWaypoints',
  'insertWaypointAt',
  'moveWaypoint',
  'removeWaypoint',
  'keepRouteSection',
  'setWaypointMode',
  'reverseRoute',
  'makeOutAndBack',
  'closeLoop',
  'clearRoute',
  'restoreRouteVersion',
  'undo',
  'redo',
] as const satisfies readonly (keyof RoomActionsContextValue)[];

/** Window event fired when a locked action is refused, so the app can say why nothing happened. */
export const ROUTE_LOCKED_EVENT = 'wayline:route-locked';

/**
 * Every route-changing action becomes a no-op while `isLocked()` is true. Title, comments, votes,
 * presence and the lock toggle itself stay live. Id-returning actions return ''.
 */
export function guardRouteLock(
  actions: RoomActionsContextValue,
  isLocked: () => boolean
): RoomActionsContextValue {
  const guarded: Record<string, unknown> = { ...actions };
  for (const name of ROUTE_LOCKED_ACTIONS) {
    const action = actions[name] as (...args: unknown[]) => unknown;
    const blocked = name === 'createVariant' ? '' : undefined;
    guarded[name] = (...args: unknown[]) => {
      if (!isLocked()) return action(...args);
      if (typeof window !== 'undefined') window.dispatchEvent(new Event(ROUTE_LOCKED_EVENT));
      return blocked;
    };
  }
  return guarded as unknown as RoomActionsContextValue;
}
