import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import {
  decodeClientFrame,
  decodeServerFrame,
  encodeControlFrame,
  encodePresenceFrame,
  encodePresenceRelayFrame,
  encodeSyncFrame,
  FRAME_CONTROL,
  FRAME_PRESENCE,
  FRAME_SYNC,
  FRAME_VOTE,
  peekFrameHeader,
  SYNC_STEP1,
  SYNC_STEP2,
  SYNC_UPDATE,
  type ControlMessage,
} from './protocol';

describe('sync frames', () => {
  it('round-trips every sub-type', () => {
    const payload = new Uint8Array([1, 2, 3, 250, 0]);
    for (const subType of [SYNC_STEP1, SYNC_STEP2, SYNC_UPDATE] as const) {
      const bytes = encodeSyncFrame(subType, payload);
      expect(peekFrameHeader(bytes)).toEqual({ type: FRAME_SYNC, subType });
      expect(decodeClientFrame(bytes)).toEqual({ type: 'sync', subType, payload });
      expect(decodeServerFrame(bytes)).toEqual({ type: 'sync', subType, payload });
    }
  });

  it('is byte-compatible with y-protocols/sync framing', () => {
    const doc = new Y.Doc();
    doc.getMap('meta').set('title', 'Hello');

    const step1 = encoding.createEncoder();
    encoding.writeVarUint(step1, FRAME_SYNC);
    syncProtocol.writeSyncStep1(step1, doc);
    expect(encodeSyncFrame(SYNC_STEP1, Y.encodeStateVector(doc))).toEqual(encoding.toUint8Array(step1));

    const update = Y.encodeStateAsUpdate(doc);
    const upd = encoding.createEncoder();
    encoding.writeVarUint(upd, FRAME_SYNC);
    syncProtocol.writeUpdate(upd, update);
    const ours = encodeSyncFrame(SYNC_UPDATE, update);
    expect(ours).toEqual(encoding.toUint8Array(upd));

    // And y-protocols can read what we wrote.
    const target = new Y.Doc();
    const decoder = decoding.createDecoder(ours);
    decoding.readVarUint(decoder);
    syncProtocol.readSyncMessage(decoder, encoding.createEncoder(), target, null);
    expect(target.getMap('meta').get('title')).toBe('Hello');
  });

  it('rejects unknown sub-types, truncation and trailing bytes', () => {
    const good = encodeSyncFrame(SYNC_UPDATE, new Uint8Array([9, 9, 9]));
    expect(decodeClientFrame(good.subarray(0, good.length - 1))).toBeNull();
    expect(decodeClientFrame(new Uint8Array([...good, 7]))).toBeNull();
    expect(decodeClientFrame(new Uint8Array([FRAME_SYNC, 3, 0]))).toBeNull();
    expect(decodeClientFrame(new Uint8Array([]))).toBeNull();
    expect(peekFrameHeader(new Uint8Array([]))).toBeNull();
  });
});

describe('presence frames', () => {
  it('relays the client payload untouched under a server-stamped connection id', () => {
    const json = JSON.stringify({ name: 'Zoë 🏃', cursor: { lng: 115.86, lat: -31.95 } });
    const up = decodeClientFrame(encodePresenceFrame(json));
    expect(up?.type).toBe('presence');
    if (up?.type !== 'presence') return;
    expect(new TextDecoder().decode(up.payload)).toBe(json);

    const down = decodeServerFrame(encodePresenceRelayFrame(123456789, up.payload));
    expect(down).toEqual({ type: 'presence', connId: 123456789, json });
  });

  it('does not let a client frame be read as a relayed frame with a chosen id', () => {
    // A client-format presence frame has no connection id field; the server always re-encodes.
    const up = encodePresenceFrame('{}');
    expect(peekFrameHeader(up)).toEqual({ type: FRAME_PRESENCE });
    expect(decodeClientFrame(encodePresenceRelayFrame(5, new TextEncoder().encode('{}')))).toBeNull();
  });
});

describe('control frames', () => {
  const cases: ControlMessage[] = [
    { kind: 'hello', connId: 2147483647, role: 'edit', peers: [], locked: false, isOwner: false },
    { kind: 'hello', connId: 7, role: 'view', peers: [1, 2, 2147483646], locked: true, isOwner: false },
    { kind: 'hello', connId: 7, role: 'edit', peers: [3], locked: true, isOwner: true },
    { kind: 'room-state', locked: true, isOwner: false },
    { kind: 'room-state', locked: false, isOwner: true },
    { kind: 'peer-join', connId: 42 },
    { kind: 'peer-leave', connId: 42 },
    { kind: 'presence-request' },
    { kind: 'role-changed', role: 'view' },
    { kind: 'role-changed', role: 'edit' },
    { kind: 'error', code: 'doc_too_large', message: 'Room is full — é', retryable: false },
    { kind: 'error', code: 'x', message: '', retryable: true },
  ];

  it.each(cases)('round-trips $kind', (message) => {
    const bytes = encodeControlFrame(message);
    expect(peekFrameHeader(bytes)).toEqual({ type: FRAME_CONTROL });
    expect(decodeServerFrame(bytes)).toEqual({ type: 'control', message });
  });

  it('reads a Phase 1 hello (no access trailer) as unlocked and not the owner', () => {
    const withTrailer = encodeControlFrame({ kind: 'hello', connId: 9, role: 'edit', peers: [4], locked: true, isOwner: true });
    const phase1 = withTrailer.subarray(0, withTrailer.byteLength - 1);
    expect(decodeServerFrame(phase1)).toEqual({
      type: 'control',
      message: { kind: 'hello', connId: 9, role: 'edit', peers: [4], locked: false, isOwner: false },
    });
    // The trailer is strictly appended, so a Phase 1 reader (which stops after the peers) is unaffected.
    const without = encodeControlFrame({ kind: 'hello', connId: 9, role: 'edit', peers: [4] });
    expect(Array.from(without.subarray(0, without.byteLength - 1))).toEqual(Array.from(phase1));
  });

  it('is never accepted from a client', () => {
    for (const message of cases) {
      expect(decodeClientFrame(encodeControlFrame(message))).toBeNull();
    }
  });

  it('ignores unknown control kinds and reserved frame types', () => {
    expect(decodeServerFrame(new Uint8Array([FRAME_CONTROL, 99]))).toBeNull();
    expect(decodeServerFrame(new Uint8Array([FRAME_VOTE, 1, 2]))).toBeNull();
    expect(decodeClientFrame(new Uint8Array([FRAME_VOTE, 1, 2]))).toBeNull();
  });
});
