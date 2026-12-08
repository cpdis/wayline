import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';

/** One instance per room (`env.ROUTE_ROOMS.idFromName(roomId)`). */
export class RouteRoomDO extends DurableObject<Env> {
  async fetch(_request: Request): Promise<Response> {
    return new Response('Not implemented', { status: 501 });
  }
}

/** Handles /api/rooms/:id/* and /api/admin/rooms/:id/*. */
export async function handleRoomRequest(
  _request: Request,
  _env: Env,
  _ctx: ExecutionContext
): Promise<Response> {
  return Response.json({ error: 'Not implemented' }, { status: 501 });
}
