import { createContext, useCallback, useContext, useRef, useSyncExternalStore } from 'react';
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
    activeVariantId: peer.presence.activeVariantId || MAIN_VARIANT_ID,
    activeTool: peer.presence.activeTool,
    draggingWaypointId: peer.presence.draggingWaypointId,
  }));
}

export interface RoomDocumentContextValue {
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
}

export interface RoomActionsContextValue {
  updatePresence: (patch: Partial<UserPresence>) => void;
  setTitle: (title: string) => void;
  setSport: (sport: Sport) => void;
  setDefaultMode: (mode: RoutingMode) => void;
  setChaosMode: (enabled: boolean) => void;
  setPreferLaneways: (enabled: boolean) => void;
  setPreferRoads: (enabled: boolean) => void;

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
  insertWaypointAt: (index: number, lng: number, lat: number, mode?: RoutingMode) => void;
  moveWaypoint: (id: string, lng: number, lat: number) => void;
  removeWaypoint: (id: string) => void;
  setWaypointMode: (id: string, mode: RoutingMode) => void;
  reverseRoute: () => void;
  makeOutAndBack: () => void;
  closeLoop: () => void;
  clearRoute: () => void;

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
