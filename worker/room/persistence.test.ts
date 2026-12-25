import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { getRoomRoots, roomDocToJson, seedRoomDefaults } from '../../shared/roomDoc';
import {
  chunkBytes,
  concatBytes,
  DEFAULT_LIMITS,
  PersistedRoomDoc,
  REPAIR_ORIGIN,
  RoomPersistence,
} from './persistence';
import { MemoryRoomStorage } from './testStorage';

function randomText(length: number): string {
  let out = '';
  while (out.length < length) out += Math.random().toString(36).slice(2);
  return out.slice(0, length);
}

describe('chunkBytes', () => {
  it('splits and reassembles exactly', () => {
    const bytes = Uint8Array.from({ length: 2500 }, (_, i) => i % 251);
    const chunks = chunkBytes(bytes, 1000);
    expect(chunks.map((c) => c.byteLength)).toEqual([1000, 1000, 500]);
    expect(concatBytes(chunks)).toEqual(bytes);
    expect(chunkBytes(bytes, 2500)).toHaveLength(1);
    expect(chunkBytes(new Uint8Array(0), 10)).toEqual([]);
    expect(() => chunkBytes(bytes, 0)).toThrow();
  });
});

describe('RoomPersistence', () => {
  it('uses the documented production limits', () => {
    expect(DEFAULT_LIMITS).toEqual({
      snapshotChunkBytes: 512 * 1024,
      compactAfterRows: 100,
      compactAfterBytes: 256 * 1024,
      maxDocBytes: 8 * 1024 * 1024,
    });
  });

  it('stores meta flags', () => {
    const p = new RoomPersistence(new MemoryRoomStorage());
    expect(p.getMeta('initialized')).toBeNull();
    p.setMeta('initialized', '1');
    p.setMeta('initialized', '1');
    expect(p.getMeta('initialized')).toBe('1');
  });

  it('reloads the same document from the update log (hibernation wake)', () => {
    const storage = new MemoryRoomStorage();
    const room = new PersistedRoomDoc(new RoomPersistence(storage));
    seedRoomDefaults(room.doc);
    getRoomRoots(room.doc).meta.set('title', 'Before sleep');
    expect(storage.count('doc_updates')).toBe(2);
    expect(storage.count('doc_snapshots')).toBe(0);

    const woken = new PersistedRoomDoc(new RoomPersistence(storage));
    expect(roomDocToJson(woken.doc)).toEqual(roomDocToJson(room.doc));
    expect(woken.persistence.getStats().logRows).toBe(2);
    // Hydration itself must not write anything back.
    expect(storage.count('doc_updates')).toBe(2);
  });

  it('compacts once the log passes 100 rows, keeping the document intact', () => {
    const storage = new MemoryRoomStorage();
    const room = new PersistedRoomDoc(new RoomPersistence(storage));
    const { meta } = getRoomRoots(room.doc);
    for (let i = 1; i <= 100; i++) meta.set('title', `t${i}`);
    expect(storage.count('doc_updates')).toBe(100);
    expect(storage.count('doc_snapshots')).toBe(0);

    meta.set('title', 't101');
    expect(storage.count('doc_updates')).toBe(0);
    expect(storage.count('doc_snapshots')).toBe(1);
    expect(room.persistence.getStats()).toMatchObject({ logRows: 0, logBytes: 0, snapshotChunks: 1 });

    meta.set('title', 'after');
    const woken = new PersistedRoomDoc(new RoomPersistence(storage));
    expect(getRoomRoots(woken.doc).meta.get('title')).toBe('after');
    expect(woken.persistence.getStats().logRows).toBe(1);
  });

  it('compacts once the log passes 256 KB', () => {
    const storage = new MemoryRoomStorage();
    const room = new PersistedRoomDoc(new RoomPersistence(storage));
    const { segmentCache } = getRoomRoots(room.doc);
    segmentCache.set('a', { encodedPath: randomText(200_000) } as never);
    expect(storage.count('doc_snapshots')).toBe(0);
    segmentCache.set('b', { encodedPath: randomText(100_000) } as never);
    expect(storage.count('doc_updates')).toBe(0);
    expect(storage.count('doc_snapshots')).toBe(1);
  });

  it('splits a large snapshot into rows of at most 512 KB and reassembles it', () => {
    const storage = new MemoryRoomStorage();
    const room = new PersistedRoomDoc(new RoomPersistence(storage));
    const { segmentCache } = getRoomRoots(room.doc);
    for (let i = 0; i < 6; i++) segmentCache.set(`seg${i}`, { encodedPath: randomText(250_000) } as never);
    room.persistence.compact(room.doc);

    const stats = room.persistence.getStats();
    expect(stats.snapshotBytes).toBeGreaterThan(1_500_000);
    expect(stats.snapshotChunks).toBe(Math.ceil(stats.snapshotBytes / (512 * 1024)));
    expect(storage.count('doc_snapshots')).toBe(stats.snapshotChunks);
    expect(storage.maxBlobBytes('doc_snapshots', 'state')).toBeLessThanOrEqual(512 * 1024);

    const woken = new PersistedRoomDoc(new RoomPersistence(storage));
    expect(roomDocToJson(woken.doc)).toEqual(roomDocToJson(room.doc));
    expect(woken.persistence.getStats().snapshotBytes).toBe(stats.snapshotBytes);
  });

  it('replaces stale chunks when a later snapshot is smaller', () => {
    const storage = new MemoryRoomStorage();
    const room = new PersistedRoomDoc(new RoomPersistence(storage, { snapshotChunkBytes: 1000 }));
    const { segmentCache } = getRoomRoots(room.doc);
    segmentCache.set('big', { encodedPath: randomText(10_000) } as never);
    room.persistence.compact(room.doc);
    const before = storage.count('doc_snapshots');
    expect(before).toBeGreaterThan(5);

    segmentCache.delete('big');
    room.persistence.compact(room.doc);
    expect(storage.count('doc_snapshots')).toBeLessThan(before);
    const woken = new PersistedRoomDoc(new RoomPersistence(storage));
    expect(getRoomRoots(woken.doc).segmentCache.size).toBe(0);
  });

  it('leaves snapshot and log untouched when the compaction transaction fails', () => {
    const storage = new MemoryRoomStorage();
    const room = new PersistedRoomDoc(new RoomPersistence(storage));
    getRoomRoots(room.doc).meta.set('title', 'one');
    room.persistence.compact(room.doc);
    getRoomRoots(room.doc).meta.set('title', 'two');

    storage.failNextTransaction = true;
    expect(() => room.persistence.compact(room.doc)).toThrow('injected');
    expect(storage.count('doc_snapshots')).toBe(1);
    expect(storage.count('doc_updates')).toBe(1);
    expect(room.persistence.getStats().logRows).toBe(1);

    const woken = new PersistedRoomDoc(new RoomPersistence(storage));
    expect(getRoomRoots(woken.doc).meta.get('title')).toBe('two');
  });
});

describe('PersistedRoomDoc.applyUpdate', () => {
  function updateFrom(mutate: (doc: Y.Doc) => void): Uint8Array {
    const doc = new Y.Doc();
    mutate(doc);
    return Y.encodeStateAsUpdate(doc);
  }

  it('persists, then notifies observers with the origin', () => {
    const storage = new MemoryRoomStorage();
    const room = new PersistedRoomDoc(new RoomPersistence(storage));
    const seen: { rows: number; origin: unknown }[] = [];
    room.onUpdate((_update, origin) => seen.push({ rows: storage.count('doc_updates'), origin }));

    const socket = { id: 'ws' };
    expect(room.applyUpdate(updateFrom((d) => d.getMap('meta').set('title', 'x')), socket)).toBe('applied');
    expect(seen).toEqual([{ rows: 1, origin: socket }]);
  });

  it('does not persist or notify for an update that changes nothing', () => {
    const storage = new MemoryRoomStorage();
    const room = new PersistedRoomDoc(new RoomPersistence(storage));
    const update = updateFrom((d) => d.getMap('meta').set('title', 'x'));
    let notified = 0;
    room.onUpdate(() => notified++);
    room.applyUpdate(update, null);
    room.applyUpdate(update, null);
    expect(notified).toBe(1);
    expect(storage.count('doc_updates')).toBe(1);
  });

  it('reports garbage as invalid without persisting it', () => {
    const storage = new MemoryRoomStorage();
    const room = new PersistedRoomDoc(new RoomPersistence(storage));
    expect(room.applyUpdate(new Uint8Array([255, 255, 255, 255, 1, 2, 3]), null)).toBe('invalid');
    expect(storage.count('doc_updates')).toBe(0);
  });

  it('refuses updates beyond the document cap, after trying a compaction', () => {
    const storage = new MemoryRoomStorage();
    const room = new PersistedRoomDoc(
      new RoomPersistence(storage, { maxDocBytes: 20_000, compactAfterBytes: 1_000_000 })
    );
    const { segmentCache } = getRoomRoots(room.doc);

    // Churn: 6 KB written three times to one key is 18 KB of log but 6 KB of document.
    for (let i = 0; i < 3; i++) segmentCache.set('k', { encodedPath: randomText(6_000) } as never);
    expect(room.persistence.getStats().logBytes).toBeGreaterThan(18_000);

    const fits = updateFrom((d) => d.getMap('segmentCache').set('other', { encodedPath: randomText(6_000) }));
    expect(room.applyUpdate(fits, null)).toBe('applied');
    expect(storage.count('doc_snapshots')).toBeGreaterThan(0);

    const tooBig = updateFrom((d) => d.getMap('segmentCache').set('huge', { encodedPath: randomText(15_000) }));
    expect(room.applyUpdate(tooBig, null)).toBe('too-large');
    expect(getRoomRoots(room.doc).segmentCache.has('huge')).toBe(false);
  });

  it('refuses an update whose dependencies the room never saw, and keeps nothing of it', () => {
    const storage = new MemoryRoomStorage();
    const room = new PersistedRoomDoc(new RoomPersistence(storage));
    let notified = 0;
    room.onUpdate(() => notified++);

    // A second update from a throwaway doc, sent without the first: Yjs would park it as pending.
    const attacker = new Y.Doc();
    const text = attacker.getText('junk');
    text.insert(0, 'a');
    const before = Y.encodeStateVector(attacker);
    text.insert(1, randomText(50_000));
    const orphan = Y.encodeStateAsUpdate(attacker, before);

    expect(room.applyUpdate(orphan, null)).toBe('invalid');
    expect(room.doc.store.pendingStructs).toBeNull();
    expect(room.doc.store.pendingDs).toBeNull();
    expect(notified).toBe(0);
    expect(storage.count('doc_updates')).toBe(0);
    expect(Y.encodeStateAsUpdate(room.doc).byteLength).toBeLessThan(100);

    // The room still takes ordinary edits afterwards.
    expect(room.applyUpdate(updateFrom((d) => d.getMap('meta').set('title', 'ok')), null)).toBe('applied');
  });

  it('deletes records written in a shape the app cannot read, and tells everyone', () => {
    const storage = new MemoryRoomStorage();
    const room = new PersistedRoomDoc(new RoomPersistence(storage));
    const origins: unknown[] = [];
    room.onUpdate((_u, origin) => origins.push(origin));

    const good = { id: 'c1', lng: 115.8, lat: -31.9, resolved: false, createdAt: 1, messages: [] };
    const socket = { id: 'ws' };
    const update = updateFrom((d) => {
      const comments = d.getMap('comments');
      comments.set('c1', good);
      comments.set('c2', { id: 'c2', lng: 115.8, lat: -31.9, resolved: false, createdAt: 1 }); // no messages
      d.getMap('waypointsById').set('w1', { id: 'w1', lng: 'x', lat: 1, modeFromPrev: 'trail' });
    });
    expect(room.applyUpdate(update, socket)).toBe('applied');

    const roots = getRoomRoots(room.doc);
    expect(roots.comments.get('c1')).toEqual(good);
    expect(roots.comments.has('c2')).toBe(false);
    expect(roots.waypointsById.has('w1')).toBe(false);
    // The client's update, then the room's repair, which goes to every socket including the sender.
    expect(origins).toEqual([socket, REPAIR_ORIGIN]);

    // Reloading from storage gives the repaired document.
    const reloaded = new PersistedRoomDoc(new RoomPersistence(storage));
    expect(getRoomRoots(reloaded.doc).comments.has('c2')).toBe(false);
  });

  it('imports a document as a snapshot', () => {
    const storage = new MemoryRoomStorage();
    const room = new PersistedRoomDoc(new RoomPersistence(storage));
    const source = new Y.Doc();
    seedRoomDefaults(source);
    getRoomRoots(source).meta.set('title', 'Imported');
    room.importDoc(source, 'import');
    expect(storage.count('doc_updates')).toBe(0);
    expect(storage.count('doc_snapshots')).toBe(1);
    const woken = new PersistedRoomDoc(new RoomPersistence(storage));
    expect(getRoomRoots(woken.doc).meta.get('title')).toBe('Imported');
  });
});
