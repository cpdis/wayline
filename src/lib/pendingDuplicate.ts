/**
 * "Duplicate" on a route that isn't open: the app opens that route, and once its document is
 * showing, duplicates it. The request lives here rather than in App state because opening a room
 * remounts App on the Cloudflare build.
 */
let pending: { roomId: string; at: number } | null = null;
const TTL_MS = 60_000;

export function queueDuplicateOnOpen(roomId: string): void {
  pending = { roomId, at: Date.now() };
}

export function hasPendingDuplicate(roomId: string): boolean {
  if (pending && Date.now() - pending.at > TTL_MS) pending = null;
  return pending?.roomId === roomId;
}

/** True once for the queued room, then clears the request. */
export function takePendingDuplicate(roomId: string): boolean {
  if (!hasPendingDuplicate(roomId)) return false;
  pending = null;
  return true;
}
