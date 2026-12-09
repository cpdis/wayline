import { LIVEBLOCKS_ROOM_PREFIX } from '../../shared/roomId';

export type LiveblocksFetchResult =
  | { status: 'found'; storage: unknown }
  /** The room never existed in Liveblocks: safe to start a new room. */
  | { status: 'missing' }
  /** Anything else (timeout, 5xx, 401, bad JSON): the room may exist, so do not initialise. */
  | { status: 'error'; detail: string };

export const LIVEBLOCKS_BRIDGE_TIMEOUT_MS = 10_000;
export const LIVEBLOCKS_API_BASE = 'https://api.liveblocks.io';

/** Fetches a legacy room's Storage as plain JSON. Never throws. */
export async function fetchLiveblocksStorage(
  roomId: string,
  secretKey: string,
  apiBase: string = LIVEBLOCKS_API_BASE,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = LIVEBLOCKS_BRIDGE_TIMEOUT_MS
): Promise<LiveblocksFetchResult> {
  const url = `${apiBase}/v2/rooms/${encodeURIComponent(
    LIVEBLOCKS_ROOM_PREFIX + roomId
  )}/storage?format=json`;
  try {
    const res = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) return { status: 'missing' };
    if (!res.ok) return { status: 'error', detail: `Liveblocks responded ${res.status}` };
    const storage: unknown = await res.json();
    if (typeof storage !== 'object' || storage === null || Array.isArray(storage)) {
      return { status: 'error', detail: 'Unexpected Liveblocks storage shape' };
    }
    return { status: 'found', storage };
  } catch (err) {
    return { status: 'error', detail: err instanceof Error ? err.name : 'fetch failed' };
  }
}
