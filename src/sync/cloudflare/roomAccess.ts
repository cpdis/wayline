/**
 * Client side of room access (plan A3.8): per-room secrets kept in localStorage, the ticket
 * request that precedes every WebSocket connection, and the owner endpoints.
 *
 * Secrets never go in a URL query. The edit-invite token arrives in the URL fragment
 * (`/r/<id>#edit=<token>`), is moved into localStorage, stripped from the address bar, and from
 * then on sent only in the ticket request body. The Supabase JWT goes in an Authorization header.
 */
import type { RoomRole } from '../../../shared/protocol';
import { getAccessToken } from '../../lib/entitlements';

const STORAGE_KEY = 'wayline:room-access:v1';
/** Oldest entries are dropped beyond this many rooms. */
const MAX_ROOMS = 200;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

interface StoredRoomAccess {
  /** Proves this browser created the room, so its signed-in Pro user can claim it. */
  creatorSecret?: string;
  /** Edit-invite token received through an invite link. */
  editToken?: string;
  /** The invite this browser's owner last minted, so "Copy co-edit invite" need not rotate it. */
  invite?: { token: string; gen: number };
  at: number;
}

type AccessMap = Record<string, StoredRoomAccess>;

function readAll(): AccessMap {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as AccessMap) : {};
  } catch {
    return {};
  }
}

function writeAll(map: AccessMap): void {
  try {
    const entries = Object.entries(map).filter(
      ([, value]) => value.creatorSecret || value.editToken || value.invite
    );
    entries.sort((a, b) => b[1].at - a[1].at);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries.slice(0, MAX_ROOMS))));
  } catch {
    // Private mode or a full quota: access still works for this page load via the server.
  }
}

export function loadRoomAccess(roomId: string): StoredRoomAccess {
  return readAll()[roomId] ?? { at: 0 };
}

export function updateRoomAccess(roomId: string, patch: Partial<Omit<StoredRoomAccess, 'at'>>): void {
  const map = readAll();
  const next: StoredRoomAccess = { ...map[roomId], ...patch, at: Date.now() };
  for (const key of ['creatorSecret', 'editToken', 'invite'] as const) {
    if (next[key] === undefined) delete next[key];
  }
  map[roomId] = next;
  writeAll(map);
}

export function generateSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Extracts an invite token from a URL fragment such as `#edit=<token>`. */
export function parseInviteFragment(hash: string): string | null {
  const token = new URLSearchParams(hash.replace(/^#/, '')).get('edit');
  return token && SECRET_PATTERN.test(token) ? token : null;
}

/**
 * Moves an invite token from the address bar into localStorage. The fragment is removed with
 * replaceState so the token is not left in history, bookmarks or a later copy of the URL.
 */
export function consumeInviteFromLocation(roomId: string): boolean {
  const { hash, pathname, search } = window.location;
  if (!hash.includes('edit=')) return false;
  const token = parseInviteFragment(hash);
  const rest = new URLSearchParams(hash.replace(/^#/, ''));
  rest.delete('edit');
  const remaining = rest.toString();
  window.history.replaceState(window.history.state, '', `${pathname}${search}${remaining ? `#${remaining}` : ''}`);
  if (!token) return false;
  updateRoomAccess(roomId, { editToken: token });
  return true;
}

/** `?mode=view` (the old view link, still honoured): an otherwise-editor joins read-only by choice. */
export function wantsViewMode(search: string = window.location.search): boolean {
  return new URLSearchParams(search).get('mode') === 'view';
}


export interface RoomTicket {
  /** Null when the server runs without tickets (local dev): connect with `?uid=` as in Phase 1. */
  ticket: string | null;
  userId: string;
  role: RoomRole;
  isOwner: boolean;
  locked: boolean;
  hasOwner: boolean;
  signedIn: boolean;
  roomIsNew: boolean;
  editTokenRejected: boolean;
}

export type RoomAccessErrorCode =
  | 'sign_in_required'
  | 'pro_required'
  | 'not_owner'
  | 'creator_secret_required'
  | 'lock_to_claim'
  | 'not_sole_editor'
  | 'locking_unavailable'
  | 'room_not_found'
  | 'rate_limited'
  | 'unavailable'
  | 'network';

export class RoomAccessError extends Error {
  readonly code: RoomAccessErrorCode;
  constructor(code: RoomAccessErrorCode, message: string) {
    super(message);
    this.name = 'RoomAccessError';
    this.code = code;
  }
}

const KNOWN_CODES = new Set<string>([
  'pro_required',
  'not_owner',
  'creator_secret_required',
  'lock_to_claim',
  'not_sole_editor',
  'locking_unavailable',
  'room_not_found',
]);

function errorFor(status: number, body: { error?: unknown; code?: unknown } | null): RoomAccessError {
  const message = typeof body?.error === 'string' ? body.error : 'Something went wrong. Please try again.';
  if (status === 401) return new RoomAccessError('sign_in_required', 'Sign in to manage this route.');
  if (status === 429) return new RoomAccessError('rate_limited', message);
  const code = typeof body?.code === 'string' && KNOWN_CODES.has(body.code) ? body.code : 'unavailable';
  return new RoomAccessError(code as RoomAccessErrorCode, message);
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface RoomAccessDeps {
  fetch: FetchLike;
  getAccessToken: () => Promise<string | null>;
}

const defaultDeps: RoomAccessDeps = {
  fetch: (input, init) => fetch(input, init),
  getAccessToken,
};

async function call<T>(
  deps: RoomAccessDeps,
  roomId: string,
  action: string,
  init: { method: 'GET' | 'POST'; body?: object; token: string | null }
): Promise<T> {
  let res: Response;
  try {
    res = await deps.fetch(`/api/rooms/${encodeURIComponent(roomId)}/${action}`, {
      method: init.method,
      headers: {
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
      cache: 'no-store',
    });
  } catch {
    throw new RoomAccessError('network', 'Could not reach Wayline. Check your connection.');
  }
  const body = (await res.json().catch(() => null)) as T | null;
  if (!res.ok || !body) throw errorFor(res.status, body as { error?: unknown; code?: unknown } | null);
  return body;
}

/**
 * Asks the server for a ticket for one connection. Sends this browser's stored secrets for the
 * room in the body, and offers a fresh creator secret that is kept only if the room turns out
 * to be new (so only rooms this browser created leave anything in localStorage).
 */
export async function requestRoomTicket(
  roomId: string,
  anonymousUserId: string,
  options: { viewMode?: boolean } = {},
  deps: RoomAccessDeps = defaultDeps
): Promise<RoomTicket> {
  const stored = loadRoomAccess(roomId);
  const candidate = stored.creatorSecret ? null : generateSecret();
  const token = await deps.getAccessToken().catch(() => null);
  const ticket = await call<RoomTicket>(deps, roomId, 'ticket', {
    method: 'POST',
    token,
    body: {
      uid: anonymousUserId,
      ...(stored.editToken ? { editToken: stored.editToken } : {}),
      creatorSecret: stored.creatorSecret ?? candidate,
      ...(options.viewMode ? { mode: 'view' } : {}),
    },
  });
  if (candidate && ticket.roomIsNew && ticket.ticket !== null) {
    updateRoomAccess(roomId, { creatorSecret: candidate });
  }
  if (ticket.editTokenRejected && stored.editToken) {
    updateRoomAccess(roomId, { editToken: undefined });
  }
  return ticket;
}

/** The WebSocket URL for one connection: the ticket alone, or the Phase 1 `?uid=` without one. */
export function roomSocketUrl(roomId: string, ticket: Pick<RoomTicket, 'ticket' | 'userId'>): string {
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const query = new URLSearchParams(ticket.ticket ? { ticket: ticket.ticket } : { uid: ticket.userId });
  return `${scheme}//${window.location.host}/api/rooms/${encodeURIComponent(roomId)}/ws?${query}`;
}

export interface RoomAccessView {
  locked: boolean;
  hasOwner: boolean;
  isOwner: boolean;
  hasInvite: boolean;
  inviteGen: number | null;
}

interface OwnerActionResponse extends RoomAccessView {
  claimed: boolean;
  inviteUrl?: string;
  editToken?: string;
}

async function requireToken(deps: RoomAccessDeps): Promise<string> {
  const token = await deps.getAccessToken().catch(() => null);
  if (!token) throw new RoomAccessError('sign_in_required', 'Sign in to manage this route.');
  return token;
}

export async function ownerAction(
  roomId: string,
  action: 'lock' | 'unlock' | 'claim' | 'release',
  deps: RoomAccessDeps = defaultDeps
): Promise<RoomAccessView> {
  const token = await requireToken(deps);
  const { creatorSecret } = loadRoomAccess(roomId);
  const result = await call<OwnerActionResponse>(deps, roomId, action, {
    method: 'POST',
    token,
    body: creatorSecret ? { creatorSecret } : {},
  });
  if (action === 'release') updateRoomAccess(roomId, { invite: undefined });
  return result;
}

/**
 * Turns Voting Mode on or off, or clears the votes. The server decides who may (the room's owner,
 * or a signed-in Pro user in an unowned room); connected clients hear the result from the room.
 */
export async function setRoomVoting(
  roomId: string,
  change: { enabled: boolean } | { clear: true },
  deps: RoomAccessDeps = defaultDeps
): Promise<{ enabled: boolean; cleared: number }> {
  const token = await requireToken(deps);
  return call<{ enabled: boolean; cleared: number }>(deps, roomId, 'voting', { method: 'POST', token, body: change });
}

const viewLinks = new Map<string, Promise<string | null>>();

/**
 * The read-only link `/r/<viewId>`: a second id for the room that the server only ever opens
 * view-only, so the link carries no `?mode=view` and does not reveal the room's own id. The server
 * mints it once per room and always answers the same id, so one request per page load is enough.
 * Null when it cannot be had right now (the next call tries again).
 */
export function viewLinkFor(roomId: string, deps: RoomAccessDeps = defaultDeps): Promise<string | null> {
  const cached = viewLinks.get(roomId);
  if (cached) return cached;
  const pending = call<{ viewId?: unknown }>(deps, roomId, 'viewlink', { method: 'POST', token: null, body: {} })
    .then((body) =>
      typeof body.viewId === 'string' ? `${window.location.origin}/r/${encodeURIComponent(body.viewId)}` : null
    )
    .catch(() => null)
    .then((url) => {
      if (url === null) viewLinks.delete(roomId);
      return url;
    });
  viewLinks.set(roomId, pending);
  return pending;
}

/**
 * The co-edit invite link. The server keeps only a digest of the token, so the link can be shown
 * again only by the browser that minted it; anywhere else (or with `reset`) a new token is minted,
 * which invalidates the previous link and downgrades everyone who joined with it.
 */
export async function editInviteLink(
  roomId: string,
  options: { reset?: boolean } = {},
  deps: RoomAccessDeps = defaultDeps
): Promise<{ url: string; rotated: boolean }> {
  const token = await requireToken(deps);
  const cached = loadRoomAccess(roomId).invite;
  if (!options.reset && cached) {
    const view = await call<RoomAccessView>(deps, roomId, 'access', { method: 'GET', token });
    if (view.isOwner && view.inviteGen === cached.gen) {
      return { url: `${window.location.origin}/r/${encodeURIComponent(roomId)}#edit=${cached.token}`, rotated: false };
    }
  }
  const minted = await call<OwnerActionResponse>(deps, roomId, 'invite', { method: 'POST', token, body: {} });
  if (!minted.inviteUrl || !minted.editToken || minted.inviteGen === null) {
    throw new RoomAccessError('unavailable', 'Could not create an invite link.');
  }
  updateRoomAccess(roomId, { invite: { token: minted.editToken, gen: minted.inviteGen } });
  return { url: minted.inviteUrl, rotated: true };
}
