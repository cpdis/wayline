import type { Env } from './env';

/** Routes every non-room Worker request (ported api/* endpoints, /r/:roomId crawler meta, asset fall-through). */
export async function handleApiRequest(
  request: Request,
  env: Env,
  _ctx: ExecutionContext
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname.startsWith('/api/')) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  return env.ASSETS.fetch(request);
}
