import * as Y from 'yjs';
import type { RoomRole } from '../../../shared/protocol';
import type { Collaborator, UserPresence, UserProfile } from '../../types/route';
import { createPresenceStore, type ConnectionState, type MutablePresenceStore } from '../RoomContext';
import { buildInitialPresence, normalizePresence, parseRemotePresence } from './presence';
import { RoomDocController } from './roomDocController';
import { RoomSocketProvider, type RoomSocketOptions } from './roomSocketProvider';

export interface RoomSessionStatus {
  connectionState: ConnectionState;
  /** True once the first server state has been applied (the room can be rendered). */
  synced: boolean;
  role: RoomRole;
  /** Set when the session cannot continue; the shell surfaces it through its error boundary. */
  fatalError: string | null;
}

export interface RoomSession {
  controller: RoomDocController;
  presenceStore: MutablePresenceStore;
  getStatus: () => RoomSessionStatus;
  subscribeStatus: (listener: () => void) => () => void;
  /** Merges a patch into local presence and schedules a throttled send. Never touches React state. */
  updatePresence: (patch: Partial<UserPresence>) => void;
  destroy: () => void;
}

export function roomSocketUrl(roomId: string, userId: string): string {
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const query = new URLSearchParams({ uid: userId });
  return `${scheme}//${window.location.host}/api/rooms/${encodeURIComponent(roomId)}/ws?${query}`;
}

/**
 * Everything one open room needs, with no React in it: the Y.Doc, its controller, the socket
 * provider and the imperative presence store. Peer presence flows socket → presence store
 * directly, so cursor traffic never renders the shell.
 */
export function createRoomSession(
  url: string,
  profile: UserProfile,
  socketOptions: Partial<RoomSocketOptions> = {}
): RoomSession {
  const doc = new Y.Doc();
  const controller = new RoomDocController(doc);
  const presenceStore = createPresenceStore(buildInitialPresence(profile));

  let status: RoomSessionStatus = {
    connectionState: 'connecting',
    synced: false,
    role: 'edit',
    fatalError: null,
  };
  const statusListeners = new Set<() => void>();
  const setStatus = (patch: Partial<RoomSessionStatus>) => {
    status = { ...status, ...patch };
    for (const listener of statusListeners) listener();
  };

  // Insertion-ordered so collaborator order is stable while people move their cursors.
  const peers = new Map<number, Collaborator>();
  const publishPeers = () => presenceStore.setOthers(Array.from(peers.values()));

  const provider = new RoomSocketProvider({
    ...socketOptions,
    url,
    doc,
    getPresenceJson: () => JSON.stringify(presenceStore.getSelf()),
    onStatus: (next) => setStatus({ connectionState: next }),
    onSynced: () => setStatus({ synced: true }),
    onHello: (_connId, role) => {
      peers.clear();
      publishPeers();
      if (role !== status.role) setStatus({ role });
    },
    onPresence: (connId, json) => {
      const presence = parseRemotePresence(json);
      if (!presence) return;
      peers.set(connId, { connectionId: connId, isSelf: false, presence });
      publishPeers();
    },
    onPeerLeave: (connId) => {
      if (peers.delete(connId)) publishPeers();
    },
    onPeersLost: () => {
      if (peers.size === 0) return;
      peers.clear();
      publishPeers();
    },
    onRole: (role) => setStatus({ role }),
    onError: (error) => {
      if (!error.retryable && error.code === 'frame_too_large') {
        setStatus({ fatalError: error.message });
      } else {
        console.warn(`[wayline] room sync: ${error.code} — ${error.message}`);
      }
    },
  });

  return {
    controller,
    presenceStore,
    getStatus: () => status,
    subscribeStatus: (listener) => {
      statusListeners.add(listener);
      return () => {
        statusListeners.delete(listener);
      };
    },
    updatePresence: (patch) => {
      presenceStore.setSelf(normalizePresence({ ...presenceStore.getSelf(), ...patch }));
      provider.notifyPresenceChanged();
    },
    destroy: () => {
      provider.destroy();
      controller.destroy();
      statusListeners.clear();
      doc.destroy();
    },
  };
}
