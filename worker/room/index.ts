import { isValidRoomId } from '../../shared/roomId';
import type { Env } from '../env';
import {
  clientIp,
  isAllowedSocketOrigin,
  requireAdmin,
  resolveRoomAccess,
  type RoomEnv,
} from './access';

export { RouteRoomDO } from './durable';

const ROOM_WS_ROUTE = /^\/api\/rooms\/([^/]+)\/ws$/;
const ADMIN_ROUTE = /^\/api\/admin\/rooms\/([^/]+)\/(import|export)$/;

function roomStub(env: RoomEnv, roomId: string): DurableObjectStub {
  return env.ROUTE_ROOMS.get(env.ROUTE_ROOMS.idFromName(roomId));
}

async function handleSocketUpgrade(request: Request, env: RoomEnv, roomId: string): Promise<Response> {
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
    const { success } = await limiter.limit({ key: `room-ws:${clientIp(request)}` });
    if (!success) {
      return Response.json(
        { error: 'Rate limit exceeded — please wait a moment and try again.' },
        { status: 429, headers: { 'Retry-After': '60' } }
      );
    }
  }

  const access = resolveRoomAccess(request, env);
  // Only the decided role and identity reach the Durable Object; client query params do not.
  const target = new URL('https://room.internal/ws');
  target.searchParams.set('room', roomId);
  target.searchParams.set('uid', access.userId);
  target.searchParams.set('role', access.role);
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

/** Handles /api/rooms/:id/* and /api/admin/rooms/:id/*. */
export async function handleRoomRequest(
  request: Request,
  env: Env,
  _ctx: ExecutionContext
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
    return handleSocketUpgrade(request, roomEnv, roomId);
  }

  return Response.json({ error: 'Not found' }, { status: 404 });
}
