import { USER_ID_PATTERN } from '../../shared/roomId';
import type { Env } from '../env';
import type { SocketFacts } from './accessPolicy';
import { verifyTicket, type TicketFailure } from './ticket';

/** Minimal shape of a Workers Rate Limiting binding. */
interface RateLimiterLike {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/**
 * Room-specific additions to the Worker environment. Kept here (not in worker/env.ts) so the
 * room engine can ship independently; fold into Env when the bindings are added.
 */
export type RoomEnv = Env & {
  /** Optional Workers Rate Limiting binding for WebSocket upgrades (A3.8 / A4.4). */
  ROOM_UPGRADE_LIMITER?: RateLimiterLike;
  /** Local e2e only: with "1", `?role=view` on a localhost upgrade yields a view socket. Never set when deployed. */
  ROOM_TEST_VIEW_ROLE?: string;
  /** Local e2e only: loopback URL of a fake Liveblocks API for the lazy bridge. Ignored unless loopback. */
  ROOM_TEST_LIVEBLOCKS_BASE?: string;
  /**
   * Local e2e only: with "1", a localhost request may authenticate as `Bearer test:<userId>:<pro|free>`
   * instead of a Supabase JWT (see identity.ts). Never set when deployed.
   */
  ROOM_TEST_AUTH?: string;
};

/**
 * What the Worker established about a connecting socket. The room derives the role from these
 * facts and its own lock state (accessPolicy.decideSocketRole), on connect and on every change.
 */
export interface RoomAccess extends SocketFacts {
  /** SHA-256 hex of a creator secret to record if this connection creates the room. */
  creatorHash: string | null;
  /** Present when the access came from a ticket: the room spends the id so it cannot be replayed. */
  ticket: { id: string; expiresAt: number } | null;
}

export type RoomAccessResult =
  | { ok: true; access: RoomAccess }
  | { ok: false; status: 401; code: 'ticket_required' | `ticket_${TicketFailure}` };

const ALLOWED_HOSTS = new Set(['wayline.run', 'www.wayline.run', 'localhost', '127.0.0.1']);

/**
 * Browsers always send Origin on a WebSocket handshake, so unlike the HTTP guard it is required.
 * Allowed: production hosts, localhost, and a *.workers.dev origin only when it is this very
 * Worker (same host as the request), which covers staging without trusting other people's Workers.
 */
export function isAllowedSocketOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return false;
  let originHost: string;
  try {
    originHost = new URL(origin).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (ALLOWED_HOSTS.has(originHost)) return true;
  if (originHost.endsWith('.workers.dev')) {
    return originHost === new URL(request.url).hostname.toLowerCase();
  }
  return false;
}

export function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1';
}

export function randomAnonId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return `anon_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** A self-declared id is kept when well formed; anything else becomes a random anonymous id. */
export function anonymousUserId(claimed: unknown): string {
  const value = typeof claimed === 'string' ? claimed.trim() : '';
  return USER_ID_PATTERN.test(value) ? value : randomAnonId();
}

export function ticketSecret(env: RoomEnv): string {
  return env.ROOM_TICKET_SECRET?.trim() ?? '';
}

/**
 * The single place a socket's identity and grants are established on the WebSocket upgrade.
 *
 * With ROOM_TICKET_SECRET set (production), the upgrade must carry a ticket issued by
 * `POST /api/rooms/:id/ticket` for this room: its signature, room and expiry are verified here,
 * and nothing else in the URL is believed. A signed-in user's id is the Supabase id the Worker
 * verified when it issued the ticket; an anonymous user's id is self-declared, as before.
 *
 * With ROOM_TICKET_SECRET unset (local dev), this falls back to the Phase 1 behaviour: no ticket,
 * a self-declared `?uid=`, and no verified identity or invite. Unlocked rooms then behave exactly
 * as in Phase 1; a room that is somehow locked still yields view-only, because the room applies
 * the lock to these (anonymous) facts. Owner endpoints refuse to lock while the secret is unset.
 */
export async function resolveRoomAccess(
  request: Request,
  env: RoomEnv,
  roomId: string,
  now: number = Date.now()
): Promise<RoomAccessResult> {
  const url = new URL(request.url);
  // Loopback e2e hook, honoured in both modes: `?role=view` asks for a read-only socket.
  const testView =
    env.ROOM_TEST_VIEW_ROLE === '1' && isLoopback(url.hostname) && url.searchParams.get('role') === 'view';

  const secret = ticketSecret(env);
  if (!secret) {
    return {
      ok: true,
      access: {
        userId: anonymousUserId(url.searchParams.get('uid')),
        verified: false,
        tokenGen: null,
        viewOnly: testView,
        creatorHash: null,
        ticket: null,
      },
    };
  }

  const ticket = url.searchParams.get('ticket') ?? '';
  if (!ticket) return { ok: false, status: 401, code: 'ticket_required' };
  const result = await verifyTicket(ticket, secret, roomId, now);
  if (!result.ok) return { ok: false, status: 401, code: `ticket_${result.reason}` };
  const { claims } = result;
  return {
    ok: true,
    access: {
      userId: claims.userId,
      verified: claims.verified,
      tokenGen: claims.tokenGen,
      viewOnly: claims.viewOnly || testView,
      creatorHash: claims.creatorHash,
      ticket: { id: claims.ticketId, expiresAt: claims.expiresAt },
    },
  };
}

export function clientIp(request: Request): string {
  return request.headers.get('cf-connecting-ip')?.trim() || 'unknown';
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

/** Compares two secrets in constant time (over fixed-length digests, so length is not leaked either). */
export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < da.length; i++) diff |= (da[i] ?? 0) ^ (db[i] ?? 0);
  return diff === 0;
}

/** Null when authorised; otherwise the response to return. 404 when admin access is not configured. */
export async function requireAdmin(request: Request, env: RoomEnv): Promise<Response | null> {
  const expected = env.ADMIN_TOKEN?.trim() ?? '';
  if (!expected) return Response.json({ error: 'Not found' }, { status: 404 });
  const header = request.headers.get('authorization') ?? '';
  const provided = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!provided || !(await timingSafeEqualStrings(provided, expected))) {
    return Response.json(
      { error: 'Unauthorized' },
      { status: 401, headers: { 'WWW-Authenticate': 'Bearer', 'Cache-Control': 'no-store' } }
    );
  }
  return null;
}
