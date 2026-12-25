/**
 * Read-only share links: `/r/<viewId>`, where the view id is a second, random id for a room.
 *
 * The view id looks like a room id (four groups instead of three) and carries no words. The
 * Worker maps it to the room it stands for and always grants view only, so removing anything from
 * the link cannot turn it into an edit link, and the room's own id never reaches the viewer: the
 * ticket is signed for the view id, and the Durable Object is addressed server-side.
 *
 * The mapping lives in two places, both written once and never changed:
 *   - the room's Durable Object keeps its view id (minted on the first "Copy view link");
 *   - an index Durable Object named `view:<viewId>` in the same namespace keeps the room id.
 *     `:` is not allowed in room ids, so an index object can never be mistaken for a room.
 */

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
/** Same alphabet as generateRoomId, 4 groups of 4 (~79 bits); room ids have 3 groups. */
export const VIEW_ID_PATTERN = /^[a-hjkmnp-z2-9]{4}(?:-[a-hjkmnp-z2-9]{4}){3}$/;

export function isViewIdShape(value: unknown): value is string {
  return typeof value === 'string' && VIEW_ID_PATTERN.test(value);
}

export function generateViewId(): string {
  // 248 is the largest multiple of 31 below 256: rejecting bytes above it keeps the draw uniform.
  let raw = '';
  while (raw.length < 16) {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte < 248 && raw.length < 16) raw += ALPHABET[byte % ALPHABET.length];
    }
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
}

interface RoomsNamespaceEnv {
  ROUTE_ROOMS: DurableObjectNamespace;
}

export function viewIndexStub(env: RoomsNamespaceEnv, viewId: string): DurableObjectStub {
  return env.ROUTE_ROOMS.get(env.ROUTE_ROOMS.idFromName(`view:${viewId}`));
}

/** The room a view id stands for, or null when the id is not a view id that was ever minted. */
export async function resolveViewId(env: RoomsNamespaceEnv, viewId: string): Promise<string | null> {
  if (!isViewIdShape(viewId)) return null;
  const res = await viewIndexStub(env, viewId).fetch(new Request('https://room.internal/view-target'));
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  const body = (await res.json().catch(() => null)) as { roomId?: unknown } | null;
  return typeof body?.roomId === 'string' ? body.roomId : null;
}

/** What `/api/rooms/<ref>/...` addresses: a room by its own id, or a room through its view id. */
export interface RoomRef {
  /** The id in the request path: the room id, or the view id. Tickets are bound to this. */
  ref: string;
  /** The room's own id: the Durable Object to talk to. */
  roomId: string;
  viaViewLink: boolean;
}

/**
 * Resolves a path id. An id shaped like a view id that was never minted is an ordinary room id
 * (anyone may open `/r/<anything>`), so only a minted view id changes what the request means.
 */
export async function resolveRoomRef(env: RoomsNamespaceEnv, ref: string): Promise<RoomRef> {
  const target = isViewIdShape(ref) ? await resolveViewId(env, ref) : null;
  return target ? { ref, roomId: target, viaViewLink: true } : { ref, roomId: ref, viaViewLink: false };
}
