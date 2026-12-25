import type { LiveList, LiveMap, Lson } from '@liveblocks/client';
import type {
  ActiveTool,
  MapComment,
  RouteVariant,
  RoutingMode,
  Sport,
  SyncedRouteSegment,
  Waypoint,
} from './types/route';

declare global {
  interface Liveblocks {
    Presence: {
      userId: string;
      name: string;
      color: string;
      avatar: string | null;
      cursor: { lng: number; lat: number } | null;
      viewport: {
        lng: number;
        lat: number;
        zoom: number;
        bearing: number;
        pitch: number;
      } | null;
      activeTool: ActiveTool;
      activeVariantId: string;
      draggingWaypointId: string | null;
      draggingCoord: { lng: number; lat: number } | null;
    };
    Storage: {
      title: string;
      sport: Sport;
      defaultMode: RoutingMode;
      chaosMode: boolean;
      preferLaneways?: boolean;
      preferRoads?: boolean;
      routeLocked?: boolean;
      waypointOrder: LiveList<Lson>;
      waypointsById: LiveMap<string, Waypoint>;
      variants: LiveMap<string, RouteVariant>;
      comments: LiveMap<string, MapComment>;
      segmentCache: LiveMap<string, SyncedRouteSegment>;
    };
    UserMeta: {
      id: string;
      info: {
        name: string;
        color: string;
      };
    };
    RoomEvent: Record<string, never>;
  }
}
