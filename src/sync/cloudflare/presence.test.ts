import { describe, expect, it } from 'vitest';
import type { UserPresence } from '../../types/route';
import { createRoomSession } from './roomSession';
import { buildInitialPresence, parseRemotePresence } from './presence';
import {
  encodeControlFrame,
  encodePresenceRelayFrame,
  encodeSyncFrame,
  SYNC_STEP2,
} from '../../../shared/protocol';
import * as Y from 'yjs';
import type { SocketLike } from './roomSocketProvider';

const FULL: UserPresence = {
  userId: 'usr_1',
  name: 'Zoë',
  color: '#16A34A',
  avatar: `${'ab'.repeat(16)}/0123456789abcdef`,
  cursor: { lng: 115.8, lat: -31.9 },
  viewport: { lng: 115.8, lat: -31.9, zoom: 12, bearing: 0, pitch: 0 },
  activeTool: 'select',
  activeVariantId: 'var_1',
  draggingWaypointId: 'wp_1',
  draggingCoord: { lng: 1, lat: 2 },
};

describe('parseRemotePresence', () => {
  it('round-trips a well-formed presence', () => {
    expect(parseRemotePresence(JSON.stringify(FULL))).toEqual(FULL);
  });

  it('sanitises hostile or sloppy fields', () => {
    expect(
      parseRemotePresence(
        JSON.stringify({
          userId: 'u'.repeat(500),
          name: `  ${'n'.repeat(100)}  `,
          color: 'javascript:alert(1)',
          avatar: 'https://tracker.example/pixel.gif',
          cursor: { lng: 'x', lat: 1 },
          viewport: { lng: 1, lat: 2 },
          activeTool: 'nuke',
          activeVariantId: '',
          draggingWaypointId: 7,
          draggingCoord: [1, 2],
          extra: 'ignored',
        })
      )
    ).toEqual({
      userId: 'u'.repeat(64),
      name: 'n'.repeat(32),
      color: '#2563EB',
      avatar: null,
      cursor: null,
      viewport: null,
      activeTool: 'draw',
      activeVariantId: 'main',
      draggingWaypointId: null,
      draggingCoord: null,
    });
  });

  it('keeps only a well-formed photo ref, never a URL or path from a peer', () => {
    const withAvatar = (avatar: unknown) => parseRemotePresence(JSON.stringify({ ...FULL, avatar }))?.avatar;
    expect(withAvatar(FULL.avatar)).toBe(FULL.avatar);
    for (const bad of [
      undefined,
      null,
      '',
      '/api/avatar/x',
      `../${FULL.avatar}`,
      `${FULL.avatar}?x=1`,
      `//evil.example/${FULL.avatar}`,
      'data:image/svg+xml,<svg/>',
      { ref: FULL.avatar },
    ]) {
      expect(withAvatar(bad)).toBeNull();
    }
  });

  it('carries the profile photo into the first presence', () => {
    const profile = { userId: 'usr_1', name: 'Zoë', color: '#16A34A' };
    expect(buildInitialPresence(profile).avatar).toBeNull();
    expect(buildInitialPresence({ ...profile, avatar: FULL.avatar! }).avatar).toBe(FULL.avatar);
    expect(buildInitialPresence({ ...profile, avatar: 'https://evil.example/a.png' }).avatar).toBeNull();
  });

  it('rejects unusable payloads', () => {
    for (const bad of ['', 'not json', 'null', '[]', '42', '{"name":"x"}', '{"userId":1,"name":"x"}']) {
      expect(parseRemotePresence(bad)).toBeNull();
    }
  });
});

describe('room session presence wiring', () => {
  function connect() {
    let socket: (SocketLike & { sent: (string | Uint8Array)[] }) | null = null;
    const session = createRoomSession('ws://test', { userId: 'usr_me', name: 'Me', color: '#E11D48' }, {
      createSocket: () => {
        socket = {
          binaryType: '',
          readyState: 1,
          onopen: null,
          onclose: null,
          onerror: null,
          onmessage: null,
          sent: [],
          send(data) {
            this.sent.push(data);
          },
          close() {},
        };
        return socket;
      },
    });
    const s = socket!;
    const receive = (bytes: Uint8Array) => s.onmessage?.({ data: new Uint8Array(bytes).buffer });
    s.onopen?.();
    receive(encodeControlFrame({ kind: 'hello', connId: 1, role: 'edit', peers: [] }));
    receive(encodeSyncFrame(SYNC_STEP2, Y.encodeStateAsUpdate(new Y.Doc())));
    return { session, socket: s, receive };
  }

  const peer = (connId: number, presence: Partial<UserPresence>) =>
    encodePresenceRelayFrame(connId, new TextEncoder().encode(JSON.stringify({ ...FULL, ...presence })));

  it('starts from the profile and reports sync status', () => {
    const { session } = connect();
    expect(session.presenceStore.getSelf()).toEqual(
      buildInitialPresence({ userId: 'usr_me', name: 'Me', color: '#E11D48' })
    );
    expect(session.getStatus()).toEqual({
      connectionState: 'connected',
      synced: true,
      role: 'edit',
      locked: false,
      isOwner: false,
      stale: false,
      fatalError: null,
    });
    session.destroy();
  });

  it('feeds peers into the presence store without touching status or document subscribers', () => {
    const { session, receive } = connect();
    let statusNotifications = 0;
    let docNotifications = 0;
    let presenceNotifications = 0;
    session.subscribeStatus(() => statusNotifications++);
    session.controller.subscribe(() => docNotifications++);
    session.presenceStore.subscribe(() => presenceNotifications++);

    receive(peer(5, { name: 'Sam' }));
    receive(peer(6, { name: 'Ana' }));
    for (let i = 0; i < 200; i++) receive(peer(5, { name: 'Sam', cursor: { lng: i, lat: i } }));
    for (let i = 0; i < 200; i++) session.updatePresence({ cursor: { lng: i, lat: i } });

    expect(presenceNotifications).toBe(402);
    expect(statusNotifications).toBe(0);
    expect(docNotifications).toBe(0);

    const others = session.presenceStore.getOthers();
    expect(others.map((o) => [o.connectionId, o.presence.name, o.isSelf])).toEqual([
      [5, 'Sam', false],
      [6, 'Ana', false],
    ]);
    expect(others[0]!.presence.cursor).toEqual({ lng: 199, lat: 199 });

    // An unchanged peer keeps its object identity when someone else moves.
    const ana = others[1];
    receive(peer(5, { name: 'Sam', cursor: null }));
    expect(session.presenceStore.getOthers()[1]).toBe(ana);
    session.destroy();
  });

  it('drops garbage presence, removes peers on leave, and clears them on reconnect hello', () => {
    const { session, receive } = connect();
    receive(peer(5, { name: 'Sam' }));
    receive(encodePresenceRelayFrame(9, new TextEncoder().encode('{"oops":')));
    expect(session.presenceStore.getOthers()).toHaveLength(1);

    receive(encodeControlFrame({ kind: 'peer-leave', connId: 5 }));
    expect(session.presenceStore.getOthers()).toEqual([]);

    receive(peer(5, { name: 'Sam' }));
    receive(encodeControlFrame({ kind: 'hello', connId: 2, role: 'view', peers: [] }));
    expect(session.presenceStore.getOthers()).toEqual([]);
    expect(session.getStatus().role).toBe('view');
    session.destroy();
  });

  it('normalises local presence patches', () => {
    const { session } = connect();
    session.updatePresence({ color: 'nope', activeVariantId: '' });
    expect(session.presenceStore.getSelf()).toMatchObject({ color: '#2563EB', activeVariantId: 'main' });
    session.destroy();
  });
});
