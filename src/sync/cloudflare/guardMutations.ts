import type { RoomActionsContextValue } from '../RoomContext';

/** Document mutations a view-role client must never perform. Presence and selection stay live. */
export const MUTATING_ACTIONS = [
  'setTitle',
  'setSport',
  'setDefaultMode',
  'setChaosMode',
  'setPreferLaneways',
  'setPreferRoads',
  'setRouteLocked',
  'createVariant',
  'renameVariant',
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
  'cacheSegments',
  'addComment',
  'replyComment',
  'toggleResolveComment',
  'deleteComment',
  'undo',
  'redo',
] as const satisfies readonly (keyof RoomActionsContextValue)[];

/**
 * Actions a view-role client MAY perform, each a deliberate decision:
 *  - presence and selection are not document writes;
 *  - the owner actions and the two voting-mode actions are authorised by the server from the
 *    caller's sign-in, not from the socket's role (an owner may be viewing by choice);
 *  - `castVote` is viewer-allowed on purpose: votes are not in the document. The server records
 *    them under the identity on the socket and accepts them from view sockets (plan A3.3), so
 *    guests of a locked room can vote. Blocking it here would break exactly that.
 */
export const VIEWER_ALLOWED_ACTIONS = [
  'updatePresence',
  'setActiveVariantId',
  'lockRoom',
  'unlockRoom',
  'getViewLink',
  'getEditInviteLink',
  'releaseRoomOwnership',
  'castVote',
  'setVotingEnabled',
  'clearVotes',
] as const satisfies readonly (keyof RoomActionsContextValue)[];

type Classified = (typeof MUTATING_ACTIONS)[number] | (typeof VIEWER_ALLOWED_ACTIONS)[number];
/** Compile-time guard: a new context action must be put in exactly one of the two lists. */
type Unclassified = Exclude<keyof RoomActionsContextValue, Classified>;
type Overlap = (typeof MUTATING_ACTIONS)[number] & (typeof VIEWER_ALLOWED_ACTIONS)[number];
export type EveryActionIsClassified = [Unclassified, Overlap] extends [never, never] ? true : never;
export const EVERY_ACTION_IS_CLASSIFIED: EveryActionIsClassified = true;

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
