import { createContext, useContext } from 'react';
import type {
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

export type SyncTransportMode = 'liveblocks' | 'local';
export type ConnectionState = 'connected' | 'connecting' | 'reconnecting' | 'local';

export const MAIN_VARIANT_ID = 'main';
export const MAIN_ROUTE_COLOR = '#EA580C';

export interface RoomSyncContextValue {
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
  myPresence: UserPresence;
  collaborators: Collaborator[];
  others: Collaborator[];
  canUndo: boolean;
  canRedo: boolean;

  updatePresence: (patch: Partial<UserPresence>) => void;
  setTitle: (title: string) => void;
  setSport: (sport: Sport) => void;
  setDefaultMode: (mode: RoutingMode) => void;
  setChaosMode: (enabled: boolean) => void;
  setPreferLaneways: (enabled: boolean) => void;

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

export const RoomSyncContext = createContext<RoomSyncContextValue | null>(null);

export function useRoomSync(): RoomSyncContextValue {
  const ctx = useContext(RoomSyncContext);
  if (!ctx) {
    throw new Error('useRoomSync must be used inside a RoomSync provider');
  }
  return ctx;
}
