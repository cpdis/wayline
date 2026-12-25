/**
 * Wayline room wire protocol (binary WebSocket frames), shared by the Worker and the SPA.
 *
 *   frame      := varUint(type) body
 *   SYNC       := varUint(subType) varUint8Array(payload)      — identical to y-protocols/sync
 *   PRESENCE ↑ := varString(json)                              — client → server
 *   PRESENCE ↓ := varUint(connId) varString(json)              — server → client, connId stamped by the server
 *   CONTROL  ↓ := varUint(kind) …                              — server → client only
 *   VOTE     ↑ := varString(variantId) varUint(on)             — client → server, edit AND view sockets
 *   VOTES    ↓ := varUint(flags) varUint(n) n×(varString(variantId) varUint(count))
 *                 varUint(m) m×varString(variantId)            — server → client; the m ids are the
 *                                                                receiving socket's own votes
 *
 * Presence is deliberately NOT the Yjs Awareness protocol: awareness heartbeats every 15 s,
 * which would keep the Durable Object awake and defeat WebSocket hibernation.
 * Keepalive is the text frame "ping" → "pong", answered by the runtime without waking the DO.
 */
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';

export const FRAME_SYNC = 0;
export const FRAME_PRESENCE = 1;
export const FRAME_CONTROL = 2;
/**
 * Client → server: cast or withdraw this connection's vote for one variant (plan A3.3). Votes are
 * not document writes: the room records them in SQLite under the identity on the socket, so
 * view-role sockets may send this frame.
 */
export const FRAME_VOTE = 3;
/** Server → client: voting mode, the tally per variant, and the receiving socket's own votes. */
export const FRAME_VOTE_TALLY = 4;

/** y-protocols/sync sub-types. */
export const SYNC_STEP1 = 0;
export const SYNC_STEP2 = 1;
export const SYNC_UPDATE = 2;

export const CONTROL_HELLO = 0;
export const CONTROL_PEER_JOIN = 1;
export const CONTROL_PEER_LEAVE = 2;
export const CONTROL_PRESENCE_REQUEST = 3;
export const CONTROL_ROLE_CHANGED = 4;
export const CONTROL_ERROR = 5;
/** Phase 2: the room's lock state and whether this socket belongs to the owner. */
export const CONTROL_ROOM_STATE = 6;

export const KEEPALIVE_PING = 'ping';
export const KEEPALIVE_PONG = 'pong';

/** Largest inbound frame the server accepts (a legitimate offline-merge SyncStep2 can be large). */
export const MAX_FRAME_BYTES = 1024 * 1024;
/** Largest presence payload (UTF-8 JSON) the server relays. */
export const MAX_PRESENCE_BYTES = 4 * 1024;

/** Variant ids are `var_<12 hex>` or `main`; anything longer is not a variant. */
export const MAX_VARIANT_ID_CHARS = 64;
/** A vote frame is a type byte, a short id and a flag: anything larger is not a vote. */
export const MAX_VOTE_FRAME_BYTES = 96;
/** Upper bound on the variants a votes frame may list (a decoder guard, not a product limit). */
export const MAX_VOTE_TALLY_ENTRIES = 4096;

export const CLOSE_FRAME_TOO_LARGE = 1009;
/** The socket exceeded its message budget (worker/room/budget.ts); the client reconnects. */
export const CLOSE_POLICY_VIOLATION = 1008;

export type RoomRole = 'edit' | 'view';

export const ERROR_FRAME_TOO_LARGE = 'frame_too_large';
export const ERROR_DOC_TOO_LARGE = 'doc_too_large';
export const ERROR_READ_ONLY = 'read_only';
export const ERROR_BAD_FRAME = 'bad_frame';
export const ERROR_RATE_LIMITED = 'rate_limited';
/**
 * A vote frame was refused. Every such code starts with `vote_`; the room follows it with a
 * fresh votes frame so an optimistic client can fall back to the server's state.
 */
export const ERROR_VOTE_DISABLED = 'vote_disabled';
export const ERROR_VOTE_RATE_LIMITED = 'vote_rate_limited';
export const ERROR_VOTE_UNKNOWN_VARIANT = 'vote_unknown_variant';
export const ERROR_VOTE_LIMIT = 'vote_limit';
export const VOTE_ERROR_PREFIX = 'vote_';

/** How long a room ticket (POST /api/rooms/:id/ticket) stays valid. */
export const ROOM_TICKET_TTL_MS = 60_000;

export type SyncSubType = typeof SYNC_STEP1 | typeof SYNC_STEP2 | typeof SYNC_UPDATE;

export type ControlMessage =
  | {
      kind: 'hello';
      connId: number;
      role: RoomRole;
      peers: number[];
      /** Phase 2 trailer; absent (false) from a Phase 1 server. */
      locked?: boolean;
      isOwner?: boolean;
    }
  | { kind: 'peer-join'; connId: number }
  | { kind: 'peer-leave'; connId: number }
  | { kind: 'presence-request' }
  | { kind: 'role-changed'; role: RoomRole }
  | { kind: 'room-state'; locked: boolean; isOwner: boolean }
  | { kind: 'error'; code: string; message: string; retryable: boolean };

/** What the room tells one socket about voting. `mine` is specific to the receiving socket. */
export interface VotesMessage {
  /** Voting mode is on. When off, `tallies` and `mine` are empty (the stored votes are kept). */
  enabled: boolean;
  /** Vote count per variant id (`main` for the Main route). Variants without votes are omitted. */
  tallies: Record<string, number>;
  /** Variant ids the receiving socket's identity has voted for. */
  mine: string[];
}

export type ClientFrame =
  | { type: 'sync'; subType: SyncSubType; payload: Uint8Array }
  | { type: 'presence'; payload: Uint8Array }
  | { type: 'vote'; variantId: string; on: boolean };

export type ServerFrame =
  | { type: 'sync'; subType: SyncSubType; payload: Uint8Array }
  | { type: 'presence'; connId: number; json: string }
  | { type: 'control'; message: ControlMessage }
  | ({ type: 'votes' } & VotesMessage);

/** Cheap header inspection: never touches the payload. */
export interface FrameHeader {
  type: number;
  /** Present only for sync frames. */
  subType?: number;
}

function roleToByte(role: RoomRole): number {
  return role === 'view' ? 1 : 0;
}

function byteToRole(value: number): RoomRole {
  return value === 1 ? 'view' : 'edit';
}

const FLAG_LOCKED = 1;
const FLAG_OWNER = 2;

function accessFlags(locked: boolean | undefined, isOwner: boolean | undefined): number {
  return (locked ? FLAG_LOCKED : 0) | (isOwner ? FLAG_OWNER : 0);
}

export function encodeSyncFrame(subType: SyncSubType, payload: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, FRAME_SYNC);
  encoding.writeVarUint(encoder, subType);
  encoding.writeVarUint8Array(encoder, payload);
  return encoding.toUint8Array(encoder);
}

/** Client → server presence. `json` is the serialised presence object. */
export function encodePresenceFrame(json: string): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, FRAME_PRESENCE);
  encoding.writeVarString(encoder, json);
  return encoding.toUint8Array(encoder);
}

/**
 * Server → client presence. `payload` is the sender's UTF-8 JSON, relayed untouched;
 * a varString and a varUint8Array share one layout, so the server never has to decode it.
 */
export function encodePresenceRelayFrame(connId: number, payload: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, FRAME_PRESENCE);
  encoding.writeVarUint(encoder, connId);
  encoding.writeVarUint8Array(encoder, payload);
  return encoding.toUint8Array(encoder);
}

/** Client → server: vote for (`on`) or withdraw a vote from (`!on`) one variant. */
export function encodeVoteFrame(variantId: string, on: boolean): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, FRAME_VOTE);
  encoding.writeVarString(encoder, variantId);
  encoding.writeVarUint(encoder, on ? 1 : 0);
  return encoding.toUint8Array(encoder);
}

const VOTES_FLAG_ENABLED = 1;

/** Server → client. Tallies of zero are not written. */
export function encodeVotesFrame(message: VotesMessage): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, FRAME_VOTE_TALLY);
  encoding.writeVarUint(encoder, message.enabled ? VOTES_FLAG_ENABLED : 0);
  const entries = Object.entries(message.tallies).filter(([, count]) => count > 0);
  encoding.writeVarUint(encoder, entries.length);
  for (const [variantId, count] of entries) {
    encoding.writeVarString(encoder, variantId);
    encoding.writeVarUint(encoder, count);
  }
  encoding.writeVarUint(encoder, message.mine.length);
  for (const variantId of message.mine) encoding.writeVarString(encoder, variantId);
  return encoding.toUint8Array(encoder);
}

export function encodeControlFrame(message: ControlMessage): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, FRAME_CONTROL);
  switch (message.kind) {
    case 'hello':
      encoding.writeVarUint(encoder, CONTROL_HELLO);
      encoding.writeVarUint(encoder, message.connId);
      encoding.writeVarUint(encoder, roleToByte(message.role));
      encoding.writeVarUint(encoder, message.peers.length);
      for (const peer of message.peers) encoding.writeVarUint(encoder, peer);
      // Trailing flags: a Phase 1 client stops reading before them, so the frame stays compatible.
      encoding.writeVarUint(encoder, accessFlags(message.locked, message.isOwner));
      break;
    case 'peer-join':
      encoding.writeVarUint(encoder, CONTROL_PEER_JOIN);
      encoding.writeVarUint(encoder, message.connId);
      break;
    case 'peer-leave':
      encoding.writeVarUint(encoder, CONTROL_PEER_LEAVE);
      encoding.writeVarUint(encoder, message.connId);
      break;
    case 'presence-request':
      encoding.writeVarUint(encoder, CONTROL_PRESENCE_REQUEST);
      break;
    case 'role-changed':
      encoding.writeVarUint(encoder, CONTROL_ROLE_CHANGED);
      encoding.writeVarUint(encoder, roleToByte(message.role));
      break;
    case 'room-state':
      encoding.writeVarUint(encoder, CONTROL_ROOM_STATE);
      encoding.writeVarUint(encoder, accessFlags(message.locked, message.isOwner));
      break;
    case 'error':
      encoding.writeVarUint(encoder, CONTROL_ERROR);
      encoding.writeVarString(encoder, message.code);
      encoding.writeVarString(encoder, message.message);
      encoding.writeVarUint(encoder, message.retryable ? 1 : 0);
      break;
  }
  return encoding.toUint8Array(encoder);
}

/** Reads the frame type (and the sync sub-type) without reading any payload. Null when malformed. */
export function peekFrameHeader(bytes: Uint8Array): FrameHeader | null {
  try {
    const decoder = decoding.createDecoder(bytes);
    const type = decoding.readVarUint(decoder);
    if (type !== FRAME_SYNC) return { type };
    return { type, subType: decoding.readVarUint(decoder) };
  } catch {
    return null;
  }
}

function isSyncSubType(value: number): value is SyncSubType {
  return value === SYNC_STEP1 || value === SYNC_STEP2 || value === SYNC_UPDATE;
}

function readSync(decoder: decoding.Decoder): ClientFrame & { type: 'sync' } {
  const subType = decoding.readVarUint(decoder);
  if (!isSyncSubType(subType)) throw new Error('Unknown sync sub-type');
  const payload = decoding.readVarUint8Array(decoder);
  if (decoding.hasContent(decoder)) throw new Error('Trailing bytes');
  return { type: 'sync', subType, payload };
}

/** Decodes a frame sent by a client. Null when malformed or of a type clients may not send. */
export function decodeClientFrame(bytes: Uint8Array): ClientFrame | null {
  try {
    const decoder = decoding.createDecoder(bytes);
    const type = decoding.readVarUint(decoder);
    if (type === FRAME_SYNC) return readSync(decoder);
    if (type === FRAME_PRESENCE) {
      const payload = decoding.readVarUint8Array(decoder);
      if (decoding.hasContent(decoder)) return null;
      return { type: 'presence', payload };
    }
    if (type === FRAME_VOTE) {
      // Strict, like every client frame: a vote is tiny and has exactly two fields.
      if (bytes.byteLength > MAX_VOTE_FRAME_BYTES) return null;
      const variantId = decoding.readVarString(decoder);
      const on = decoding.readVarUint(decoder);
      if (decoding.hasContent(decoder) || (on !== 0 && on !== 1)) return null;
      if (variantId.length === 0 || variantId.length > MAX_VARIANT_ID_CHARS) return null;
      return { type: 'vote', variantId, on: on === 1 };
    }
    return null;
  } catch {
    return null;
  }
}

function readControl(decoder: decoding.Decoder): ControlMessage | null {
  const kind = decoding.readVarUint(decoder);
  switch (kind) {
    case CONTROL_HELLO: {
      const connId = decoding.readVarUint(decoder);
      const role = byteToRole(decoding.readVarUint(decoder));
      const count = decoding.readVarUint(decoder);
      const peers: number[] = [];
      for (let i = 0; i < count; i++) peers.push(decoding.readVarUint(decoder));
      const flags = decoding.hasContent(decoder) ? decoding.readVarUint(decoder) : 0;
      return {
        kind: 'hello',
        connId,
        role,
        peers,
        locked: (flags & FLAG_LOCKED) !== 0,
        isOwner: (flags & FLAG_OWNER) !== 0,
      };
    }
    case CONTROL_PEER_JOIN:
      return { kind: 'peer-join', connId: decoding.readVarUint(decoder) };
    case CONTROL_PEER_LEAVE:
      return { kind: 'peer-leave', connId: decoding.readVarUint(decoder) };
    case CONTROL_PRESENCE_REQUEST:
      return { kind: 'presence-request' };
    case CONTROL_ROLE_CHANGED:
      return { kind: 'role-changed', role: byteToRole(decoding.readVarUint(decoder)) };
    case CONTROL_ROOM_STATE: {
      const flags = decoding.readVarUint(decoder);
      return {
        kind: 'room-state',
        locked: (flags & FLAG_LOCKED) !== 0,
        isOwner: (flags & FLAG_OWNER) !== 0,
      };
    }
    case CONTROL_ERROR: {
      const code = decoding.readVarString(decoder);
      const message = decoding.readVarString(decoder);
      const retryable = decoding.readVarUint(decoder) === 1;
      return { kind: 'error', code, message, retryable };
    }
    default:
      return null;
  }
}

function readVotes(decoder: decoding.Decoder): ServerFrame & { type: 'votes' } {
  const flags = decoding.readVarUint(decoder);
  const count = decoding.readVarUint(decoder);
  if (count > MAX_VOTE_TALLY_ENTRIES) throw new Error('Too many tallies');
  const entries: [string, number][] = [];
  for (let i = 0; i < count; i++) {
    const variantId = decoding.readVarString(decoder);
    entries.push([variantId, decoding.readVarUint(decoder)]);
  }
  const mineCount = decoding.readVarUint(decoder);
  if (mineCount > MAX_VOTE_TALLY_ENTRIES) throw new Error('Too many votes');
  const mine: string[] = [];
  for (let i = 0; i < mineCount; i++) mine.push(decoding.readVarString(decoder));
  // Anything after this point belongs to a later protocol revision and is ignored, the same way
  // an older client stops reading `hello` before its trailing flags.
  return {
    type: 'votes',
    enabled: (flags & VOTES_FLAG_ENABLED) !== 0,
    // fromEntries defines own properties, so an id such as "__proto__" cannot reach a prototype.
    tallies: Object.fromEntries(entries),
    mine,
  };
}

/** Decodes a frame sent by the server. Null when malformed or of an unknown (future) type. */
export function decodeServerFrame(bytes: Uint8Array): ServerFrame | null {
  try {
    const decoder = decoding.createDecoder(bytes);
    const type = decoding.readVarUint(decoder);
    if (type === FRAME_SYNC) return readSync(decoder);
    if (type === FRAME_PRESENCE) {
      const connId = decoding.readVarUint(decoder);
      const json = decoding.readVarString(decoder);
      return { type: 'presence', connId, json };
    }
    if (type === FRAME_CONTROL) {
      const message = readControl(decoder);
      return message ? { type: 'control', message } : null;
    }
    if (type === FRAME_VOTE_TALLY) return readVotes(decoder);
    return null;
  } catch {
    return null;
  }
}
