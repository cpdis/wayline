/**
 * Profile photos: the contract shared by the Worker (worker/avatar) and the SPA (src/lib/avatar.ts).
 *
 * A photo is stored as one small square JPEG per account. Everyone else refers to it by an
 * "avatar ref": `<owner>/<version>`, where owner is a one-way hash of the account id (so a room
 * peer never learns the account id) and version is a hash of the image bytes. A ref therefore names
 * exactly one image. Its URL is still revalidated on every use (see worker/avatar/routes.ts), so a
 * removed photo disappears from browsers that already showed it.
 */

export const AVATAR_PATH = '/api/avatar';
/** Upload cap. The SPA sends a 256 px JPEG, typically 10 to 30 KB. */
export const AVATAR_MAX_BYTES = 256 * 1024;
/** Edge length of the square the SPA crops and scales to. */
export const AVATAR_SIZE_PX = 256;
/**
 * Largest width or height the server stores. A few KB of JPEG can declare an enormous canvas, and
 * every peer's browser would decode it; the byte cap alone does not stop that.
 */
export const AVATAR_MAX_DIMENSION = 512;
export const AVATAR_CONTENT_TYPE = 'image/jpeg';

export const AVATAR_OWNER_RE = /^[0-9a-f]{32}$/;
export const AVATAR_VERSION_RE = /^[0-9a-f]{16}$/;
const AVATAR_REF_RE = /^[0-9a-f]{32}\/[0-9a-f]{16}$/;

export function isAvatarRef(value: unknown): value is string {
  return typeof value === 'string' && AVATAR_REF_RE.test(value);
}

/** A ref from a peer or from storage, or null when it is missing or malformed. */
export function toAvatarRef(value: unknown): string | null {
  return isAvatarRef(value) ? value : null;
}

/** Same-origin URL of a stored photo. Call only with a value that passed isAvatarRef. */
export function avatarUrl(ref: string): string {
  return `${AVATAR_PATH}/${ref}`;
}

/** JPEG start-of-frame markers (C0 to CF) minus DHT (C4), JPG (C8) and DAC (CC). */
function isStartOfFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

/**
 * Reads the pixel size a JPEG declares, or null when the bytes are not a JPEG with a frame header.
 * Walks the marker segments up to the first frame header; it does not decode the image.
 */
export function readJpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let pos = 2;
  while (pos + 3 < bytes.length) {
    if (bytes[pos] !== 0xff) return null;
    const marker = bytes[pos + 1]!;
    if (marker === 0xff) {
      // Fill byte before a marker.
      pos += 1;
      continue;
    }
    // Standalone markers carry no length: TEM and the restart markers.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2;
      continue;
    }
    // Image data or end of image before any frame header.
    if (marker === 0xda || marker === 0xd9) return null;
    const length = (bytes[pos + 2]! << 8) | bytes[pos + 3]!;
    if (length < 2) return null;
    if (isStartOfFrame(marker)) {
      if (length < 7 || pos + 8 >= bytes.length) return null;
      const height = (bytes[pos + 5]! << 8) | bytes[pos + 6]!;
      const width = (bytes[pos + 7]! << 8) | bytes[pos + 8]!;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    pos += 2 + length;
  }
  return null;
}
