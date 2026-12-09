import { useSyncExternalStore } from 'react';
import {
  AVATAR_CONTENT_TYPE,
  AVATAR_MAX_BYTES,
  AVATAR_PATH,
  AVATAR_SIZE_PX,
  toAvatarRef,
} from '../../shared/avatar';
import type { UserProfile } from '../types/route';
import { getAccessToken } from './entitlements';
import { supabase } from './supabase';

/**
 * Client side of profile photos (server: worker/avatar/routes.ts).
 *
 * A photo belongs to the signed-in account. One module-level store holds what the server says the
 * account's photo is; App copies it into the local profile, and from there it reaches presence and
 * every avatar on screen. The store is re-read when the signed-in user changes, so a second device
 * picks the photo up on sign-in and drops it on sign-out.
 */
export type AvatarService =
  /** Not asked yet. Show no photo controls. */
  | { state: 'unknown' }
  /** This host stores no photos (Vercel, no accounts, or the bucket is not set up). */
  | { state: 'unavailable' }
  /** Photos work here, and need a sign-in. */
  | { state: 'signed-out' }
  | { state: 'ready'; avatar: string | null };

export type AvatarResult = { ok: true; avatar: string | null } | { ok: false; message: string };

/** Only Worker builds have the endpoint; on the Vercel build a signed-out visitor is never asked. */
const WORKER_BUILD = import.meta.env.VITE_SYNC_TRANSPORT === 'cloudflare';

/**
 * Turns a GET /api/avatar answer into store state. Anything but the Worker's documented JSON (a
 * 404 on Vercel, a 503 without the bucket, an HTML fallback page) means no photos on this host.
 */
export function avatarServiceFromResponse(status: number, body: unknown): AvatarService {
  if (typeof body !== 'object' || body === null) return { state: 'unavailable' };
  const json = body as Record<string, unknown>;
  if (status === 401 && json.code === 'sign_in_required') return { state: 'signed-out' };
  if (status !== 200 || !('avatar' in json)) return { state: 'unavailable' };
  return { state: 'ready', avatar: toAvatarRef(json.avatar) };
}

/** What to tell the person when a save or removal is refused. */
export function avatarErrorMessage(status: number): string {
  if (status === 401) return 'Sign in again to change your photo.';
  if (status === 413) return 'That photo is too large. Try another one.';
  if (status === 415) return 'That file could not be used as a photo.';
  if (status === 429) return 'Too many tries. Wait a minute and try again.';
  return 'The photo could not be saved. Try again.';
}

/**
 * The local profile with the account's photo applied. Returns the same object when nothing
 * changes. The stored copy is kept while the answer is unknown or this host stores no photos.
 */
export function withAccountAvatar(profile: UserProfile, service: AvatarService): UserProfile {
  if (service.state !== 'ready' && service.state !== 'signed-out') return profile;
  const next = service.state === 'ready' ? service.avatar : null;
  if ((profile.avatar ?? null) === next) return profile;
  const { avatar: _previous, ...rest } = profile;
  return next ? { ...rest, avatar: next } : rest;
}

// --- Store ---------------------------------------------------------------------------------------------

/** Without Supabase there is no account, so nothing to ask. */
let service: AvatarService = supabase ? { state: 'unknown' } : { state: 'unavailable' };
const listeners = new Set<() => void>();
let started = false;
let generation = 0;

function sameService(a: AvatarService, b: AvatarService): boolean {
  if (a.state !== b.state) return false;
  return a.state !== 'ready' || b.state !== 'ready' || a.avatar === b.avatar;
}

function setService(next: AvatarService): void {
  if (sameService(service, next)) return;
  service = next;
  for (const listener of listeners) listener();
}

async function authHeaders(): Promise<Record<string, string> | null> {
  const token = await getAccessToken();
  return token ? { Authorization: `Bearer ${token}` } : null;
}

async function readJson(res: Response): Promise<unknown> {
  if (!(res.headers.get('content-type') ?? '').includes('application/json')) return null;
  return res.json().catch(() => null);
}

async function loadService(): Promise<void> {
  const myGeneration = generation;
  let next: AvatarService;
  try {
    const headers = await authHeaders();
    if (!headers) {
      next = WORKER_BUILD ? { state: 'signed-out' } : { state: 'unavailable' };
    } else {
      const res = await fetch(AVATAR_PATH, { headers, cache: 'no-store' });
      next = avatarServiceFromResponse(res.status, await readJson(res));
    }
  } catch {
    // Offline or a dropped request: keep what is known rather than hiding a photo that exists.
    return;
  }
  // The signed-in user changed while this was in flight: a newer read owns the result.
  if (myGeneration === generation) setService(next);
}

function start(): void {
  if (started || !supabase || typeof window === 'undefined') return;
  started = true;
  // Fires once the stored session is restored, then on every sign-in/out and token refresh. Only
  // a change of user needs a new read.
  let lastUserId: string | null | undefined;
  supabase.auth.onAuthStateChange((_event, session) => {
    const userId = session?.user.id ?? null;
    if (userId === lastUserId) return;
    lastUserId = userId;
    generation += 1;
    // Deferred: supabase-js holds its auth lock while this callback runs, and the read needs it.
    setTimeout(() => void loadService(), 0);
  });
  // Safety net: if no auth event arrives (it normally does within a tick), ask anyway.
  setTimeout(() => {
    if (service.state === 'unknown') void loadService();
  }, 3_000);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  start();
  return () => {
    listeners.delete(listener);
  };
}

const getSnapshot = (): AvatarService => service;

/** Whether photos work on this host and what the signed-in account's photo is. */
export function useAvatarService(): AvatarService {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

async function writeAvatar(init: RequestInit): Promise<AvatarResult> {
  const myGeneration = generation;
  try {
    const headers = await authHeaders();
    if (!headers) return { ok: false, message: avatarErrorMessage(401) };
    const res = await fetch(AVATAR_PATH, { ...init, headers: { ...headers, ...init.headers } });
    const body = await readJson(res);
    const next = avatarServiceFromResponse(res.status, body);
    if (!res.ok || next.state !== 'ready') return { ok: false, message: avatarErrorMessage(res.status) };
    if (myGeneration === generation) setService(next);
    return { ok: true, avatar: next.avatar };
  } catch {
    return { ok: false, message: 'No connection. Try again when you are back online.' };
  }
}

/** Saves an image made by prepareAvatarImage as the account's photo. */
export function uploadAvatar(image: Blob): Promise<AvatarResult> {
  return writeAvatar({ method: 'PUT', body: image, headers: { 'Content-Type': AVATAR_CONTENT_TYPE } });
}

export function removeAvatar(): Promise<AvatarResult> {
  return writeAvatar({ method: 'DELETE' });
}

// --- Image preparation -----------------------------------------------------------------------------

type Drawable = ImageBitmap | HTMLImageElement | HTMLCanvasElement;

async function decodeImage(file: Blob): Promise<Drawable> {
  if (typeof createImageBitmap === 'function') {
    try {
      // Honours the camera's orientation tag, so portrait phone photos stay upright.
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
      // Some browsers decode more formats through <img>; try that before giving up.
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function sizeOf(source: Drawable): { width: number; height: number } {
  return source instanceof HTMLImageElement
    ? { width: source.naturalWidth, height: source.naturalHeight }
    : { width: source.width, height: source.height };
}

function canvasOf(side: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas');
  canvas.width = side;
  canvas.height = side;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is unavailable');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  return { canvas, ctx };
}

/**
 * Crops a picked image to its centre square and scales it to AVATAR_SIZE_PX as a JPEG. Runs in the
 * browser, so the original file (and any location data inside it) never leaves the device.
 * Throws when the file is not an image the browser can open.
 */
export async function prepareAvatarImage(file: Blob): Promise<Blob> {
  let source = await decodeImage(file);
  const { width, height } = sizeOf(source);
  let side = Math.min(width, height);
  if (!side) throw new Error('Empty image');
  let sx = (width - side) / 2;
  let sy = (height - side) / 2;

  // Halve in steps first: one big jump from a camera photo to 256 px looks jagged in some browsers.
  while (side / 2 >= AVATAR_SIZE_PX) {
    const half = Math.floor(side / 2);
    const step = canvasOf(half);
    step.ctx.drawImage(source, sx, sy, side, side, 0, 0, half, half);
    if ('close' in source) source.close();
    source = step.canvas;
    side = half;
    sx = 0;
    sy = 0;
  }

  const { canvas, ctx } = canvasOf(AVATAR_SIZE_PX);
  // JPEG has no transparency; a logo with a clear background gets white, not black.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, AVATAR_SIZE_PX, AVATAR_SIZE_PX);
  ctx.drawImage(source, sx, sy, side, side, 0, 0, AVATAR_SIZE_PX, AVATAR_SIZE_PX);
  if ('close' in source) source.close();

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, AVATAR_CONTENT_TYPE, 0.86));
  if (!blob || blob.type !== AVATAR_CONTENT_TYPE || blob.size > AVATAR_MAX_BYTES) {
    throw new Error('Could not encode the photo');
  }
  return blob;
}
