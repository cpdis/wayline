export type Sport = 'run' | 'bike';
export type RoutingMode = 'trail' | 'direct' | 'manual';
export type ActiveTool = 'draw' | 'select' | 'comment';
export type BasemapId = 'outdoors' | 'topo' | 'satellite';
export type DistanceUnit = 'km' | 'mi';

/** The flat-ground speeds behind the estimated time. */
export interface FlatSpeeds {
  runSecondsPerKm: number;
  rideKmh: number;
}

export type Waypoint = {
  id: string;
  lng: number;
  lat: number;
  modeFromPrev: RoutingMode;
};

export type RouteManeuver = {
  lng: number;
  lat: number;
  instruction: string;
  type: number;
};

/**
 * Cached routed leg between two adjacent waypoints.
 * Stored as compact arrays for fast sync and low payload size.
 */
export interface RouteSegment {
  key: string;
  fromId: string;
  toId: string;
  mode: RoutingMode;
  sport: Sport;
  /** Array of [lng, lat, elevationMeters] */
  coords: [number, number, number][];
  distanceMeters: number;
  ascentMeters: number;
  descentMeters: number;
  durationSeconds: number;
  provider: 'stadia-valhalla' | 'mapbox' | 'public-valhalla' | 'manual';
  maneuvers: RouteManeuver[];
  /** Client-only flag while fallback elevation is still fetching; never synced to Liveblocks */
  elevationPending?: boolean;
}

/**
 * Compact synced representation stored in Liveblocks Storage so all peers
 * see pixel-identical geometry & elevation without redundant routing API calls.
 */
export type SyncedRouteSegment = {
  key: string;
  fromId: string;
  toId: string;
  mode: RoutingMode;
  sport: Sport;
  /** Polyline6 encoded [lng, lat] coordinates */
  encodedPath: string;
  /** VLQ delta-encoded elevations in decimeters (0.1m precision) */
  encodedElevations: string;
  distanceMeters: number;
  ascentMeters: number;
  descentMeters: number;
  durationSeconds: number;
  provider: 'stadia-valhalla' | 'mapbox' | 'public-valhalla' | 'manual';
  maneuvers: RouteManeuver[];
};

export type CommentMessage = {
  id: string;
  authorId: string;
  authorName: string;
  authorColor: string;
  text: string;
  createdAt: number;
};

export type MapComment = {
  id: string;
  lng: number;
  lat: number;
  resolved: boolean;
  createdAt: number;
  messages: CommentMessage[];
};

export interface RoutingPreferences {
  preferLaneways?: boolean;
  preferRoads?: boolean;
  preferHills?: boolean;
}

export type RouteVariant = {
  id: string;
  name: string;
  color: string;
  authorId: string;
  authorName: string;
  createdAt: number;
  waypoints: Waypoint[];
  preferLaneways?: boolean;
  preferRoads?: boolean;
  preferHills?: boolean;
};

export type RouteMeta = {
  title: string;
  sport: Sport;
  defaultMode: RoutingMode;
  chaosMode: boolean;
  preferLaneways: boolean;
  preferRoads: boolean;
  /** Route lock: the route's shape is frozen for everyone until someone unlocks it. */
  routeLocked: boolean;
};

export interface UserPresence {
  userId: string;
  name: string;
  color: string;
  /** Profile photo ref (shared/avatar.ts), or null for initials on the colour. */
  avatar: string | null;
  cursor: { lng: number; lat: number } | null;
  viewport: { lng: number; lat: number; zoom: number; bearing: number; pitch: number } | null;
  activeTool: ActiveTool;
  activeVariantId: string;
  draggingWaypointId: string | null;
  draggingCoord: { lng: number; lat: number } | null;
}

export interface Collaborator {
  connectionId: string | number;
  isSelf: boolean;
  presence: UserPresence;
}

export interface ApiKeysConfig {
  liveblocksPublicKey: string;
  mapboxToken: string;
  stadiaApiKey: string;
}

export interface UserProfile {
  userId: string;
  name: string;
  color: string;
  /** Profile photo ref (shared/avatar.ts). Belongs to the signed-in account; unset when signed out. */
  avatar?: string;
}

export interface ElevationSample {
  distanceMeters: number;
  elevationMeters: number;
  gradePercent: number;
  lng: number;
  lat: number;
}
