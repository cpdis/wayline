import { getAuthedUser, getEntitlements, type AuthedUser } from '../lib/auth';
import { USER_ID_PATTERN } from '../../shared/roomId';
import { isLoopback, type RoomEnv } from './access';

/**
 * Identity and plan lookups used by the room routes. Injected so the routes are tested with
 * fakes; production uses the shared worker/lib/auth.ts contract.
 */
export interface RoomIdentity {
  /** The caller's verified Supabase user, or null. Never trusts anything but the JWT. */
  getUser(request: Request, env: RoomEnv): Promise<AuthedUser | null>;
  isPro(userId: string, env: RoomEnv): Promise<boolean>;
}

export const productionIdentity: RoomIdentity = {
  getUser: (request, env) => getAuthedUser(request, env),
  isPro: async (userId, env) => (await getEntitlements(userId, env)).isPro,
};

const TEST_BEARER = /^Bearer test:([A-Za-z0-9_-]+):(pro|free)$/;

/**
 * Local e2e only: `Authorization: Bearer test:<userId>:<pro|free>` stands in for a Supabase JWT.
 * Active only when ROOM_TEST_AUTH is "1" AND the request reached the Worker on a loopback host,
 * which a deployed Worker never sees (same guard as ROOM_TEST_VIEW_ROLE). ROOM_TEST_AUTH must
 * never be set on a deployed Worker.
 */
function testIdentity(request: Request, env: RoomEnv): RoomIdentity | null {
  if (env.ROOM_TEST_AUTH !== '1' || !isLoopback(new URL(request.url).hostname)) return null;
  const parse = (req: Request) => {
    const match = TEST_BEARER.exec(req.headers.get('authorization') ?? '');
    return match && USER_ID_PATTERN.test(match[1] ?? '') ? { userId: match[1]!, pro: match[2] === 'pro' } : null;
  };
  const caller = parse(request);
  return {
    getUser: async (req) => {
      const parsed = parse(req);
      return parsed ? { userId: parsed.userId } : null;
    },
    isPro: async (userId) => caller !== null && caller.userId === userId && caller.pro,
  };
}

export function identityFor(request: Request, env: RoomEnv): RoomIdentity {
  return testIdentity(request, env) ?? productionIdentity;
}
