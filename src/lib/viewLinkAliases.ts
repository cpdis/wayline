import type { SavedRouteSummary } from './savedRoutes';

/**
 * A read-only link (`/r/<viewId>`) opens the same document as the room's own id, but the client
 * never learns the room id behind it. When a list holds both, the view entry is redundant. The
 * room's view id can be asked of the server by anyone holding the room id, so a list that holds
 * a view entry looks up the view ids of its rooms with the same title and drops the duplicate.
 */

/** Same shape the Worker uses (worker/room/viewLinks.ts): 4 groups of 4; room ids have 3. */
const VIEW_ID_PATTERN = /^[a-hjkmnp-z2-9]{4}(?:-[a-hjkmnp-z2-9]{4}){3}$/;

export function isViewLinkId(roomId: string): boolean {
  return VIEW_ID_PATTERN.test(roomId);
}

/** roomId → its view id. A room's view id never changes once minted, so this never goes stale. */
export type KnownViewIds = Record<string, string>;

const titleKey = (title: string) => title.trim().toLowerCase();

/**
 * Rooms whose view id is worth asking for: same title as a view entry in the list (or as the open
 * view-link room), and not asked before. Titles keep this to a request or two, not one per route.
 */
export function viewAliasCandidates(
  routes: readonly SavedRouteSummary[],
  known: KnownViewIds,
  openViewTitle: string | null
): string[] {
  const titles = new Set(routes.filter((r) => isViewLinkId(r.roomId)).map((r) => titleKey(r.title)));
  if (openViewTitle !== null) titles.add(titleKey(openViewTitle));
  if (titles.size === 0) return [];
  return routes
    .filter((r) => !isViewLinkId(r.roomId) && known[r.roomId] === undefined && titles.has(titleKey(r.title)))
    .map((r) => r.roomId);
}

/** viewId → the listed room it opens, for every listed room whose view id is known. */
export function viewAliases(routes: readonly SavedRouteSummary[], known: KnownViewIds): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of routes) {
    const viewId = known[r.roomId];
    if (viewId && !isViewLinkId(r.roomId)) out.set(viewId, r.roomId);
  }
  return out;
}

/** The view id at the end of a `/r/<viewId>` link. */
export function viewIdFromLink(link: string | null): string | null {
  if (!link) return null;
  const last = decodeURIComponent(link.split('/').pop() ?? '');
  return isViewLinkId(last) ? last : null;
}
