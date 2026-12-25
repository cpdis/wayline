import { isValidRoomId } from '../../shared/roomId';
import type { Env } from '../env';
import {
  clientIp,
  isAllowedSocketOrigin,
  requireAdmin,
  resolveRoomAccess,
  type RoomEnv,
} from './access';
import { rateLimitSubject } from '../../api/_guard';
import { identityFor, type RoomIdentity } from './identity';
import {
  handleAccess,
  handleHistory,
  handleOwnerAction,
  handleTicket,
  handleViewLink,
  handleVoting,
  ownerActionFromPath,
} from './routes';
import { resolveRoomRef, type RoomRef } from './viewLinks';


const ROOM_WS_ROUTE = /^\/api\/rooms\/([^/]+)\/ws$/;
const ROOM_ACTION_ROUTE = /^\/api\/rooms\/([^/]+)\/([a-z]+)$/;
const ADMIN_ROUTE = /^\/api\/admin\/rooms\/([^/]+)\/(import|export)$/;

function roomStub(env: RoomEnv, roomId: string): DurableObjectStub {
  return env.ROUTE_ROOMS.get(env.ROUTE_ROOMS.idFromName(roomId));
}

async function handleSocketUpgrade(request: Request, env: RoomEnv, ref: RoomRef): Promise<Response> {
  const { roomId } = ref;
  if (request.method !== 'GET') {
    return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: 'GET' } });
  }
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
    return Response.json({ error: 'Expected a WebSocket upgrade' }, { status: 426 });
  }
  if (!isAllowedSocketOrigin(request)) {
    return Response.json({ error: 'Forbidden origin' }, { status: 403 });
  }
  // Shares the 120/min binding the old Liveblocks token endpoint used; tests may inject their own.
  const limiter = env.ROOM_UPGRADE_LIMITER ?? env.RATE_LIMIT_120;
  if (limiter) {
    const { success } = await limiter.limit({ key: `room-ws:${rateLimitSubject(clientIp(request))}` });
    if (!success) {
      return Response.json(
        { error: 'Rate limit exceeded — please wait a moment and try again.' },
        { status: 429, headers: { 'Retry-After': '60' } }
      );
    }
  }

  // A view-link ticket is bound to the view id it was issued for, never to the room's own id.
  const resolved = await resolveRoomAccess(request, env, ref.ref);
  if (!resolved.ok) {
    return Response.json(
      { error: 'A valid room ticket is required', code: resolved.code },
      { status: resolved.status, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  const { access } = resolved;
  // Only what the Worker verified reaches the Durable Object; client query params do not.
  const target = new URL('https://room.internal/ws');
  target.searchParams.set('room', roomId);
  target.searchParams.set('uid', access.userId);
  if (access.verified) target.searchParams.set('verified', '1');
  if (access.tokenGen !== null) target.searchParams.set('gen', String(access.tokenGen));
  if (access.viewOnly || ref.viaViewLink) target.searchParams.set('viewOnly', '1');
  if (access.creatorHash && !ref.viaViewLink) target.searchParams.set('creator', access.creatorHash);
  if (access.ticket) {
    target.searchParams.set('ticketId', access.ticket.id);
    target.searchParams.set('ticketExp', String(access.ticket.expiresAt));
  }
  return roomStub(env, roomId).fetch(new Request(target, { headers: request.headers }));
}

async function handleAdmin(
  request: Request,
  env: RoomEnv,
  roomId: string,
  action: string
): Promise<Response> {
  const denied = await requireAdmin(request, env);
  if (denied) return denied;

  const target = new URL(`https://room.internal/${action}`);
  target.searchParams.set('room', roomId);

  if (action === 'import') {
    if (request.method !== 'POST') {
      return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: 'POST' } });
    }
    return roomStub(env, roomId).fetch(
      new Request(target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: request.body,
      })
    );
  }

  if (request.method !== 'GET') {
    return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: 'GET' } });
  }
  return roomStub(env, roomId).fetch(new Request(target));
}

/**
 * Handles /api/rooms/:id/* and /api/admin/rooms/:id/*. `identity` is injectable for tests;
 * by default it is the shared auth contract (or the loopback-only e2e stand-in).
 */
export async function handleRoomRequest(
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
  identity?: RoomIdentity
): Promise<Response> {
  const url = new URL(request.url);
  const roomEnv: RoomEnv = env;

  const admin = ADMIN_ROUTE.exec(url.pathname);
  if (admin) {
    const roomId = admin[1] ?? '';
    // Auth runs before id validation so an unconfigured or unauthorised caller learns nothing.
    if (!isValidRoomId(roomId)) {
      return (await requireAdmin(request, roomEnv)) ?? Response.json({ error: 'Invalid room identifier' }, { status: 400 });
    }
    return handleAdmin(request, roomEnv, roomId, admin[2] ?? '');
  }

  const socket = ROOM_WS_ROUTE.exec(url.pathname);
  if (socket) {
    const roomId = socket[1] ?? '';
    if (!isValidRoomId(roomId)) {
      return Response.json({ error: 'Invalid room identifier' }, { status: 400 });
    }
    return handleSocketUpgrade(request, roomEnv, await resolveRoomRef(roomEnv, roomId));
  }

  const route = ROOM_ACTION_ROUTE.exec(url.pathname);
  if (route) {
    const roomId = route[1] ?? '';
    const segment = route[2] ?? '';
    const ownerAction = ownerActionFromPath(segment);
    if (
      segment === 'ticket' ||
      segment === 'access' ||
      segment === 'voting' ||
      segment === 'viewlink' ||
      segment === 'history' ||
      ownerAction
    ) {
      if (!isValidRoomId(roomId)) {
        return Response.json({ error: 'Invalid room identifier' }, { status: 400 });
      }
      const ref = await resolveRoomRef(roomEnv, roomId);
      const stub = roomStub(roomEnv, ref.roomId);
      if (segment === 'viewlink') return handleViewLink(request, ref.roomId, stub, ref.viaViewLink ? ref.ref : null);
      if (segment === 'history') return handleHistory(request, ref.roomId, stub, ref.viaViewLink);
      const who = identity ?? identityFor(request, roomEnv);
      if (segment === 'ticket') {
        return handleTicket(request, roomEnv, ref.roomId, stub, who, ref.viaViewLink ? { viewId: ref.ref } : null);
      }
      // A read-only link manages nothing: access, voting and owner actions need the room's own id.
      if (ref.viaViewLink) {
        return Response.json(
          { error: 'This is a view-only link.', code: 'not_owner' },
          { status: 403, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (segment === 'access') return handleAccess(request, roomEnv, roomId, stub, who);
      if (segment === 'voting') return handleVoting(request, roomEnv, roomId, stub, who);
      if (ownerAction) return handleOwnerAction(request, roomEnv, roomId, stub, who, ownerAction);
    }
  }

  return Response.json({ error: 'Not found' }, { status: 404 });
}
