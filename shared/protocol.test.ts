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
  encodeVoteFrame,
  encodeVotesFrame,
  FRAME_CONTROL,
  FRAME_PRESENCE,
  FRAME_SYNC,
  FRAME_VOTE,
  FRAME_VOTE_TALLY,
  MAX_VARIANT_ID_CHARS,
  MAX_VOTE_FRAME_BYTES,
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

  it('ignores unknown control kinds and unknown (future) frame types', () => {
    expect(decodeServerFrame(new Uint8Array([FRAME_CONTROL, 99]))).toBeNull();
    expect(decodeServerFrame(new Uint8Array([9, 1, 2]))).toBeNull();
    expect(decodeClientFrame(new Uint8Array([9, 1, 2]))).toBeNull();
  });
});

describe('vote frames (client → server)', () => {
  it('round-trips a vote and a withdrawal', () => {
    for (const on of [true, false]) {
      const bytes = encodeVoteFrame('var_0a1b2c3d4e5f', on);
      expect(peekFrameHeader(bytes)).toEqual({ type: FRAME_VOTE });
      expect(decodeClientFrame(bytes)).toEqual({ type: 'vote', variantId: 'var_0a1b2c3d4e5f', on });
    }
    expect(decodeClientFrame(encodeVoteFrame('main', true))).toEqual({ type: 'vote', variantId: 'main', on: true });
  });

  it('is never a server frame: a client cannot be sent somebody else\'s vote frame', () => {
    expect(decodeServerFrame(encodeVoteFrame('main', true))).toBeNull();
  });

  it('rejects truncation, trailing bytes, a non-boolean flag, and empty or oversized ids', () => {
    const good = encodeVoteFrame('main', true);
    expect(decodeClientFrame(good.subarray(0, good.length - 1))).toBeNull();
    expect(decodeClientFrame(new Uint8Array([...good, 0]))).toBeNull();
    expect(decodeClientFrame(new Uint8Array([...good.subarray(0, good.length - 1), 2]))).toBeNull();
    expect(decodeClientFrame(new Uint8Array([FRAME_VOTE]))).toBeNull();
    expect(decodeClientFrame(encodeVoteFrame('', true))).toBeNull();
    expect(decodeClientFrame(encodeVoteFrame('v'.repeat(MAX_VARIANT_ID_CHARS), true))?.type).toBe('vote');
    expect(decodeClientFrame(encodeVoteFrame('v'.repeat(MAX_VARIANT_ID_CHARS + 1), true))).toBeNull();
    // Multi-byte ids can pass the character cap yet exceed the frame cap.
    const wide = encodeVoteFrame('é'.repeat(MAX_VARIANT_ID_CHARS), true);
    expect(wide.byteLength).toBeGreaterThan(MAX_VOTE_FRAME_BYTES);
    expect(decodeClientFrame(wide)).toBeNull();
  });
});

describe('votes frames (server → client)', () => {
  it('round-trips voting mode, tallies and the receiver\'s own votes', () => {
    const message = { enabled: true, tallies: { main: 3, var_0a1b2c3d4e5f: 1200 }, mine: ['var_0a1b2c3d4e5f'] };
    const bytes = encodeVotesFrame(message);
    expect(peekFrameHeader(bytes)).toEqual({ type: FRAME_VOTE_TALLY });
    expect(decodeServerFrame(bytes)).toEqual({ type: 'votes', ...message });
    expect(decodeServerFrame(encodeVotesFrame({ enabled: false, tallies: {}, mine: [] }))).toEqual({
      type: 'votes',
      enabled: false,
      tallies: {},
      mine: [],
    });
  });

  it('is compact and omits zero tallies', () => {
    const bytes = encodeVotesFrame({ enabled: true, tallies: { main: 0, var_a: 2 }, mine: [] });
    expect(decodeServerFrame(bytes)).toEqual({ type: 'votes', enabled: true, tallies: { var_a: 2 }, mine: [] });
    expect(encodeVotesFrame({ enabled: false, tallies: {}, mine: [] }).byteLength).toBe(4);
  });

  it('is never accepted from a client: tallies cannot be forged upstream', () => {
    expect(decodeClientFrame(encodeVotesFrame({ enabled: true, tallies: { main: 99 }, mine: ['main'] }))).toBeNull();
  });

  it('ignores trailing data from a later protocol revision, and unknown flag bits', () => {
    const bytes = encodeVotesFrame({ enabled: true, tallies: { main: 1 }, mine: ['main'] });
    const extended = new Uint8Array([...bytes, 7, 7, 7]);
    extended[1] = (extended[1] ?? 0) | 0b1000;
    expect(decodeServerFrame(extended)).toEqual({ type: 'votes', enabled: true, tallies: { main: 1 }, mine: ['main'] });
  });

  it('rejects truncated frames and keeps hostile ids off the prototype', () => {
    const bytes = encodeVotesFrame({ enabled: true, tallies: { main: 1 }, mine: ['main'] });
    for (let cut = 1; cut < bytes.length; cut++) {
      expect(decodeServerFrame(bytes.subarray(0, cut)), `cut at ${cut}`).toBeNull();
    }
    const hostile = decodeServerFrame(
      encodeVotesFrame({ enabled: true, tallies: JSON.parse('{"__proto__":5}') as Record<string, number>, mine: [] })
    );
    expect(hostile?.type).toBe('votes');
    if (hostile?.type !== 'votes') return;
    expect(Object.getPrototypeOf(hostile.tallies)).toBe(Object.prototype);
    expect(Object.keys(hostile.tallies)).toEqual(['__proto__']);
  });

  it('leaves the frames a pre-voting client reads untouched (it drops type 4 as unknown)', () => {
    // A Phase 1/2 decoder returns null for any frame type it does not know, so the new frame is
    // invisible to it; the existing frame layouts are byte-for-byte what they were.
    expect(Array.from(encodeControlFrame({ kind: 'room-state', locked: true, isOwner: false }))).toEqual([FRAME_CONTROL, 6, 1]);
    expect(Array.from(encodeControlFrame({ kind: 'hello', connId: 5, role: 'view', peers: [] }))).toEqual([FRAME_CONTROL, 0, 5, 1, 0, 0]);
  });
});
