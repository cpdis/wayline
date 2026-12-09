import {
  decodeClientFrame,
  FRAME_SYNC,
  FRAME_VOTE,
  MAX_FRAME_BYTES,
  MAX_PRESENCE_BYTES,
  peekFrameHeader,
  SYNC_STEP1,
  type RoomRole,
} from '../../shared/protocol';

export type InboundAction =
  | { kind: 'reject-too-large' }
  | { kind: 'drop'; reason: 'malformed' | 'read-only' | 'presence-too-large' | 'voting-disabled' }
  | { kind: 'sync-step1'; stateVector: Uint8Array }
  | { kind: 'apply-update'; update: Uint8Array }
  | { kind: 'presence'; payload: Uint8Array }
  | { kind: 'vote'; variantId: string; on: boolean };

/**
 * Decides what the room does with one inbound binary frame. Pure, so the view-only rule is
 * unit-tested without a Durable Object.
 *
 * In y-protocols, document writes arrive as BOTH SyncStep2 and Update. A `view` socket may only
 * ask for state (SyncStep1): its write frames are dropped on the header alone, before the
 * payload is decoded, so a viewer's bytes can never reach the document.
 *
 * A vote is not a document write (plan A3.3): it is accepted from `edit` AND `view` sockets, but
 * only while voting mode is on. `votingEnabled` may be a function so the room reads its setting
 * (a SQLite lookup) only for vote frames, never for cursor traffic. Whether the named variant
 * exists, who the voter is and the rate limit are the room's business (worker/room/votes.ts).
 */
export function classifyInboundFrame(
  role: RoomRole,
  bytes: Uint8Array,
  maxFrameBytes: number = MAX_FRAME_BYTES,
  votingEnabled: boolean | (() => boolean) = false
): InboundAction {
  if (bytes.byteLength > maxFrameBytes) return { kind: 'reject-too-large' };

  const header = peekFrameHeader(bytes);
  if (!header) return { kind: 'drop', reason: 'malformed' };
  if (role !== 'edit' && header.type === FRAME_SYNC && header.subType !== SYNC_STEP1) {
    return { kind: 'drop', reason: 'read-only' };
  }
  if (header.type === FRAME_VOTE) {
    // Decided before the payload is decoded, for every role alike.
    const enabled = typeof votingEnabled === 'function' ? votingEnabled() : votingEnabled;
    if (!enabled) return { kind: 'drop', reason: 'voting-disabled' };
  }

  const frame = decodeClientFrame(bytes);
  if (!frame) return { kind: 'drop', reason: 'malformed' };

  if (frame.type === 'vote') return { kind: 'vote', variantId: frame.variantId, on: frame.on };

  if (frame.type === 'presence') {
    if (frame.payload.byteLength > MAX_PRESENCE_BYTES) {
      return { kind: 'drop', reason: 'presence-too-large' };
    }
    return { kind: 'presence', payload: frame.payload };
  }

  if (frame.subType === SYNC_STEP1) return { kind: 'sync-step1', stateVector: frame.payload };
  // Defence in depth: only an editor's SyncStep2 / Update can get here.
  if (role !== 'edit') return { kind: 'drop', reason: 'read-only' };
  return { kind: 'apply-update', update: frame.payload };
}
