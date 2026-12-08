import { describe, expect, it, vi } from 'vitest';
import { getRoomRoots, roomDocToJson, ROOM_META_DEFAULTS } from '../../shared/roomDoc';
import { fetchLiveblocksStorage, type LiveblocksFetchResult } from './liveblocksBridge';
import { PersistedRoomDoc, RoomPersistence } from './persistence';
import {
  initializeFromLiveblocks,
  initializeNewRoom,
  initializeViaBridge,
  isRoomInitialized,
  META_MIGRATED,
} from './roomInit';
import { MemoryRoomStorage } from './testStorage';

const STORAGE = {
  title: 'Legacy',
  waypointOrder: ['wp_a'],
  waypointsById: { wp_a: { id: 'wp_a', lng: 1, lat: 2, modeFromPrev: 'trail' } },
};

function freshRoom() {
  const storage = new MemoryRoomStorage();
  const room = new PersistedRoomDoc(new RoomPersistence(storage));
  const reload = () => new PersistedRoomDoc(new RoomPersistence(storage));
  return { storage, room, reload };
}

const rows = (storage: MemoryRoomStorage) =>
  storage.count('doc_updates') + storage.count('doc_snapshots') + storage.count('room_meta');

describe('room initialisation', () => {
  it('a new room gets the defaults and survives a reload', () => {
    const { room, reload } = freshRoom();
    expect(isRoomInitialized(room)).toBe(false);
    initializeNewRoom(room, 'abcd-efgh');
    const woken = reload();
    expect(isRoomInitialized(woken)).toBe(true);
    expect(roomDocToJson(woken.doc)).toMatchObject(ROOM_META_DEFAULTS);
    expect(woken.persistence.getMeta(META_MIGRATED)).toBeNull();
    expect(woken.persistence.getMeta('room_id')).toBe('abcd-efgh');
  });

  it('import seeds once and refuses a second time without touching the document', () => {
    const { room, reload } = freshRoom();
    expect(initializeFromLiveblocks(room, 'abcd', STORAGE)).toBe(true);
    getRoomRoots(room.doc).meta.set('title', 'Edited after cutover');
    expect(initializeFromLiveblocks(room, 'abcd', { ...STORAGE, title: 'Clobber' })).toBe(false);
    const woken = reload();
    expect(roomDocToJson(woken.doc).title).toBe('Edited after cutover');
    expect(woken.persistence.getMeta(META_MIGRATED)).toBe('1');
  });

  it('import refuses a room a user already created', () => {
    const { room } = freshRoom();
    initializeNewRoom(room, 'abcd');
    expect(initializeFromLiveblocks(room, 'abcd', STORAGE)).toBe(false);
    expect(roomDocToJson(room.doc).title).toBe('Untitled Course');
  });

  it('a bad import payload throws before anything is written', () => {
    const { room, storage } = freshRoom();
    expect(() => initializeFromLiveblocks(room, 'abcd', [1, 2])).toThrow();
    expect(rows(storage)).toBe(0);
    expect(isRoomInitialized(room)).toBe(false);
  });
});

describe('lazy bridge decision', () => {
  const via = (room: PersistedRoomDoc, result: LiveblocksFetchResult) => {
    const fetchStorage = vi.fn(async () => result);
    return { fetchStorage, outcome: initializeViaBridge(room, 'abcd', fetchStorage) };
  };

  it('404 → new room with defaults', async () => {
    const { room } = freshRoom();
    expect((await via(room, { status: 'missing' }).outcome).initialized).toBe(true);
    expect(roomDocToJson(room.doc).title).toBe('Untitled Course');
    expect(room.persistence.getMeta(META_MIGRATED)).toBeNull();
  });

  it('found → imported and marked migrated', async () => {
    const { room } = freshRoom();
    expect((await via(room, { status: 'found', storage: STORAGE }).outcome).initialized).toBe(true);
    expect(roomDocToJson(room.doc).title).toBe('Legacy');
    expect(room.persistence.getMeta(META_MIGRATED)).toBe('1');
  });

  it('any other failure → not initialised and nothing written, so a later import still works', async () => {
    const { room, storage } = freshRoom();
    const outcome = await via(room, { status: 'error', detail: 'Liveblocks responded 503' }).outcome;
    expect(outcome).toEqual({ initialized: false, detail: 'Liveblocks responded 503' });
    expect(isRoomInitialized(room)).toBe(false);
    expect(rows(storage)).toBe(0);
    expect(initializeFromLiveblocks(room, 'abcd', STORAGE)).toBe(true);
  });

  it('unconvertible storage → not initialised', async () => {
    const { room } = freshRoom();
    const outcome = await via(room, { status: 'found', storage: 'nope' }).outcome;
    expect(outcome.initialized).toBe(false);
    expect(isRoomInitialized(room)).toBe(false);
  });

  it('never fetches for an initialised room', async () => {
    const { room } = freshRoom();
    initializeNewRoom(room, 'abcd');
    const { fetchStorage, outcome } = via(room, { status: 'found', storage: STORAGE });
    expect((await outcome).initialized).toBe(true);
    expect(fetchStorage).not.toHaveBeenCalled();
    expect(roomDocToJson(room.doc).title).toBe('Untitled Course');
  });
});

describe('fetchLiveblocksStorage', () => {
  const respond = (status: number, body: unknown) =>
    vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));

  it('requests the url-encoded room with format=json and the bearer secret', async () => {
    const fetchImpl = respond(200, STORAGE);
    const result = await fetchLiveblocksStorage('abcd-efgh', 'sk_test', undefined, fetchImpl as never);
    expect(result).toEqual({ status: 'found', storage: STORAGE });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.liveblocks.io/v2/rooms/wayline%3Aabcd-efgh/storage?format=json');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk_test');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('maps only 404 to missing', async () => {
    expect(await fetchLiveblocksStorage('abcd', 'k', undefined, respond(404, {}) as never)).toEqual({ status: 'missing' });
    for (const status of [401, 403, 429, 500, 503]) {
      const result = await fetchLiveblocksStorage('abcd', 'k', undefined, respond(status, {}) as never);
      expect(result.status).toBe('error');
    }
  });

  it('treats malformed or non-object bodies as errors', async () => {
    expect((await fetchLiveblocksStorage('abcd', 'k', undefined, respond(200, '<html>') as never)).status).toBe('error');
    expect((await fetchLiveblocksStorage('abcd', 'k', undefined, respond(200, [1]) as never)).status).toBe('error');
    expect((await fetchLiveblocksStorage('abcd', 'k', undefined, respond(200, 'null') as never)).status).toBe('error');
  });

  it('times out instead of hanging, and never throws', async () => {
    const hang = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })
    );
    const started = Date.now();
    const result = await fetchLiveblocksStorage('abcd', 'k', undefined, hang as never, 50);
    expect(result.status).toBe('error');
    expect(Date.now() - started).toBeLessThan(2000);

    const boom = vi.fn(async () => {
      throw new TypeError('network down');
    });
    expect((await fetchLiveblocksStorage('abcd', 'k', undefined, boom as never)).status).toBe('error');
  });
});
