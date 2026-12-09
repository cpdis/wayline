import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  encodeControlFrame,
  encodePresenceFrame,
  encodeSyncFrame,
  FRAME_SYNC,
  MAX_FRAME_BYTES,
  MAX_PRESENCE_BYTES,
  SYNC_STEP1,
  SYNC_STEP2,
  SYNC_UPDATE,
} from '../../shared/protocol';
import { classifyInboundFrame } from './inbound';

function someUpdate(): Uint8Array {
  const doc = new Y.Doc();
  doc.getMap('meta').set('title', 'hacked');
  return Y.encodeStateAsUpdate(doc);
}

describe('classifyInboundFrame — edit role', () => {
  it('answers SyncStep1 and applies SyncStep2 and Update', () => {
    const sv = Y.encodeStateVector(new Y.Doc());
    expect(classifyInboundFrame('edit', encodeSyncFrame(SYNC_STEP1, sv))).toEqual({
      kind: 'sync-step1',
      stateVector: sv,
    });
    const update = someUpdate();
    for (const subType of [SYNC_STEP2, SYNC_UPDATE] as const) {
      expect(classifyInboundFrame('edit', encodeSyncFrame(subType, update))).toEqual({
        kind: 'apply-update',
        update,
      });
    }
  });
});

describe('classifyInboundFrame — view role', () => {
  it('still answers SyncStep1 so a viewer can read', () => {
    const sv = Y.encodeStateVector(new Y.Doc());
    expect(classifyInboundFrame('view', encodeSyncFrame(SYNC_STEP1, sv)).kind).toBe('sync-step1');
  });

  it('drops BOTH write sub-types: SyncStep2 and Update', () => {
    const update = someUpdate();
    for (const subType of [SYNC_STEP2, SYNC_UPDATE] as const) {
      expect(classifyInboundFrame('view', encodeSyncFrame(subType, update))).toEqual({
        kind: 'drop',
        reason: 'read-only',
      });
    }
  });

  it('drops writes on the header alone, even when the payload is garbage or truncated', () => {
    expect(classifyInboundFrame('view', new Uint8Array([FRAME_SYNC, SYNC_UPDATE]))).toEqual({
      kind: 'drop',
      reason: 'read-only',
    });
    expect(classifyInboundFrame('view', new Uint8Array([FRAME_SYNC, SYNC_STEP2, 200, 1, 2]))).toEqual({
      kind: 'drop',
      reason: 'read-only',
    });
    // Unknown sync sub-types are not reads either.
    expect(classifyInboundFrame('view', new Uint8Array([FRAME_SYNC, 9, 0]))).toEqual({
      kind: 'drop',
      reason: 'read-only',
    });
  });

  it('still relays presence', () => {
    expect(classifyInboundFrame('view', encodePresenceFrame('{"name":"v"}')).kind).toBe('presence');
  });

  it('treats any role other than edit as read-only', () => {
    expect(classifyInboundFrame('owner' as never, encodeSyncFrame(SYNC_UPDATE, someUpdate()))).toEqual({
      kind: 'drop',
      reason: 'read-only',
    });
  });
});

describe('classifyInboundFrame — limits and malformed input', () => {
  it('rejects frames over 1 MB for every role before looking inside', () => {
    const huge = new Uint8Array(MAX_FRAME_BYTES + 1);
    expect(classifyInboundFrame('edit', huge)).toEqual({ kind: 'reject-too-large' });
    expect(classifyInboundFrame('view', huge)).toEqual({ kind: 'reject-too-large' });
    const justFits = encodeSyncFrame(SYNC_UPDATE, new Uint8Array(MAX_FRAME_BYTES - 16));
    expect(justFits.byteLength).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(classifyInboundFrame('edit', justFits).kind).toBe('apply-update');
  });

  it('drops oversized presence', () => {
    const big = encodePresenceFrame('x'.repeat(MAX_PRESENCE_BYTES + 1));
    expect(classifyInboundFrame('edit', big)).toEqual({ kind: 'drop', reason: 'presence-too-large' });
  });

  it('drops malformed frames and server-only frame types', () => {
    expect(classifyInboundFrame('edit', new Uint8Array([]))).toEqual({ kind: 'drop', reason: 'malformed' });
    expect(classifyInboundFrame('edit', new Uint8Array([FRAME_SYNC, SYNC_UPDATE, 50, 1]))).toEqual({
      kind: 'drop',
      reason: 'malformed',
    });
    expect(classifyInboundFrame('edit', encodeControlFrame({ kind: 'peer-leave', connId: 3 }))).toEqual({
      kind: 'drop',
      reason: 'malformed',
    });
  });
});
