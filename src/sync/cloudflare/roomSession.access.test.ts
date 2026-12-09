import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  decodeClientFrame,
  encodeControlFrame,
  encodeSyncFrame,
  encodeVotesFrame,
  ERROR_READ_ONLY,
  ERROR_VOTE_RATE_LIMITED,
  SYNC_STEP1,
  SYNC_STEP2,
  SYNC_UPDATE,
  type RoomRole,
} from '../../../shared/protocol';
import { createRoomSession } from './roomSession';
import type { RoomSocketOptions, SocketLike } from './roomSocketProvider';

type TestSocket = SocketLike & { sent: (string | Uint8Array)[]; url: string };

function makeSocket(url: string): TestSocket {
  return {
    url,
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
}

function connect(
  hello: { role: RoomRole; locked?: boolean; isOwner?: boolean },
  options: { viewByChoice?: boolean; url?: RoomSocketOptions['url'] } = {}
) {
  const sockets: TestSocket[] = [];
  const session = createRoomSession(
    options.url ?? 'ws://test',
    { userId: 'usr_me', name: 'Me', color: '#E11D48' },
    {
      createSocket: (url) => {
        const socket = makeSocket(url);
        sockets.push(socket);
        return socket;
      },
      backoffBaseMs: 1,
      backoffMaxMs: 1,
    },
    options.viewByChoice
  );
  const receive = (bytes: Uint8Array) => sockets[sockets.length - 1]!.onmessage?.({ data: new Uint8Array(bytes).buffer });
  const accept = () => {
    sockets[sockets.length - 1]!.onopen?.();
    receive(encodeControlFrame({ kind: 'hello', connId: 1, peers: [], ...hello }));
    receive(encodeSyncFrame(SYNC_STEP2, Y.encodeStateAsUpdate(new Y.Doc())));
  };
  const writes = () =>
    sockets[sockets.length - 1]!.sent
      .filter((d): d is Uint8Array => typeof d !== 'string')
      .map((d) => decodeClientFrame(d))
      .filter((f) => f?.type === 'sync' && (f.subType === SYNC_UPDATE || f.subType === SYNC_STEP2));
  return { session, sockets, receive, accept, writes };
}

describe('room session access state', () => {
  it('takes role, lock and ownership from hello', () => {
    const { session, accept } = connect({ role: 'view', locked: true, isOwner: false });
    accept();
    expect(session.getStatus()).toMatchObject({ role: 'view', locked: true, isOwner: false, stale: false });
    session.destroy();

    const owner = connect({ role: 'edit', locked: true, isOwner: true });
    owner.accept();
    expect(owner.session.getStatus()).toMatchObject({ role: 'edit', locked: true, isOwner: true });
    owner.session.destroy();
  });

  it('follows a live lock: role-changed and room-state update the status and notify once each', () => {
    const { session, accept, receive } = connect({ role: 'edit' });
    accept();
    let notifications = 0;
    session.subscribeStatus(() => notifications++);

    receive(encodeControlFrame({ kind: 'role-changed', role: 'view' }));
    receive(encodeControlFrame({ kind: 'room-state', locked: true, isOwner: false }));
    expect(session.getStatus()).toMatchObject({ role: 'view', locked: true });
    expect(notifications).toBe(2);

    // Repeating the same state is not a change.
    receive(encodeControlFrame({ kind: 'room-state', locked: true, isOwner: false }));
    expect(notifications).toBe(2);

    receive(encodeControlFrame({ kind: 'role-changed', role: 'edit' }));
    receive(encodeControlFrame({ kind: 'room-state', locked: false, isOwner: false }));
    expect(session.getStatus()).toMatchObject({ role: 'edit', locked: false });
    session.destroy();
  });

  it('a downgraded session stops sending document writes; an upgraded one resumes and answers SyncStep1', () => {
    const { session, accept, receive, writes, sockets } = connect({ role: 'edit' });
    accept();
    session.controller.setTitle('as editor');
    expect(writes()).toHaveLength(1);

    receive(encodeControlFrame({ kind: 'role-changed', role: 'view' }));
    session.controller.setTitle('as viewer');
    expect(writes()).toHaveLength(1);

    receive(encodeControlFrame({ kind: 'role-changed', role: 'edit' }));
    receive(encodeSyncFrame(SYNC_STEP1, Y.encodeStateVector(new Y.Doc())));
    const after = writes();
    expect(after).toHaveLength(2);
    expect(after[1]).toMatchObject({ subType: SYNC_STEP2 });
    expect(sockets).toHaveLength(1);
    session.destroy();
  });

  it('a refused write marks the session stale so the shell can replace it', () => {
    const { session, accept, receive } = connect({ role: 'edit' });
    accept();
    expect(session.getStatus().stale).toBe(false);
    receive(encodeControlFrame({ kind: 'error', code: ERROR_READ_ONLY, message: 'view-only', retryable: false }));
    expect(session.getStatus()).toMatchObject({ stale: true, fatalError: null });
    session.destroy();
  });

  it('view by choice stays view whatever the server grants', () => {
    const { session, accept, receive } = connect({ role: 'edit', isOwner: true }, { viewByChoice: true });
    expect(session.getStatus().role).toBe('view');
    accept();
    expect(session.getStatus()).toMatchObject({ role: 'view', isOwner: true });
    receive(encodeControlFrame({ kind: 'role-changed', role: 'edit' }));
    expect(session.getStatus().role).toBe('view');
    session.destroy();
  });

  it('asks for a fresh URL (ticket) on every connection attempt', async () => {
    let issued = 0;
    const { session, sockets, accept } = connect({ role: 'edit' }, { url: async () => `ws://test/?ticket=t${++issued}` });
    expect(sockets).toHaveLength(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(sockets.map((s) => s.url)).toEqual(['ws://test/?ticket=t1']);
    accept();
    sockets[0]!.onclose?.({ code: 1006, reason: '' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sockets.map((s) => s.url)).toEqual(['ws://test/?ticket=t1', 'ws://test/?ticket=t2']);
    session.destroy();
  });

  it('retries when the ticket request fails, and never opens a socket after destroy', async () => {
    let calls = 0;
    const { session, sockets } = connect(
      { role: 'edit' },
      {
        url: async () => {
          calls += 1;
          if (calls === 1) throw new Error('offline');
          return 'ws://test/?ticket=ok';
        },
      }
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(2);
    expect(sockets).toHaveLength(1);
    session.destroy();

    let release: (url: string) => void = () => {};
    const slow = connect({ role: 'edit' }, { url: () => new Promise<string>((resolve) => (release = resolve)) });
    slow.session.destroy();
    release('ws://test/?ticket=late');
    await Promise.resolve();
    await Promise.resolve();
    expect(slow.sockets).toHaveLength(0);
  });
});

describe('room session voting', () => {
  const votesSent = (sockets: { sent: (string | Uint8Array)[] }[]) =>
    sockets[sockets.length - 1]!.sent
      .filter((d): d is Uint8Array => typeof d !== 'string')
      .map((d) => decodeClientFrame(d))
      .filter((f) => f?.type === 'vote');

  it('is unsupported until the server sends a votes frame (an older server never does)', async () => {
    const { session, accept, sockets } = connect({ role: 'edit' });
    accept();
    expect(session.voting.getSnapshot()).toEqual({ supported: false, enabled: false, tallies: {}, mine: [] });
    expect(await session.castVote('main', true)).toMatchObject({ ok: false, code: 'unsupported' });
    expect(votesSent(sockets)).toEqual([]);
  });

  it('a view-role session can vote, and still sends no document writes', async () => {
    const { session, accept, receive, sockets, writes } = connect({ role: 'view', locked: true });
    accept();
    receive(encodeVotesFrame({ enabled: true, tallies: { main: 1 }, mine: [] }));
    expect(session.getStatus().role).toBe('view');
    expect(session.voting.getSnapshot()).toEqual({ supported: true, enabled: true, tallies: { main: 1 }, mine: [] });

    const outcome = session.castVote('main', true);
    expect(votesSent(sockets)).toEqual([{ type: 'vote', variantId: 'main', on: true }]);
    expect(session.voting.getSnapshot()).toMatchObject({ tallies: { main: 2 }, mine: ['main'] });
    receive(encodeVotesFrame({ enabled: true, tallies: { main: 2 }, mine: ['main'] }));
    expect(await outcome).toEqual({ ok: true });

    session.controller.setTitle('Viewer tries to write');
    expect(writes()).toEqual([]);
  });

  it('a refused vote is undone and does not mark the session stale', async () => {
    const { session, accept, receive } = connect({ role: 'edit' });
    accept();
    receive(encodeVotesFrame({ enabled: true, tallies: {}, mine: [] }));
    const outcome = session.castVote('main', true);
    receive(encodeControlFrame({ kind: 'error', code: ERROR_VOTE_RATE_LIMITED, message: 'Too fast', retryable: true }));
    receive(encodeVotesFrame({ enabled: true, tallies: {}, mine: [] }));
    expect(await outcome).toEqual({ ok: false, code: 'rate_limited', message: 'Too fast' });
    expect(session.voting.getSnapshot().mine).toEqual([]);
    expect(session.getStatus()).toMatchObject({ stale: false, fatalError: null });
  });

  it('votes never touch the presence store or the session status (no renders from vote traffic there, none from cursors here)', () => {
    const { session, accept, receive } = connect({ role: 'edit' });
    accept();
    let presenceNotifications = 0;
    let statusNotifications = 0;
    let votingNotifications = 0;
    session.presenceStore.subscribe(() => (presenceNotifications += 1));
    session.subscribeStatus(() => (statusNotifications += 1));
    session.voting.subscribe(() => (votingNotifications += 1));

    receive(encodeVotesFrame({ enabled: true, tallies: { main: 1 }, mine: [] }));
    expect([presenceNotifications, statusNotifications, votingNotifications]).toEqual([0, 0, 1]);

    const before = session.voting.getSnapshot();
    for (let i = 0; i < 50; i++) session.updatePresence({ cursor: { lng: i, lat: i } });
    expect(votingNotifications).toBe(1);
    expect(session.voting.getSnapshot()).toBe(before);
    expect(statusNotifications).toBe(0);
  });
});
