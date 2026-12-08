import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  decodeClientFrame,
  encodeControlFrame,
  encodePresenceRelayFrame,
  encodeSyncFrame,
  MAX_FRAME_BYTES,
  SYNC_STEP1,
  SYNC_STEP2,
  SYNC_UPDATE,
  type ClientFrame,
} from '../../../shared/protocol';
import {
  reconnectDelay,
  RoomSocketProvider,
  type RoomSocketError,
  type RoomSocketOptions,
  type SocketLike,
} from './roomSocketProvider';

class FakeSocket implements SocketLike {
  binaryType = '';
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  sent: (string | Uint8Array)[] = [];
  closedWith: number | undefined;

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code?: number): void {
    this.closedWith = code;
    this.serverClose(code ?? 1000);
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  serverClose(code = 1006): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason: '' });
  }

  receive(bytes: Uint8Array): void {
    const copy = new Uint8Array(bytes);
    this.onmessage?.({ data: copy.buffer });
  }

  frames(): ClientFrame[] {
    const out: ClientFrame[] = [];
    for (const data of this.sent) {
      if (typeof data === 'string') continue;
      const frame = decodeClientFrame(data);
      if (frame) out.push(frame);
    }
    return out;
  }

  syncFrames(subType: number) {
    return this.frames().filter((f) => f.type === 'sync' && f.subType === subType);
  }

  presenceFrames(): string[] {
    return this.frames()
      .filter((f) => f.type === 'presence')
      .map((f) => new TextDecoder().decode(f.payload));
  }
}

function harness(overrides: Partial<RoomSocketOptions> = {}) {
  const doc = new Y.Doc();
  const sockets: FakeSocket[] = [];
  const events: string[] = [];
  const errors: RoomSocketError[] = [];
  let presence = { name: 'Zoë', n: 0 };
  const provider = new RoomSocketProvider({
    url: 'ws://test/api/rooms/abcd/ws',
    doc,
    getPresenceJson: () => JSON.stringify(presence),
    onStatus: (s) => events.push(`status:${s}`),
    onSynced: () => events.push('synced'),
    onHello: (connId, role, peers) => events.push(`hello:${connId}:${role}:${peers.join(',')}`),
    onPresence: (connId, json) => events.push(`presence:${connId}:${json}`),
    onPeerLeave: (connId) => events.push(`leave:${connId}`),
    onPeersLost: () => events.push('peers-lost'),
    onRole: (role) => events.push(`role:${role}`),
    onError: (e) => errors.push(e),
    createSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    random: () => 1,
    ...overrides,
  });
  const serverDoc = new Y.Doc();
  serverDoc.getMap('meta').set('title', 'Server title');
  /** Plays the server side of the connect handshake on the newest socket. */
  const accept = (role: 'edit' | 'view' = 'edit', peers: number[] = []) => {
    const socket = sockets[sockets.length - 1]!;
    socket.open();
    socket.receive(encodeControlFrame({ kind: 'hello', connId: 7, role, peers }));
    if (role === 'edit') socket.receive(encodeSyncFrame(SYNC_STEP1, Y.encodeStateVector(serverDoc)));
    socket.receive(encodeSyncFrame(SYNC_STEP2, Y.encodeStateAsUpdate(serverDoc)));
    return socket;
  };
  return {
    doc,
    provider,
    sockets,
    events,
    errors,
    serverDoc,
    accept,
    setPresence: (n: number) => {
      presence = { ...presence, n };
      provider.notifyPresenceChanged();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('reconnectDelay', () => {
  it('grows exponentially, is capped, and jitters within the upper half', () => {
    expect(reconnectDelay(0, 500, 15_000, () => 1)).toBe(500);
    expect(reconnectDelay(1, 500, 15_000, () => 1)).toBe(1000);
    expect(reconnectDelay(3, 500, 15_000, () => 1)).toBe(4000);
    expect(reconnectDelay(10, 500, 15_000, () => 1)).toBe(15_000);
    expect(reconnectDelay(1000, 500, 15_000, () => 1)).toBe(15_000);
    expect(reconnectDelay(3, 500, 15_000, () => 0)).toBe(2000);
    expect(reconnectDelay(3, 500, 15_000, () => 0.5)).toBe(3000);
  });
});

describe('RoomSocketProvider handshake', () => {
  it('sends SyncStep1 on open, applies the server state, and reports connected + synced once', () => {
    const h = harness();
    const socket = h.sockets[0]!;
    expect(socket.binaryType).toBe('arraybuffer');
    expect(socket.sent).toEqual([]);

    h.accept();
    expect(socket.syncFrames(SYNC_STEP1)).toHaveLength(1);
    expect(h.doc.getMap('meta').get('title')).toBe('Server title');
    expect(h.events).toEqual(['hello:7:edit:', 'status:connected', 'synced']);
  });

  it('answers the server SyncStep1 with exactly the edits the server is missing', () => {
    const h = harness();
    h.doc.getMap('meta').set('sport', 'bike'); // made before the socket opened
    const socket = h.accept();
    const replies = socket.syncFrames(SYNC_STEP2);
    expect(replies).toHaveLength(1);
    Y.applyUpdate(h.serverDoc, (replies[0] as { payload: Uint8Array }).payload);
    expect(h.serverDoc.getMap('meta').toJSON()).toEqual({ title: 'Server title', sport: 'bike' });
  });

  it('sends local edits as Update frames but never echoes remote ones', () => {
    const h = harness();
    const socket = h.accept();
    const before = socket.syncFrames(SYNC_UPDATE).length;

    h.doc.getMap('meta').set('title', 'Mine');
    expect(socket.syncFrames(SYNC_UPDATE)).toHaveLength(before + 1);

    const remote = new Y.Doc();
    remote.getMap('comments').set('c', { id: 'c' });
    socket.receive(encodeSyncFrame(SYNC_UPDATE, Y.encodeStateAsUpdate(remote)));
    expect(h.doc.getMap('comments').has('c')).toBe(true);
    expect(socket.syncFrames(SYNC_UPDATE)).toHaveLength(before + 1);
  });

  it('a view connection applies updates but sends none', () => {
    const h = harness();
    const socket = h.accept('view');
    expect(h.provider.getRole()).toBe('view');
    h.doc.getMap('meta').set('title', 'Local only');
    expect(socket.syncFrames(SYNC_UPDATE)).toEqual([]);
    expect(socket.syncFrames(SYNC_STEP2)).toEqual([]);
  });

  it('reports role changes and server errors', () => {
    const h = harness();
    const socket = h.accept();
    socket.receive(encodeControlFrame({ kind: 'role-changed', role: 'view' }));
    socket.receive(encodeControlFrame({ kind: 'error', code: 'read_only', message: 'no', retryable: false }));
    expect(h.events).toContain('role:view');
    expect(h.provider.getRole()).toBe('view');
    expect(h.errors).toEqual([{ code: 'read_only', message: 'no', retryable: false }]);
  });

  it('refuses to send a single update larger than the frame cap', () => {
    const h = harness();
    const socket = h.accept();
    const before = socket.sent.length;
    h.doc.getMap('segmentCache').set('huge', 'x'.repeat(MAX_FRAME_BYTES + 10));
    expect(socket.sent).toHaveLength(before);
    expect(h.errors[0]).toMatchObject({ code: 'frame_too_large', retryable: true });
  });
});

describe('RoomSocketProvider reconnect', () => {
  it('backs off exponentially, then resyncs in both directions', () => {
    const h = harness();
    h.accept();
    h.events.length = 0;

    h.sockets[0]!.serverClose(1006);
    expect(h.events).toEqual(['peers-lost', 'status:reconnecting']);
    h.doc.getMap('meta').set('sport', 'bike'); // offline edit
    h.serverDoc.getMap('meta').set('chaosMode', true); // meanwhile on the server

    vi.advanceTimersByTime(499);
    expect(h.sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(h.sockets).toHaveLength(2);

    // Second failure waits twice as long, third four times.
    h.sockets[1]!.serverClose(1006);
    vi.advanceTimersByTime(999);
    expect(h.sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(h.sockets).toHaveLength(3);
    h.sockets[2]!.serverClose(1006);
    vi.advanceTimersByTime(2000);
    expect(h.sockets).toHaveLength(4);

    const socket = h.accept();
    expect(h.doc.getMap('meta').get('chaosMode')).toBe(true);
    const reply = socket.syncFrames(SYNC_STEP2)[0] as { payload: Uint8Array };
    Y.applyUpdate(h.serverDoc, reply.payload);
    expect(h.serverDoc.getMap('meta').get('sport')).toBe('bike');
    expect(h.events.filter((e) => e === 'status:connected')).toHaveLength(1);
    expect(h.events).not.toContain('synced'); // only ever fired for the first sync

    // A successful sync resets the backoff.
    socket.serverClose(1006);
    vi.advanceTimersByTime(500);
    expect(h.sockets).toHaveLength(5);
  });

  it('stays "connecting" (not "reconnecting") until the first sync', () => {
    const h = harness();
    h.sockets[0]!.serverClose(1006);
    expect(h.events).toEqual(['peers-lost']);
    vi.advanceTimersByTime(500);
    h.accept();
    expect(h.events).toContain('status:connected');
    expect(h.events).not.toContain('status:reconnecting');
  });

  it('stops for good when the server closes with 1009 (frame too large)', () => {
    const h = harness();
    h.accept();
    h.sockets[0]!.serverClose(1009);
    vi.advanceTimersByTime(60_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.errors).toEqual([expect.objectContaining({ code: 'frame_too_large', retryable: false })]);
  });

  it('ignores events from a superseded socket and stops entirely on destroy', () => {
    const h = harness();
    h.accept();
    const first = h.sockets[0]!;
    first.serverClose(1006);
    vi.advanceTimersByTime(500);
    first.onmessage?.({ data: encodeControlFrame({ kind: 'peer-leave', connId: 1 }).buffer });
    expect(h.events).not.toContain('leave:1');

    h.provider.destroy();
    expect(h.sockets[1]!.closedWith).toBe(1000);
    h.doc.getMap('meta').set('title', 'after destroy');
    vi.advanceTimersByTime(60_000);
    expect(h.sockets).toHaveLength(2);
  });

  it('pings on an interval and drops a silent connection', () => {
    const h = harness({ keepaliveMs: 1000 });
    const socket = h.accept();
    vi.advanceTimersByTime(1000);
    expect(socket.sent.filter((d) => d === 'ping')).toHaveLength(1);
    socket.onmessage?.({ data: 'pong' });
    vi.advanceTimersByTime(7000);
    expect(socket.closedWith).toBeUndefined();
    vi.advanceTimersByTime(1000);
    expect(socket.closedWith).toBe(4000);
    expect(h.events).toContain('status:reconnecting');
  });
});

describe('RoomSocketProvider presence', () => {
  it('announces on hello and on presence-request, immediately', () => {
    const h = harness();
    const socket = h.accept();
    expect(socket.presenceFrames()).toEqual(['{"name":"Zoë","n":0}']);
    socket.receive(encodeControlFrame({ kind: 'presence-request' }));
    expect(socket.presenceFrames()).toHaveLength(2);
  });

  it('throttles a burst to one leading and one trailing send per 32 ms, carrying the latest value', () => {
    const h = harness();
    const socket = h.accept();
    vi.advanceTimersByTime(100);
    const base = socket.presenceFrames().length;

    for (let n = 1; n <= 50; n++) h.setPresence(n);
    expect(socket.presenceFrames()).toHaveLength(base + 1);
    expect(JSON.parse(socket.presenceFrames().at(-1)!).n).toBe(1);

    vi.advanceTimersByTime(31);
    expect(socket.presenceFrames()).toHaveLength(base + 1);
    vi.advanceTimersByTime(1);
    expect(socket.presenceFrames()).toHaveLength(base + 2);
    expect(JSON.parse(socket.presenceFrames().at(-1)!).n).toBe(50);

    vi.advanceTimersByTime(1000);
    expect(socket.presenceFrames()).toHaveLength(base + 2);
  });

  it('sends ~30 frames for one second of continuous cursor movement', () => {
    const h = harness();
    const socket = h.accept();
    vi.advanceTimersByTime(100);
    const base = socket.presenceFrames().length;
    for (let ms = 0; ms < 1000; ms += 4) {
      h.setPresence(ms);
      vi.advanceTimersByTime(4);
    }
    const sent = socket.presenceFrames().length - base;
    expect(sent).toBeGreaterThanOrEqual(28);
    expect(sent).toBeLessThanOrEqual(33);
  });

  it('relays peer presence and leaves, and sends nothing while disconnected', () => {
    const h = harness();
    const socket = h.accept('edit', [3]);
    socket.receive(encodePresenceRelayFrame(3, new TextEncoder().encode('{"name":"Sam"}')));
    socket.receive(encodeControlFrame({ kind: 'peer-join', connId: 4 }));
    socket.receive(encodeControlFrame({ kind: 'peer-leave', connId: 3 }));
    expect(h.events).toContain('hello:7:edit:3');
    expect(h.events).toContain('presence:3:{"name":"Sam"}');
    expect(h.events).toContain('leave:3');

    socket.serverClose(1006);
    const count = socket.sent.length;
    h.setPresence(99);
    vi.advanceTimersByTime(100);
    expect(socket.sent).toHaveLength(count);
  });
});
