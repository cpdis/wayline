import {
  AVATAR_CONTENT_TYPE,
  AVATAR_MAX_BYTES,
  AVATAR_MAX_DIMENSION,
  AVATAR_OWNER_RE,
  AVATAR_PATH,
  AVATAR_VERSION_RE,
  readJpegSize,
} from '../../shared/avatar';
import type { Env } from '../env';
import { getAuthedUser, type AuthedUser } from '../lib/auth';
import { guardApiRequest } from '../lib/guard';

/**
 * Profile photo endpoints (Worker only; the photos live in the AVATARS R2 bucket):
 *
 *   GET    /api/avatar                     the caller's own photo: { avatar: ref | null }
 *   PUT    /api/avatar                     body is the JPEG; replaces the caller's photo
 *   DELETE /api/avatar                     removes it
 *   GET    /api/avatar/:owner/:version     the image itself, public, revalidated on every use
 *
 * Writing needs a Supabase sign-in, so storage cannot be filled anonymously. One object per
 * account, keyed by a hash of the account id: a new upload overwrites the old one and nothing is
 * left to clean up. The version in a ref is a hash of the bytes; a ref whose version is no longer
 * the stored one answers 404, so a stale ref can never show a different picture.
 *
 * The SPA treats anything but these documented answers as "no photos on this host" (Vercel has no
 * such route and answers 404) and hides its photo controls.
 */

export interface AvatarDeps {
  /** The caller's verified Supabase user, or null. */
  getUser(request: Request, env: Env): Promise<AuthedUser | null>;
}

const productionDeps: AvatarDeps = { getUser: getAuthedUser };

const READ_PATH_RE = /^\/api\/avatar\/([^/]+)\/([^/]+)$/;
/**
 * Browsers keep the image but must ask again before each reuse (a 304 when it is unchanged), so a
 * removed photo stops showing on the next page load instead of living on in caches for a year.
 * A versioned URL would allow `immutable`, but that only covers replacement, not removal.
 * `private` keeps shared caches out; the Worker's responses are not cached at Cloudflare's edge.
 */
const PHOTO_CACHE_CONTROL = 'private, no-cache';

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

const notFound = (): Response => json({ error: 'Not found' }, 404);
const methodNotAllowed = (allow: string): Response =>
  json({ error: 'Method not allowed' }, 405, { Allow: allow });
const signInRequired = (): Response => json({ error: 'Sign in required', code: 'sign_in_required' }, 401);

async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Object key and public owner part of a ref. One-way, so refs do not reveal account ids. */
export async function avatarOwnerId(userId: string): Promise<string> {
  return (await sha256Hex(`wayline-avatar:${userId.toLowerCase()}`)).slice(0, 32);
}

function storedVersion(object: R2Object | null): string | null {
  const version = object?.customMetadata?.v;
  return typeof version === 'string' && AVATAR_VERSION_RE.test(version) ? version : null;
}

/** Reads the body up to `maxBytes`; null when it is larger (declared or actual). */
async function readCapped(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function handleOwn(request: Request, env: Env, bucket: R2Bucket, deps: AvatarDeps): Promise<Response> {
  const { method } = request;
  if (method !== 'GET' && method !== 'PUT' && method !== 'DELETE') {
    return methodNotAllowed('GET, PUT, DELETE');
  }
  const blocked = await guardApiRequest(request, 'avatar', method === 'GET' ? 60 : 20);
  if (blocked) return blocked;
  const user = await deps.getUser(request, env);
  if (!user) return signInRequired();
  const owner = await avatarOwnerId(user.userId);

  if (method === 'GET') {
    const version = storedVersion(await bucket.head(owner));
    return json({ avatar: version ? `${owner}/${version}` : null });
  }

  if (method === 'DELETE') {
    await bucket.delete(owner);
    return json({ avatar: null });
  }

  const bytes = await readCapped(request, AVATAR_MAX_BYTES);
  if (!bytes) {
    return json({ error: 'That photo is too large', code: 'too_large', maxBytes: AVATAR_MAX_BYTES }, 413);
  }
  // Only what the bytes say counts; the Content-Type header is the client's claim.
  const size = readJpegSize(bytes);
  if (!size) return json({ error: 'Photos must be JPEG images', code: 'unsupported_image' }, 415);
  if (size.width > AVATAR_MAX_DIMENSION || size.height > AVATAR_MAX_DIMENSION) {
    return json(
      { error: 'That photo has too many pixels', code: 'too_many_pixels', maxDimension: AVATAR_MAX_DIMENSION },
      413
    );
  }
  const version = (await sha256Hex(bytes)).slice(0, 16);
  await bucket.put(owner, bytes, {
    httpMetadata: { contentType: AVATAR_CONTENT_TYPE },
    customMetadata: { v: version },
  });
  return json({ avatar: `${owner}/${version}` });
}

async function handleRead(request: Request, bucket: R2Bucket, owner: string, version: string): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed('GET');
  if (!AVATAR_OWNER_RE.test(owner) || !AVATAR_VERSION_RE.test(version)) return notFound();
  const blocked = await guardApiRequest(request, 'avatar-read', 120);
  if (blocked) return blocked;

  // With a matching If-None-Match, R2 answers with the object's metadata and no body.
  const object = await bucket.get(owner, { onlyIf: request.headers });
  if (!object || storedVersion(object) !== version) return notFound();
  if (object.httpMetadata?.contentType !== AVATAR_CONTENT_TYPE) return notFound();

  const headers = new Headers({
    'Content-Type': AVATAR_CONTENT_TYPE,
    'Cache-Control': PHOTO_CACHE_CONTROL,
    ETag: object.httpEtag,
    // An image and nothing else, wherever it is opened.
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  if (!('body' in object)) return new Response(null, { status: 304, headers });
  return new Response(object.body, { headers });
}

/** Handles /api/avatar and /api/avatar/:owner/:version; null for any other path. */
export async function handleAvatarRequest(
  request: Request,
  env: Env,
  deps: AvatarDeps = productionDeps
): Promise<Response | null> {
  const pathname = new URL(request.url).pathname.replace(/\/+$/, '');
  if (pathname !== AVATAR_PATH && !pathname.startsWith(`${AVATAR_PATH}/`)) return null;

  const bucket = env.AVATARS;
  if (!bucket) {
    return json({ error: 'Profile photos are not configured', code: 'avatars_unconfigured' }, 503);
  }
  if (pathname === AVATAR_PATH) return handleOwn(request, env, bucket, deps);
  const match = READ_PATH_RE.exec(pathname);
  if (!match) return notFound();
  return handleRead(request, bucket, match[1]!, match[2]!);
}
