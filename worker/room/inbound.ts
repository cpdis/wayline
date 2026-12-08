import {
  decodeClientFrame,
  FRAME_SYNC,
  MAX_FRAME_BYTES,
  MAX_PRESENCE_BYTES,
  peekFrameHeader,
  SYNC_STEP1,
  type RoomRole,
} from '../../shared/protocol';

export type InboundAction =
  | { kind: 'reject-too-large' }
  | { kind: 'drop'; reason: 'malformed' | 'read-only' | 'presence-too-large' }
  | { kind: 'sync-step1'; stateVector: Uint8Array }
  | { kind: 'apply-update'; update: Uint8Array }
  | { kind: 'presence'; payload: Uint8Array };

/**
 * Decides what the room does with one inbound binary frame. Pure, so the view-only rule is
 * unit-tested without a Durable Object.
 *
 * In y-protocols, document writes arrive as BOTH SyncStep2 and Update. A `view` socket may only
 * ask for state (SyncStep1): its write frames are dropped on the header alone, before the
 * payload is decoded, so a viewer's bytes can never reach the document.
 */
export function classifyInboundFrame(
  role: RoomRole,
  bytes: Uint8Array,
  maxFrameBytes: number = MAX_FRAME_BYTES
): InboundAction {
  if (bytes.byteLength > maxFrameBytes) return { kind: 'reject-too-large' };

  const header = peekFrameHeader(bytes);
  if (!header) return { kind: 'drop', reason: 'malformed' };
  if (role !== 'edit' && header.type === FRAME_SYNC && header.subType !== SYNC_STEP1) {
    return { kind: 'drop', reason: 'read-only' };
  }

  const frame = decodeClientFrame(bytes);
  if (!frame) return { kind: 'drop', reason: 'malformed' };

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
