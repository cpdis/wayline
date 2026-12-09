import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  encodeControlFrame,
  encodePresenceFrame,
  encodeSyncFrame,
  encodeVoteFrame,
  encodeVotesFrame,
  FRAME_SYNC,
  FRAME_VOTE,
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

describe('classifyInboundFrame — votes (role × frame × voting mode)', () => {
  const sv = Y.encodeStateVector(new Y.Doc());
  const update = someUpdate();
  const frames = {
    step1: encodeSyncFrame(SYNC_STEP1, sv),
    step2: encodeSyncFrame(SYNC_STEP2, update),
    update: encodeSyncFrame(SYNC_UPDATE, update),
    presence: encodePresenceFrame('{"name":"v"}'),
    vote: encodeVoteFrame('var_0a1b2c3d4e5f', true),
    unvote: encodeVoteFrame('main', false),
  };
  type FrameName = keyof typeof frames;
  // Expected action kind (or drop reason) for every cell of the matrix.
  const matrix: Record<'edit' | 'view', Record<'on' | 'off', Record<FrameName, string>>> = {
    edit: {
      on: { step1: 'sync-step1', step2: 'apply-update', update: 'apply-update', presence: 'presence', vote: 'vote', unvote: 'vote' },
      off: { step1: 'sync-step1', step2: 'apply-update', update: 'apply-update', presence: 'presence', vote: 'voting-disabled', unvote: 'voting-disabled' },
    },
    view: {
      on: { step1: 'sync-step1', step2: 'read-only', update: 'read-only', presence: 'presence', vote: 'vote', unvote: 'vote' },
      off: { step1: 'sync-step1', step2: 'read-only', update: 'read-only', presence: 'presence', vote: 'voting-disabled', unvote: 'voting-disabled' },
    },
  };

  for (const role of ['edit', 'view'] as const) {
    for (const mode of ['on', 'off'] as const) {
      for (const name of Object.keys(frames) as FrameName[]) {
        it(`${role} · voting ${mode} · ${name} → ${matrix[role][mode][name]}`, () => {
          const action = classifyInboundFrame(role, frames[name], MAX_FRAME_BYTES, mode === 'on');
          expect(action.kind === 'drop' ? action.reason : action.kind).toBe(matrix[role][mode][name]);
        });
      }
    }
  }

  it('a viewer\'s vote is accepted while its SyncStep2 and Update are still dropped', () => {
    expect(classifyInboundFrame('view', frames.vote, MAX_FRAME_BYTES, true)).toEqual({
      kind: 'vote',
      variantId: 'var_0a1b2c3d4e5f',
      on: true,
    });
    expect(classifyInboundFrame('view', frames.unvote, MAX_FRAME_BYTES, true)).toEqual({ kind: 'vote', variantId: 'main', on: false });
    for (const write of [frames.step2, frames.update]) {
      expect(classifyInboundFrame('view', write, MAX_FRAME_BYTES, true)).toEqual({ kind: 'drop', reason: 'read-only' });
    }
  });

  it('a vote frame cannot smuggle a document write: only the id and the flag come out', () => {
    // A sync Update relabelled as a vote does not decode as one.
    const disguised = new Uint8Array(frames.update);
    disguised[0] = FRAME_VOTE;
    const action = classifyInboundFrame('view', disguised, MAX_FRAME_BYTES, true);
    expect(action.kind === 'vote' || action.kind === 'drop').toBe(true);
    expect(action.kind).not.toBe('apply-update');
    expect(classifyInboundFrame('view', new Uint8Array([FRAME_VOTE, 200, 1, 2]), MAX_FRAME_BYTES, true)).toEqual({
      kind: 'drop',
      reason: 'malformed',
    });
  });

  it('voting defaults to off, and the setting is read only for vote frames', () => {
    expect(classifyInboundFrame('edit', frames.vote)).toEqual({ kind: 'drop', reason: 'voting-disabled' });
    let reads = 0;
    const enabled = () => {
      reads += 1;
      return true;
    };
    for (const name of ['step1', 'step2', 'update', 'presence'] as const) {
      classifyInboundFrame('edit', frames[name], MAX_FRAME_BYTES, enabled);
    }
    expect(reads).toBe(0);
    expect(classifyInboundFrame('view', frames.vote, MAX_FRAME_BYTES, enabled).kind).toBe('vote');
    expect(reads).toBe(1);
  });

  it('a server-only votes frame from a client is malformed for every role and mode', () => {
    const forged = encodeVotesFrame({ enabled: true, tallies: { main: 99 }, mine: ['main'] });
    for (const role of ['edit', 'view'] as const) {
      expect(classifyInboundFrame(role, forged, MAX_FRAME_BYTES, true)).toEqual({ kind: 'drop', reason: 'malformed' });
    }
  });
});
