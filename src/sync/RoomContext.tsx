import { createContext, useCallback, useContext, useRef, useSyncExternalStore } from 'react';
import type { TrimEnd } from '../lib/routeTrim';
import type { RouteVersionSnapshot } from '../../shared/routeHistory';
import type {
  ActiveTool,
  Collaborator,
  MapComment,
  RouteMeta,
  RouteSegment,
  RouteVariant,
  RoutingMode,
  RoutingPreferences,
  Sport,
  UserPresence,
  Waypoint,
} from '../types/route';

export type SyncTransportMode = 'liveblocks' | 'cloudflare' | 'local';
export type ConnectionState = 'connected' | 'connecting' | 'reconnecting' | 'local';

export const MAIN_VARIANT_ID = 'main';
export const MAIN_ROUTE_COLOR = '#EA580C';

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function sanitizeHexColor(color: unknown, fallback = '#2563EB'): string {
  return typeof color === 'string' && HEX_COLOR_RE.test(color) ? color : fallback;
}

export interface PresenceSnapshot {
  self: UserPresence;
  others: Collaborator[];
}

export interface PresenceStore {
  getSelf: () => UserPresence;
  getOthers: () => Collaborator[];
  getSnapshot: () => PresenceSnapshot;
  subscribe: (listener: () => void) => () => void;
}

export interface MutablePresenceStore extends PresenceStore {
  setSelf: (next: UserPresence) => void;
  setOthers: (next: Collaborator[]) => void;
}

export function createPresenceStore(initialSelf: UserPresence): MutablePresenceStore {
  let snapshot: PresenceSnapshot = { self: initialSelf, others: [] };
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    getSelf: () => snapshot.self,
    getOthers: () => snapshot.others,
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setSelf: (next: UserPresence) => {
      if (snapshot.self === next) return;
      snapshot = { self: next, others: snapshot.others };
      notify();
    },
    setOthers: (next: Collaborator[]) => {
      if (snapshot.others === next) return;
      snapshot = { self: snapshot.self, others: next };
      notify();
    },
  };
}

/**
 * Slow presence fields safe to render in React (never changes on cursor/viewport/drag movement).
 */
export interface SlowPeerInfo {
  connectionId: string | number;
  isSelf: boolean;
  userId: string;
  name: string;
  color: string;
  avatar: string | null;
  activeVariantId: string;
  activeTool: ActiveTool;
  draggingWaypointId: string | null;
}

export function slowPeersEqual(a: SlowPeerInfo[], b: SlowPeerInfo[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (!x || !y) return false;
    if (
      x.connectionId !== y.connectionId ||
      x.isSelf !== y.isSelf ||
      x.userId !== y.userId ||
      x.name !== y.name ||
      x.color !== y.color ||
      x.avatar !== y.avatar ||
      x.activeVariantId !== y.activeVariantId ||
      x.activeTool !== y.activeTool ||
      x.draggingWaypointId !== y.draggingWaypointId
    ) {
      return false;
    }
  }
  return true;
}

export function selectSlowCollaborators(snap: PresenceSnapshot): SlowPeerInfo[] {
  const self = snap.self;
  const out: SlowPeerInfo[] = [
    {
      connectionId: 'self',
      isSelf: true,
      userId: self.userId,
      name: self.name,
      color: self.color,
      avatar: self.avatar ?? null,
      activeVariantId: self.activeVariantId || MAIN_VARIANT_ID,
      activeTool: self.activeTool,
      draggingWaypointId: self.draggingWaypointId,
    },
  ];
  for (const peer of snap.others) {
    out.push({
      connectionId: peer.connectionId,
      isSelf: false,
      userId: peer.presence.userId,
      name: peer.presence.name,
      color: peer.presence.color,
      avatar: peer.presence.avatar ?? null,
      activeVariantId: peer.presence.activeVariantId || MAIN_VARIANT_ID,
      activeTool: peer.presence.activeTool,
      draggingWaypointId: peer.presence.draggingWaypointId,
    });
  }
  return out;
}

export function selectSlowOthers(snap: PresenceSnapshot): SlowPeerInfo[] {
  return snap.others.map((peer) => ({
    connectionId: peer.connectionId,
    isSelf: false,
    userId: peer.presence.userId,
    name: peer.presence.name,
    color: peer.presence.color,
    avatar: peer.presence.avatar ?? null,
    activeVariantId: peer.presence.activeVariantId || MAIN_VARIANT_ID,
    activeTool: peer.presence.activeTool,
    draggingWaypointId: peer.presence.draggingWaypointId,
  }));
}

/** What this client may do in the room. The server is the authority; this drives the UI. */
export type RoomRole = 'edit' | 'view';

export interface RoomAccessState {
  /** 'view': every mutating action is a no-op and editing affordances are hidden. */
  role: RoomRole;
  /** This signed-in user owns the room (may lock, unlock and manage the invite link). */
  isOwner: boolean;
  /** The owner locked the room: guests are view-only unless they hold the co-edit invite. */
  locked: boolean;
  /** False on transports that cannot lock (Liveblocks, Local): hide lock and invite controls. */
  accessControl: boolean;
}

export type RoomAccessFailure =
  | 'unsupported'
  | 'sign_in_required'
  | 'pro_required'
  | 'not_owner'
  | 'creator_secret_required'
  | 'lock_to_claim'
  | 'not_sole_editor'
  | 'locking_unavailable'
  | 'room_not_found'
  | 'rate_limited'
  | 'unavailable'
  | 'network';

export type RoomAccessOutcome<T = object> =
  | ({ ok: true } & T)
  | { ok: false; code: RoomAccessFailure; message: string };

export interface RoomAccessActions {
  /** Makes the room view-only for guests. Claims ownership when the caller is entitled to. */
  lockRoom: () => Promise<RoomAccessOutcome>;
  unlockRoom: () => Promise<RoomAccessOutcome>;
  /** `/r/<viewId>`: a read-only link that does not reveal the room id. Null when unsupported or unavailable. */
  getViewLink: () => Promise<string | null>;
  /** The co-edit invite (`/r/<id>#edit=<token>`). `reset` replaces it and cuts off the old link. */
  getEditInviteLink: (options?: { reset?: boolean }) => Promise<RoomAccessOutcome<{ url: string }>>;
  /** Gives the room up: unlocked, no owner, invite revoked. */
  releaseRoomOwnership: () => Promise<RoomAccessOutcome>;
}

/** Access state for transports that never lock: everyone edits. */
export const INERT_ROOM_ACCESS: RoomAccessState = {
  role: 'edit',
  isOwner: false,
  locked: false,
  accessControl: false,
};

const unsupported = async (): Promise<RoomAccessOutcome<never>> => ({
  ok: false,
  code: 'unsupported',
  message: 'Room locking is not available on this connection.',
});

/** Owner actions for transports that never lock: they do nothing and say so. */
export const INERT_ROOM_ACCESS_ACTIONS: RoomAccessActions = {
  lockRoom: unsupported,
  unlockRoom: unsupported,
  getViewLink: async () => null,
  getEditInviteLink: unsupported,
  releaseRoomOwnership: unsupported,
};

/**
 * Variant voting (👍 per route option). Votes are not part of the document: the room's server
 * records them under the identity on the connection and sends back tallies, so view-only guests
 * can vote and nobody can forge or erase somebody else's vote by editing.
 */
export interface RoomVotingState {
  /** False on transports without server-mediated votes (Liveblocks, Local): hide all voting UI. */
  supported: boolean;
  /** Voting Mode is on for this room. */
  enabled: boolean;
  /** Vote count per variant id (`MAIN_VARIANT_ID` for Main). Options without votes are absent. */
  tallies: Record<string, number>;
  /** Variant ids this user has voted for. */
  mine: string[];
}

export interface RoomVotingActions {
  /** Casts (`on`) or withdraws this user's vote for one option. Allowed for view-only guests. */
  castVote: (variantId: string, on: boolean) => Promise<RoomAccessOutcome>;
  /** Turns Voting Mode on or off (Pro organizer / room owner). Turning it off keeps the votes. */
  setVotingEnabled: (enabled: boolean) => Promise<RoomAccessOutcome>;
  /** Deletes every vote in the room (same people as `setVotingEnabled`). */
  clearVotes: () => Promise<RoomAccessOutcome>;
}

/** Voting state for transports without it. */
export const INERT_ROOM_VOTING: RoomVotingState = {
  supported: false,
  enabled: false,
  tallies: {},
  mine: [],
};

const votingUnsupported = async (): Promise<RoomAccessOutcome<never>> => ({
  ok: false,
  code: 'unsupported',
  message: 'Voting is not available on this connection.',
});

/** Voting actions for transports without it: they do nothing and say so. */
export const INERT_ROOM_VOTING_ACTIONS: RoomVotingActions = {
  castVote: votingUnsupported,
  setVotingEnabled: votingUnsupported,
  clearVotes: votingUnsupported,
};

export interface RoomDocumentContextValue extends RoomAccessState {
  roomId: string;
  transportMode: SyncTransportMode;
  connectionState: ConnectionState;
  meta: RouteMeta;
  /** Waypoints for the currently selected variant (Main or an alternate branch) */
  waypoints: Waypoint[];
  /** Always the Main route's waypoints */
  mainWaypoints: Waypoint[];
  /** Alternate route variants / branches */
  variants: RouteVariant[];
  activeVariantId: string;
  activeVariant: RouteVariant | null;
  comments: MapComment[];
  sharedSegments: Record<string, RouteSegment>;
  canUndo: boolean;
  canRedo: boolean;
  voting: RoomVotingState;
}

/** One point for `appendWaypoints`: the mode is the leg from the previous point. */
export interface AppendWaypointInput {
  lng: number;
  lat: number;
  mode: RoutingMode;
}

export interface RoomActionsContextValue extends RoomAccessActions, RoomVotingActions {
  updatePresence: (patch: Partial<UserPresence>) => void;
  setTitle: (title: string) => void;
  setSport: (sport: Sport) => void;
  setDefaultMode: (mode: RoutingMode) => void;
  setChaosMode: (enabled: boolean) => void;
  setPreferLaneways: (enabled: boolean) => void;
  setPreferRoads: (enabled: boolean) => void;
  /** Route lock (src/sync/routeLock.ts): freezes the route for everyone in the room. */
  setRouteLocked: (locked: boolean) => void;

  setActiveVariantId: (id: string) => void;
  createVariant: (
    fromWaypoints?: Waypoint[],
    name?: string,
    prefs?: RoutingPreferences
  ) => string;
  renameVariant: (id: string, name: string) => void;
  deleteVariant: (id: string) => void;
  adoptVariantAsMain: (id: string) => void;

  addWaypoint: (lng: number, lat: number, mode?: RoutingMode) => void;
  /**
   * Appends several points to the end of the active route (Main or the active variant) as ONE
   * undoable edit and one sync write. Used by "Add to the end of this route" on import, where N
   * separate `addWaypoint` calls would mean N undo steps (and overflow the Local 40-step history).
   */
  appendWaypoints: (points: AppendWaypointInput[]) => void;
  /**
   * Same, but placed before the point `beforeId` of the active route. `nextMode` replaces the mode
   * of the leg into that point, which now starts at the last inserted one. Does nothing when the
   * point no longer exists.
   */
  insertWaypoints: (beforeId: string, points: AppendWaypointInput[], nextMode?: RoutingMode) => void;
  insertWaypointAt: (index: number, lng: number, lat: number, mode?: RoutingMode) => void;
  moveWaypoint: (id: string, lng: number, lat: number) => void;
  removeWaypoint: (id: string) => void;
  /**
   * Trim the active route to the stretch between two ends, as one undo step. An end is a point id
   * or a cut inside a leg, which becomes a new point (lib/routeTrim.ts).
   */
  keepRouteSection: (from: TrimEnd, to: TrimEnd) => void;
  setWaypointMode: (id: string, mode: RoutingMode) => void;
  reverseRoute: () => void;
  makeOutAndBack: () => void;
  closeLoop: () => void;
  clearRoute: () => void;
  /**
   * Puts Main back to a route-history version as one undoable edit (Cloudflare rooms only; the
   * other transports have no history and ignore it).
   */
  restoreRouteVersion: (snapshot: RouteVersionSnapshot) => void;

  cacheSegments: (segments: RouteSegment[], activeKeys?: string[]) => void;

  addComment: (lng: number, lat: number, text: string) => string;
  replyComment: (commentId: string, text: string) => void;
  toggleResolveComment: (commentId: string) => void;
  deleteComment: (commentId: string) => void;

  undo: () => void;
  redo: () => void;
}

export const RoomDocumentContext = createContext<RoomDocumentContextValue | null>(null);
export const RoomActionsContext = createContext<RoomActionsContextValue | null>(null);
export const RoomPresenceStoreContext = createContext<PresenceStore | null>(null);

export function useRoomDocument(): RoomDocumentContextValue {
  const ctx = useContext(RoomDocumentContext);
  if (!ctx) {
    throw new Error('useRoomDocument must be used inside a RoomSync provider');
  }
  return ctx;
}

export function useRoomActions(): RoomActionsContextValue {
  const ctx = useContext(RoomActionsContext);
  if (!ctx) {
    throw new Error('useRoomActions must be used inside a RoomSync provider');
  }
  return ctx;
}

export function usePresenceStore(): PresenceStore {
  const ctx = useContext(RoomPresenceStoreContext);
  if (!ctx) {
    throw new Error('usePresenceStore must be used inside a RoomSync provider');
  }
  return ctx;
}

/**
 * Subscribes to a derived slice of the presence store with custom equality checking.
 * Returns the previous reference when `isEqual(prev, next)` holds, so fast cursor / viewport
 * updates trigger zero React renders in components reading only slow fields.
 */
export function usePresence<T>(
  selector: (snapshot: PresenceSnapshot) => T,
  isEqual: (a: T, b: T) => boolean = Object.is
): T {
  const store = usePresenceStore();
  const cacheRef = useRef<{ snap: PresenceSnapshot; value: T } | null>(null);

  const getSelectedSnapshot = useCallback(() => {
    const snap = store.getSnapshot();
    const cached = cacheRef.current;
    if (cached && cached.snap === snap) {
      return cached.value;
    }
    const nextValue = selector(snap);
    if (cached && isEqual(cached.value, nextValue)) {
      cacheRef.current = { snap, value: cached.value };
      return cached.value;
    }
    cacheRef.current = { snap, value: nextValue };
    return nextValue;
  }, [store, selector, isEqual]);

  return useSyncExternalStore(store.subscribe, getSelectedSnapshot, getSelectedSnapshot);
}
