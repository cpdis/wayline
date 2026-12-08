/** Room ids as they appear in /r/:roomId (the Liveblocks room was `wayline:<roomId>`). */
export const ROOM_ID_PATTERN = /^[a-zA-Z0-9_-]{4,64}$/;
export const USER_ID_PATTERN = /^[a-zA-Z0-9_-]{4,64}$/;
export const LIVEBLOCKS_ROOM_PREFIX = 'wayline:';

export function isValidRoomId(value: unknown): value is string {
  return typeof value === 'string' && ROOM_ID_PATTERN.test(value);
}

/** The Main route's id wherever a variant id is expected (selection, presence, votes). */
export const MAIN_VARIANT_ID = 'main';
