import { liveblocksStorageToDoc } from '../../shared/liveblocksImport';
import { seedRoomDefaults } from '../../shared/roomDoc';
import type { LiveblocksFetchResult } from './liveblocksBridge';
import type { PersistedRoomDoc } from './persistence';

export const META_INITIALIZED = 'initialized';
export const META_MIGRATED = 'migrated_from_liveblocks';
export const META_ROOM_ID = 'room_id';

export function isRoomInitialized(room: PersistedRoomDoc): boolean {
  return room.persistence.getMeta(META_INITIALIZED) === '1';
}

function markInitialized(room: PersistedRoomDoc, roomId: string, migrated: boolean): void {
  room.persistence.setMeta(META_ROOM_ID, roomId);
  if (migrated) room.persistence.setMeta(META_MIGRATED, '1');
  room.persistence.setMeta(META_INITIALIZED, '1');
}

/** A brand-new room: seed the same defaults LiveblocksRoomShell used as initialStorage. */
export function initializeNewRoom(room: PersistedRoomDoc, roomId: string): void {
  seedRoomDefaults(room.doc, 'seed');
  markInitialized(room, roomId, false);
}

/**
 * Seeds an uninitialised room from Liveblocks storage. Returns false (and writes nothing) when
 * the room is already initialised. Throws, before any write, when the payload is not an object.
 */
export function initializeFromLiveblocks(
  room: PersistedRoomDoc,
  roomId: string,
  storage: unknown
): boolean {
  if (isRoomInitialized(room)) return false;
  const imported = liveblocksStorageToDoc(storage);
  room.importDoc(imported, 'import');
  markInitialized(room, roomId, true);
  return true;
}

/**
 * The lazy Liveblocks bridge decision. A room that may still live in Liveblocks is never
 * served empty: only a definite 404 creates a new room; any other failure leaves the room
 * uninitialised so a retry (or the bulk import) can still succeed.
 */
export async function initializeViaBridge(
  room: PersistedRoomDoc,
  roomId: string,
  fetchStorage: () => Promise<LiveblocksFetchResult>
): Promise<{ initialized: boolean; detail?: string }> {
  if (isRoomInitialized(room)) return { initialized: true };
  const result = await fetchStorage();
  if (result.status === 'missing') {
    initializeNewRoom(room, roomId);
    return { initialized: true };
  }
  if (result.status === 'found') {
    try {
      initializeFromLiveblocks(room, roomId, result.storage);
      return { initialized: true };
    } catch {
      return { initialized: false, detail: 'conversion failed' };
    }
  }
  return { initialized: false, detail: result.detail };
}
