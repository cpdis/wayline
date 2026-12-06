import type { LiveMap } from '@liveblocks/client';
import type {
  ActiveTool,
  MapComment,
  RoutingMode,
  Sport,
  Waypoint,
} from './types/route';

declare global {
  interface Liveblocks {
    Presence: {
      userId: string;
      name: string;
      color: string;
      cursor: { lng: number; lat: number } | null;
      viewport: {
        lng: number;
        lat: number;
        zoom: number;
        bearing: number;
        pitch: number;
      } | null;
      activeTool: ActiveTool;
      draggingWaypointId: string | null;
    };
    Storage: {
      title: string;
      sport: Sport;
      defaultMode: RoutingMode;
      waypointOrder: string[];
      waypointsById: LiveMap<string, Waypoint>;
      comments: LiveMap<string, MapComment>;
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

export {};
