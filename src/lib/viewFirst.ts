/**
 * View-first on touch: on a phone or tablet, a room that already has a route opens in a
 * look-only state, so a stray tap on first load can't add a point that syncs to everyone.
 * The person taps Edit to change the route. Rooms this browser created (or the signed-in owner's)
 * and empty rooms open ready to draw, as before. Desktop (fine pointer) is unchanged.
 */

/** Window event fired when a tap would have added a point while view-first is on. */
export const VIEW_FIRST_BLOCKED_EVENT = 'wayline:view-first-blocked';

export interface ViewFirstInputs {
  coarsePointer: boolean;
  canEdit: boolean;
  routeLocked: boolean;
  /** The room has any points: on Main or on a variant. */
  hasRoute: boolean;
  /** This browser created the room (it holds the room's creator secret). */
  createdHere: boolean;
  isOwner: boolean;
  /** The person already tapped Edit in this room since the page loaded. */
  editedThisLoad: boolean;
}

export function shouldOpenViewFirst(i: ViewFirstInputs): boolean {
  return (
    i.coarsePointer &&
    i.canEdit &&
    !i.routeLocked &&
    i.hasRoute &&
    !i.createdHere &&
    !i.isOwner &&
    !i.editedThisLoad
  );
}

// Edit stays on until the page reloads, also across switching rooms and back.
const editedRooms = new Set<string>();

export function hasEditedThisLoad(roomId: string): boolean {
  return editedRooms.has(roomId);
}

export function setEditedThisLoad(roomId: string, edited: boolean): void {
  if (edited) editedRooms.add(roomId);
  else editedRooms.delete(roomId);
}
