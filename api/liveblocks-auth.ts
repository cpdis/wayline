import crypto from 'node:crypto';
import { Liveblocks } from '@liveblocks/node';
import { guardApiRequest } from './_guard.js';

const MAX_BODY_BYTES = 2_048;
const ROOM_PATTERN = /^wayline:[a-zA-Z0-9_-]{4,64}$/;
const USER_ID_PATTERN = /^[a-zA-Z0-9_-]{4,64}$/;
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

let cachedClient: { secret: string; client: Liveblocks } | null = null;

function getLiveblocksClient(): Liveblocks | null {
  const secret = process.env.LIVEBLOCKS_SECRET_KEY?.trim() || '';
  if (!secret) return null;
  if (cachedClient && cachedClient.secret === secret) {
    return cachedClient.client;
  }
  const client = new Liveblocks({ secret });
  cachedClient = { secret, client };
  return client;
}

export async function GET(): Promise<Response> {
  const configured = Boolean(process.env.LIVEBLOCKS_SECRET_KEY?.trim());
  return Response.json(
    { configured },
    { status: 200, headers: { 'Cache-Control': 'no-store' } }
  );
}

export async function POST(request: Request): Promise<Response> {
  // Require a browser Origin/Referer on token minting so unattributed scripts cannot mint room tokens
  if (!request.headers.get('origin') && !request.headers.get('referer')) {
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  }

  const blocked = await guardApiRequest(request, 'liveblocks-auth', 120);
  if (blocked) return blocked;

  const liveblocks = getLiveblocksClient();
  if (!liveblocks) {
    return Response.json(
      { error: 'Liveblocks server authentication is not configured.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return Response.json({ error: 'Unable to read request body' }, { status: 400 });
  }

  if (!rawBody || rawBody.length > MAX_BODY_BYTES) {
    return Response.json({ error: 'Invalid or oversized request body' }, { status: 400 });
  }

  let parsed: {
    room?: unknown;
    userId?: unknown;
    name?: unknown;
    color?: unknown;
  };
  try {
    parsed = JSON.parse(rawBody) as typeof parsed;
  } catch {
    return Response.json({ error: 'Malformed JSON body' }, { status: 400 });
  }

  const room = typeof parsed.room === 'string' ? parsed.room.trim() : '';
  if (!ROOM_PATTERN.test(room)) {
    return Response.json({ error: 'Invalid room identifier' }, { status: 400 });
  }

  const rawUserId = typeof parsed.userId === 'string' ? parsed.userId.trim() : '';
  const userId = USER_ID_PATTERN.test(rawUserId)
    ? rawUserId
    : `anon_${crypto.randomBytes(6).toString('hex')}`;

  const rawName = typeof parsed.name === 'string' ? parsed.name.trim().slice(0, 32) : '';
  const name = rawName || 'Wayline Guest';

  const rawColor = typeof parsed.color === 'string' ? parsed.color.trim() : '';
  const color = HEX_COLOR_PATTERN.test(rawColor) ? rawColor : '#2563EB';

  try {
    const session = liveblocks.prepareSession(userId, {
      userInfo: { name, color },
    });
    session.allow(room, session.FULL_ACCESS);
    const { status, body } = await session.authorize();
    return new Response(body, {
      status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  } catch {
    return Response.json(
      { error: 'Unable to authorize Liveblocks session right now.' },
      { status: 502, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
