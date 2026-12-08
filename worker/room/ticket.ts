/**
 * Room tickets (plan A3.8): a 60-second, single-room HMAC-SHA256 token the Worker issues from
 * `POST /api/rooms/:id/ticket` and verifies again on the WebSocket upgrade. Browsers cannot put
 * an Authorization header on a WebSocket, so the ticket travels in the upgrade URL; that is
 * acceptable only because it is short-lived, bound to one room and single-use (the room's
 * Durable Object refuses a ticket id it has already seen). The Supabase JWT and the edit-invite
 * token never appear in a URL query.
 *
 *   ticket := "v1." base64url(JSON claims) "." base64url(HMAC-SHA256(secret, "v1." payload))
 */
import { ROOM_TICKET_TTL_MS, type RoomRole } from '../../shared/protocol';
import { isValidRoomId, USER_ID_PATTERN } from '../../shared/roomId';

export interface TicketClaims {
  roomId: string;
  /** Verified Supabase user id when `verified`, otherwise the client's self-declared id. */
  userId: string;
  verified: boolean;
  /** The role the Worker decided when it issued the ticket. The room re-derives it on connect. */
  role: RoomRole;
  isOwner: boolean;
  /** Generation of the edit-invite token the holder proved knowledge of, or null. */
  tokenGen: number | null;
  /** The holder asked for a read-only session (`?mode=view`). */
  viewOnly: boolean;
  /** SHA-256 (hex) of the creator secret offered for a room that did not exist yet. */
  creatorHash: string | null;
  /** Unique id, so a ticket can be spent only once. */
  ticketId: string;
  /** Expiry, epoch milliseconds. */
  expiresAt: number;
}

export type TicketFailure = 'malformed' | 'bad_signature' | 'wrong_room' | 'expired';
export type TicketResult = { ok: true; claims: TicketClaims } | { ok: false; reason: TicketFailure };

const VERSION = 'v1';
const HEX_SHA256 = /^[0-9a-f]{64}$/;
const TICKET_ID = /^[A-Za-z0-9_-]{16,64}$/;
/** Tolerated clock difference between the isolate that signed and the one that verifies. */
const MAX_FUTURE_SKEW_MS = 5_000;
/** A ticket is ~450 bytes; anything much larger is not ours. */
const MAX_TICKET_CHARS = 2048;

const textEncoder = new TextEncoder();

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) return null;
  try {
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

export function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

function hmacKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    [usage]
  );
}

/** Wire names are kept short: the ticket rides in a URL. */
interface WireClaims {
  r: string;
  u: string;
  v: 0 | 1;
  ro: RoomRole;
  o: 0 | 1;
  g: number | null;
  vo: 0 | 1;
  ch: string | null;
  j: string;
  e: number;
}

export function newTicketClaims(
  fields: Omit<TicketClaims, 'ticketId' | 'expiresAt'>,
  now: number = Date.now()
): TicketClaims {
  return { ...fields, ticketId: randomToken(16), expiresAt: now + ROOM_TICKET_TTL_MS };
}

export async function signTicket(claims: TicketClaims, secret: string): Promise<string> {
  if (!secret) throw new Error('ROOM_TICKET_SECRET is not set');
  const wire: WireClaims = {
    r: claims.roomId,
    u: claims.userId,
    v: claims.verified ? 1 : 0,
    ro: claims.role,
    o: claims.isOwner ? 1 : 0,
    g: claims.tokenGen,
    vo: claims.viewOnly ? 1 : 0,
    ch: claims.creatorHash,
    j: claims.ticketId,
    e: claims.expiresAt,
  };
  const signed = `${VERSION}.${toBase64Url(textEncoder.encode(JSON.stringify(wire)))}`;
  const mac = await crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), textEncoder.encode(signed));
  return `${signed}.${toBase64Url(new Uint8Array(mac))}`;
}

function parseClaims(payload: Uint8Array): TicketClaims | null {
  let wire: Partial<WireClaims>;
  try {
    wire = JSON.parse(new TextDecoder().decode(payload)) as Partial<WireClaims>;
  } catch {
    return null;
  }
  if (!wire || typeof wire !== 'object') return null;
  const { r, u, v, ro, o, g, vo, ch, j, e } = wire;
  if (!isValidRoomId(r)) return null;
  if (typeof u !== 'string' || !USER_ID_PATTERN.test(u)) return null;
  if (ro !== 'edit' && ro !== 'view') return null;
  if (g !== null && !(typeof g === 'number' && Number.isSafeInteger(g) && g >= 0)) return null;
  if (ch !== null && !(typeof ch === 'string' && HEX_SHA256.test(ch))) return null;
  if (typeof j !== 'string' || !TICKET_ID.test(j)) return null;
  if (typeof e !== 'number' || !Number.isSafeInteger(e)) return null;
  return {
    roomId: r,
    userId: u,
    verified: v === 1,
    role: ro,
    isOwner: o === 1,
    tokenGen: g,
    viewOnly: vo === 1,
    creatorHash: ch,
    ticketId: j,
    expiresAt: e,
  };
}

/**
 * Verifies a ticket for `roomId`. The signature is checked first (constant time, by Web Crypto)
 * so nothing about the claims of a forged ticket is acted on or revealed.
 */
export async function verifyTicket(
  ticket: string,
  secret: string,
  roomId: string,
  now: number = Date.now()
): Promise<TicketResult> {
  if (!secret || typeof ticket !== 'string' || ticket.length > MAX_TICKET_CHARS) {
    return { ok: false, reason: 'malformed' };
  }
  const parts = ticket.split('.');
  if (parts.length !== 3 || parts[0] !== VERSION) return { ok: false, reason: 'malformed' };
  const payload = fromBase64Url(parts[1] ?? '');
  const mac = fromBase64Url(parts[2] ?? '');
  if (!payload || !mac || payload.byteLength === 0 || mac.byteLength !== 32) {
    return { ok: false, reason: 'malformed' };
  }

  const valid = await crypto.subtle.verify(
    'HMAC',
    await hmacKey(secret, 'verify'),
    mac,
    textEncoder.encode(`${parts[0]}.${parts[1]}`)
  );
  if (!valid) return { ok: false, reason: 'bad_signature' };

  const claims = parseClaims(payload);
  if (!claims) return { ok: false, reason: 'malformed' };
  if (claims.roomId !== roomId) return { ok: false, reason: 'wrong_room' };
  if (claims.expiresAt <= now) return { ok: false, reason: 'expired' };
  // A ticket can never legitimately outlive its TTL; refuse one that claims to.
  if (claims.expiresAt > now + ROOM_TICKET_TTL_MS + MAX_FUTURE_SKEW_MS) {
    return { ok: false, reason: 'malformed' };
  }
  return { ok: true, claims };
}
