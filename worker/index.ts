import type { Env } from './env';
import { handleApiRequest } from './api';
import { configureGarminAccounts } from './lib/garminStore';
import { configureWorkerPlatform } from './lib/platform';
import { withSecurityHeaders } from './lib/headers';
import { handleRoomRequest } from './room';

export { RouteRoomDO } from './room';

/**
 * Wayline Worker entry. Invoked only for `run_worker_first` paths (/api/*, /r/*, /, and the agent paths /mcp,
 * /.well-known/*, /llms.txt, /index.md);
 * every other path is served straight from static assets (see public/_headers).
 *
 * Ownership: worker/room/** owns /api/rooms/* and /api/admin/rooms/*; worker/api.ts owns the rest.
 */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    configureWorkerPlatform(env);
    configureGarminAccounts(env);
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/rooms/') || url.pathname.startsWith('/api/admin/rooms/')) {
      return withSecurityHeaders(await handleRoomRequest(request, env, ctx));
    }
    return handleApiRequest(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
