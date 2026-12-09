import * as Y from 'yjs';
import { ERROR_READ_ONLY, VOTE_ERROR_PREFIX, type RoomRole } from '../../../shared/protocol';
import type { Collaborator, UserPresence, UserProfile } from '../../types/route';
import {
  createPresenceStore,
  type ConnectionState,
  type MutablePresenceStore,
  type RoomAccessOutcome,
} from '../RoomContext';
import { buildInitialPresence, normalizePresence, parseRemotePresence } from './presence';
import { RoomDocController } from './roomDocController';
import { RoomSocketProvider, type RoomSocketOptions } from './roomSocketProvider';
import { createVotingStore, type VotingStore } from './votingStore';

export interface RoomSessionStatus {
  connectionState: ConnectionState;
  /** True once the first server state has been applied (the room can be rendered). */
  synced: boolean;
  role: RoomRole;
  /** The room is locked: guests without the owner's invite are view-only. */
  locked: boolean;
  /** This connection belongs to the room's (verified) owner. */
  isOwner: boolean;
  /**
   * The server refused a write from this session (its role changed under it), so the local
   * document may hold edits the room never accepted. The shell replaces the session.
   */
  stale: boolean;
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
  /** Voting mode, tallies and this user's votes. Separate from presence: cursors never touch it. */
  voting: Pick<VotingStore, 'getSnapshot' | 'subscribe'>;
  /** Casts or withdraws a vote. Works for view-role sessions: votes are not document writes. */
  castVote: (variantId: string, on: boolean) => Promise<RoomAccessOutcome>;
  destroy: () => void;
}

/**
 * Everything one open room needs, with no React in it: the Y.Doc, its controller, the socket
 * provider and the imperative presence store. Peer presence flows socket → presence store
 * directly, so cursor traffic never renders the shell.
 */
export function createRoomSession(
  url: RoomSocketOptions['url'],
  profile: UserProfile,
  socketOptions: Partial<RoomSocketOptions> = {},
  /** Read-only by choice (`?mode=view`): the session is view even where the server allows edit. */
  viewByChoice = false
): RoomSession {
  const doc = new Y.Doc();
  const controller = new RoomDocController(doc);
  const presenceStore = createPresenceStore(buildInitialPresence(profile));
  const voting = createVotingStore();

  let status: RoomSessionStatus = {
    connectionState: 'connecting',
    synced: false,
    role: viewByChoice ? 'view' : 'edit',
    locked: false,
    isOwner: false,
    stale: false,
    fatalError: null,
  };
  const effectiveRole = (role: RoomRole): RoomRole => (viewByChoice ? 'view' : role);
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
    onHello: (_connId, role, _peers, access) => {
      peers.clear();
      publishPeers();
      const next = effectiveRole(role);
      if (next !== status.role || access.locked !== status.locked || access.isOwner !== status.isOwner) {
        setStatus({ role: next, locked: access.locked, isOwner: access.isOwner });
      }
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
    onVotes: (votes) => voting.applyServer(votes),
    onPeersLost: () => {
      voting.connectionLost();
      if (peers.size === 0) return;
      peers.clear();
      publishPeers();
    },
    onRole: (role) => setStatus({ role: effectiveRole(role) }),
    onRoomState: (access) => {
      if (access.locked !== status.locked || access.isOwner !== status.isOwner) setStatus(access);
    },
    onError: (error) => {
      if (!error.retryable && error.code === 'frame_too_large') {
        setStatus({ fatalError: error.message });
      } else if (error.code === ERROR_READ_ONLY) {
        if (!status.stale) setStatus({ stale: true });
      } else if (error.code.startsWith(VOTE_ERROR_PREFIX)) {
        // A refused vote is not a document problem: undo the optimistic vote, nothing more.
        voting.applyVoteError(error.code, error.message);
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
    voting,
    castVote: (variantId, on) => voting.cast(variantId, on, (id, value) => provider.sendVote(id, value)),
    destroy: () => {
      voting.destroy();
      provider.destroy();
      controller.destroy();
      statusListeners.clear();
      doc.destroy();
    },
  };
}
