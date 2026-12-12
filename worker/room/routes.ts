/**
 * HTTP side of room access (plan A3.8): the ticket endpoint every client calls before opening
 * its WebSocket, and the owner endpoints (lock, unlock, invite, claim, release, access).
 *
 * Trust boundary: this file is where callers are identified. The Durable Object is only ever
 * told a user id that came from a verified JWT and a Pro flag that came from the entitlement
 * lookup; it never sees request headers, and nothing in a request body is treated as identity.
 */
import { readTextCapped } from '../../api/_body';
import { ROOM_TICKET_TTL_MS } from '../../shared/protocol';
import { checkRateLimit, isAllowedOrigin } from '../lib/guard';
import { anonymousUserId, ticketSecret, type RoomEnv } from './access';
import {
  accessViewFor,
  decideSocketRole,
  isOwnerAction,
  type OwnerAction,
  type RoomAccessView,
  type RoomLockState,
} from './accessPolicy';
import { sha256Hex } from './accessStore';
import type { RoomIdentity } from './identity';
import { newTicketClaims, signTicket } from './ticket';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_BODY_CHARS = 4096;
/** Edit tokens and creator secrets are 43 base64url characters; allow some slack, nothing more. */
const SECRET_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/** What the room answers to POST /access. Internal to the Worker ↔ Durable Object hop. */
export interface RoomAccessProbe {
  initialized: boolean;
  state: RoomLockState;
  /** Generation of the presented edit token when it is the current one, else null. */
  tokenGen: number | null;
  /** Asked with `presentUserId`: that verified user has a socket open in the room right now. */
  present?: boolean;
}

/** What the room answers to POST /owner on success. */
export interface RoomOwnerOutcome {
  state: RoomLockState;
  claimed: boolean;
  /** The freshly minted edit-invite token (`invite` only). Shown to the owner once, never stored. */
  token: string | null;
}

/** What the room answers to POST /voting on success. */
export interface RoomVotingOutcome {
  enabled: boolean;
  /** Votes deleted by a `clear` (0 otherwise). */
  cleared: number;
}

export interface TicketResponse extends RoomAccessView {
  /** Null when the Worker runs without ROOM_TICKET_SECRET (local dev): connect without a ticket. */
  ticket: string | null;
  expiresInMs: number;
  userId: string;
  role: 'edit' | 'view';
  signedIn: boolean;
  /** The room did not exist yet: the caller's creator secret will be recorded when it connects. */
  roomIsNew: boolean;
  /** An edit token was presented but is not (or no longer) the room's invite: forget it. */
  editTokenRejected: boolean;
  /** Opened through a read-only link: view only, whatever the room's lock state. */
  viewLink: boolean;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

function methodNotAllowed(allow: string): Response {
  return json({ error: 'Method not allowed' }, 405, { Allow: allow });
}

async function guard(request: Request, key: string, perMinute: number): Promise<Response | null> {
  if (!isAllowedOrigin(request)) return json({ error: 'Forbidden origin' }, 403);
  const rate = await checkRateLimit(request, key, perMinute);
  if (!rate.allowed) {
    return json({ error: 'Rate limit exceeded — please wait a moment and try again.' }, 429, {
      'Retry-After': String(rate.retryAfterSec || 60),
    });
  }
  return null;
}

/** Reads a small JSON object body. An empty body is an empty object; anything else malformed is null. */
async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  const raw = await readTextCapped(request, MAX_BODY_CHARS);
  if (raw === null) return null;
  if (raw.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function secretField(body: Record<string, unknown>, name: string): string | null {
  const value = body[name];
  return typeof value === 'string' && SECRET_PATTERN.test(value) ? value : null;
}

async function askRoom<T>(room: DurableObjectStub, path: string, roomId: string, body: object): Promise<{ status: number; body: T }> {
  const target = new URL(`https://room.internal/${path}`);
  target.searchParams.set('room', roomId);
  const res = await room.fetch(
    new Request(target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
  return { status: res.status, body: (await res.json()) as T };
}

export async function handleTicket(
  request: Request,
  env: RoomEnv,
  roomId: string,
  room: DurableObjectStub,
  identity: RoomIdentity,
  /**
   * Opened through a read-only link (viewLinks.ts): the ticket is bound to the view id, not the
   * room id, the role is always view, and nothing from the room's own id or owner state leaks.
   */
  viewLink: { viewId: string } | null = null
): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  const denied = await guard(request, 'room-ticket', 120);
  if (denied) return denied;
  const body = await readJsonObject(request);
  if (!body) return json({ error: 'Malformed request body' }, 400);

  const secret = ticketSecret(env);
  // Without a ticket secret the socket is anonymous (Phase 1 fallback), so do not pretend otherwise.
  const user = secret ? await identity.getUser(request, env) : null;
  const editToken = secretField(body, 'editToken');
  const creatorSecret = secretField(body, 'creatorSecret');

  // The creator secret is not sent to the room here: only its digest travels, inside the ticket.
  const probe = await askRoom<RoomAccessProbe>(room, 'access', roomId, {
    editToken: secret ? editToken : null,
  });
  if (probe.status !== 200) return json({ error: 'Room unavailable' }, 503, { 'Retry-After': '5' });
  const { initialized, state, tokenGen } = probe.body;

  const facts = {
    userId: user ? user.userId : anonymousUserId(body.uid),
    verified: user !== null,
    tokenGen: viewLink ? null : tokenGen,
    viewOnly: viewLink !== null || body.mode === 'view',
  };
  const decided = decideSocketRole(state, facts);
  const grant = viewLink ? { role: 'view' as const, isOwner: false } : decided;

  let ticket: string | null = null;
  if (secret) {
    const creatorHash = !viewLink && !initialized && creatorSecret ? await sha256Hex(creatorSecret) : null;
    const ticketRoomId = viewLink ? viewLink.viewId : roomId;
    ticket = await signTicket(newTicketClaims({ roomId: ticketRoomId, ...facts, ...grant, creatorHash }), secret);
  }

  const response: TicketResponse = {
    ...accessViewFor(state, grant.isOwner),
    ticket,
    expiresInMs: ROOM_TICKET_TTL_MS,
    userId: facts.userId,
    role: grant.role,
    signedIn: user !== null,
    roomIsNew: !viewLink && !initialized,
    editTokenRejected: !viewLink && editToken !== null && tokenGen === null && secret !== '',
    viewLink: viewLink !== null,
  };
  return json(response);
}

/**
 * POST /api/rooms/:id/viewlink → `{ viewId }`: the room's read-only link id, minted on first use.
 * Anyone who can open the room may ask, as anyone could copy the old `?mode=view` link: a view id
 * grants less than the room id it is asked with. Asked through a view id, it answers that id.
 */
export async function handleViewLink(
  request: Request,
  roomId: string,
  room: DurableObjectStub,
  viaViewId: string | null
): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  const denied = await guard(request, 'room-viewlink', 30);
  if (denied) return denied;
  if (viaViewId) return json({ viewId: viaViewId });
  const res = await askRoom<{ viewId?: string; error?: string; code?: string }>(room, 'viewlink', roomId, {});
  if (res.status === 200 && typeof res.body.viewId === 'string') return json({ viewId: res.body.viewId });
  if (res.status === 404) return json({ error: 'Room not found', code: 'room_not_found' }, 404);
  return json({ error: 'Could not create a view link' }, 503, { 'Retry-After': '5' });
}

export async function handleAccess(
  request: Request,
  env: RoomEnv,
  roomId: string,
  room: DurableObjectStub,
  identity: RoomIdentity
): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed('GET');
  const denied = await guard(request, 'room-access', 60);
  if (denied) return denied;
  const user = await identity.getUser(request, env);
  if (!user) return json({ error: 'Sign in required' }, 401, { 'WWW-Authenticate': 'Bearer' });

  const [probe, isPro] = await Promise.all([
    askRoom<RoomAccessProbe>(room, 'access', roomId, { editToken: null }),
    identity.isPro(user.userId, env),
  ]);
  if (probe.status !== 200) return json({ error: 'Room unavailable' }, 503, { 'Retry-After': '5' });
  const { state } = probe.body;
  const isOwner = state.ownerUserId !== null && state.ownerUserId === user.userId;
  return json({
    ...accessViewFor(state, isOwner),
    isPro,
    lockingAvailable: ticketSecret(env) !== '',
  });
}

export async function handleOwnerAction(
  request: Request,
  env: RoomEnv,
  roomId: string,
  room: DurableObjectStub,
  identity: RoomIdentity,
  action: OwnerAction
): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  const denied = await guard(request, 'room-owner', 60);
  if (denied) return denied;
  const user = await identity.getUser(request, env);
  if (!user) return json({ error: 'Sign in required' }, 401, { 'WWW-Authenticate': 'Bearer' });
  if (!ticketSecret(env)) {
    // Without tickets no socket carries a verified identity, so a lock could not exempt its owner.
    return json({ error: 'Room locking is not configured', code: 'locking_unavailable' }, 503);
  }
  const body = await readJsonObject(request);
  if (!body) return json({ error: 'Malformed request body' }, 400);

  const isPro = await identity.isPro(user.userId, env);
  const result = await askRoom<RoomOwnerOutcome & { error?: string; code?: string }>(room, 'owner', roomId, {
    action,
    userId: user.userId,
    isPro,
    creatorSecret: secretField(body, 'creatorSecret'),
  });
  if (result.status !== 200) {
    return json({ error: result.body.error ?? 'Request failed', code: result.body.code }, result.status);
  }
  const { state, claimed, token } = result.body;
  const origin = new URL(request.url).origin;
  return json({
    ...accessViewFor(state, state.ownerUserId === user.userId),
    claimed,
    // The token rides in the fragment so it never reaches a server log or a Referer header.
    ...(token ? { inviteUrl: `${origin}/r/${roomId}#edit=${token}`, editToken: token } : {}),
  });
}

/**
 * POST /api/rooms/:id/voting — `{ "enabled": boolean }` turns Voting Mode on or off (turning it
 * off keeps the votes), `{ "clear": true }` deletes the votes. Same trust model as the owner
 * endpoints: the caller is the JWT's user, Pro comes from the entitlement lookup, and the room
 * decides (votes.decideVotingAction). Casting a vote does not go through here at all: it is a
 * WebSocket frame, free for everyone in the room.
 */
export async function handleVoting(
  request: Request,
  env: RoomEnv,
  roomId: string,
  room: DurableObjectStub,
  identity: RoomIdentity
): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  const denied = await guard(request, 'room-voting', 60);
  if (denied) return denied;
  const user = await identity.getUser(request, env);
  if (!user) return json({ error: 'Sign in required' }, 401, { 'WWW-Authenticate': 'Bearer' });
  if (!ticketSecret(env)) {
    // Without tickets no socket carries a verified identity: votes could not be told apart from
    // their organizer's, and "in the room" could not be established.
    return json({ error: 'Voting is not configured', code: 'voting_unavailable' }, 503);
  }
  const body = await readJsonObject(request);
  if (!body) return json({ error: 'Malformed request body' }, 400);
  const hasEnabled = typeof body.enabled === 'boolean';
  const hasClear = body.clear === true;
  if (hasEnabled === hasClear) {
    return json({ error: 'Send either { "enabled": boolean } or { "clear": true }' }, 400);
  }
  const action = hasClear ? 'clear' : body.enabled === true ? 'enable' : 'disable';

  const isPro = await identity.isPro(user.userId, env);
  const result = await askRoom<RoomVotingOutcome & { error?: string; code?: string }>(room, 'voting', roomId, {
    action,
    userId: user.userId,
    isPro,
  });
  if (result.status !== 200) {
    return json({ error: result.body.error ?? 'Request failed', code: result.body.code }, result.status);
  }
  return json({ enabled: result.body.enabled, cleared: result.body.cleared });
}

export function ownerActionFromPath(segment: string): OwnerAction | null {
  return isOwnerAction(segment) ? segment : null;
}

/**
 * GET  /api/rooms/:id/history             the room's versions, newest first
 * GET  /api/rooms/:id/history?version=N   one version's snapshot
 * POST /api/rooms/:id/history {restore:N} keep the current route as a version and mark the next
 *                                         edit session as a restore of N (the client then writes it)
 * Reading needs nothing beyond the room (or view) id, like opening the room read-only does.
 */
export async function handleHistory(
  request: Request,
  roomId: string,
  room: DurableObjectStub,
  viaViewLink: boolean
): Promise<Response> {
  if (request.method === 'GET') {
    const denied = await guard(request, 'room-history', 60);
    if (denied) return denied;
    const raw = new URL(request.url).searchParams.get('version');
    if (raw === null) {
      const res = await askRoom<Record<string, unknown>>(room, 'history', roomId, { action: 'list' });
      return json(res.body, res.status);
    }
    const id = Number(raw);
    if (!Number.isSafeInteger(id) || id <= 0) return json({ error: 'Invalid version' }, 400);
    const res = await askRoom<Record<string, unknown>>(room, 'history', roomId, { action: 'get', id });
    return json(res.body, res.status);
  }
  if (request.method === 'POST') {
    if (viaViewLink) return json({ error: 'This is a view-only link.', code: 'not_owner' }, 403);
    const denied = await guard(request, 'room-history-restore', 10);
    if (denied) return denied;
    const body = await readJsonObject(request);
    const id = body?.restore;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
      return json({ error: 'Invalid restore request' }, 400);
    }
    const res = await askRoom<Record<string, unknown>>(room, 'history', roomId, { action: 'before-restore', id });
    return json(res.body, res.status);
  }
  return methodNotAllowed('GET, POST');
}
