/**
 * POST /api/preview on the Worker: the link-preview write (api/preview.ts), allowed only to a
 * caller who could edit the room right now.
 *
 * The preview is what Slack, iMessage and the OG image show for /r/<id>, so it must not be
 * writable by someone who merely knows the room id. The caller is identified exactly as for a
 * room ticket (routes.handleTicket): the Supabase JWT in the Authorization header, and the
 * edit-invite token from the body; the room's own lock state decides the role
 * (accessPolicy.decideSocketRole). A room that was never opened has no preview to write.
 */
import { handlePreviewPost } from '../../api/preview';
import type { Env } from '../env';
import { anonymousUserId, ticketSecret, type RoomEnv } from './access';
import { decideSocketRole } from './accessPolicy';
import type { RoomAccessProbe } from './routes';
import { identityFor, type RoomIdentity } from './identity';

const SECRET_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const NO_STORE = { 'Cache-Control': 'no-store' };

function roomStub(env: RoomEnv, roomId: string): DurableObjectStub {
  return env.ROUTE_ROOMS.get(env.ROUTE_ROOMS.idFromName(roomId));
}

async function probeRoom(
  room: DurableObjectStub,
  roomId: string,
  editToken: string | null
): Promise<RoomAccessProbe | null> {
  const target = new URL('https://room.internal/access');
  target.searchParams.set('room', roomId);
  try {
    const res = await room.fetch(
      new Request(target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ editToken }),
      })
    );
    if (res.status !== 200) return null;
    return (await res.json()) as RoomAccessProbe;
  } catch {
    return null;
  }
}

export function handlePreviewWrite(
  request: Request,
  env: Env,
  identity?: RoomIdentity
): Promise<Response> {
  const roomEnv: RoomEnv = env;
  const who = identity ?? identityFor(request, roomEnv);
  return handlePreviewPost(request, async (roomId, body) => {
    const token = typeof body.editToken === 'string' && SECRET_PATTERN.test(body.editToken) ? body.editToken : null;
    const withTickets = ticketSecret(roomEnv) !== '';
    const [user, probe] = await Promise.all([
      withTickets ? who.getUser(request, roomEnv) : Promise.resolve(null),
      probeRoom(roomStub(roomEnv, roomId), roomId, withTickets ? token : null),
    ]);
    if (!probe) {
      return Response.json({ error: 'Room unavailable' }, { status: 503, headers: { ...NO_STORE, 'Retry-After': '5' } });
    }
    if (!probe.initialized) {
      return Response.json({ error: 'Room not found', code: 'room_not_found' }, { status: 404, headers: NO_STORE });
    }
    const grant = decideSocketRole(probe.state, {
      userId: user ? user.userId : anonymousUserId(null),
      verified: user !== null,
      tokenGen: probe.tokenGen,
      viewOnly: false,
    });
    if (grant.role !== 'edit') {
      return Response.json(
        { error: 'Only editors of this room can update its preview', code: 'edit_required' },
        { status: 403, headers: NO_STORE }
      );
    }
    return null;
  });
}
