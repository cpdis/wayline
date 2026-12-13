import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import * as maplibregl from 'maplibre-gl';
import type * as GeoJSON from 'geojson';
import { ArrowLeftToLine, ArrowRightToLine, Trash2 } from 'lucide-react';
import type {
  ActiveTool,
  ApiKeysConfig,
  BasemapId,
  DistanceUnit,
  MapComment,
  RouteSegment,
  RoutingMode,
  Waypoint,
} from '../types/route';
import { resolveMapStyle } from '../lib/mapStyles';
import { buildDistanceMarkers, findClosestSegmentIndex, formatDistance, haversineMeters } from '../lib/geo';
import { buildRoutePath, projectOntoPath } from '../lib/routeProfile';
import {
  MAIN_ROUTE_COLOR,
  selectSlowOthers,
  slowPeersEqual,
  usePresence,
  usePresenceStore,
  useRoomActions,
  useRoomDocument,
} from '../sync/RoomContext';
import { VIEW_FIRST_BLOCKED_EVENT } from '../lib/viewFirst';
import { ROUTE_LOCKED_EVENT } from '../sync/routeLock';
import { CommentPopover } from './CommentPopover';
import { MapOverlay, type OverlayLine } from './MapOverlay';
import {
  DISTANCE_MARKER_LAYER_IDS,
  DISTANCE_MARKER_SOURCE_ID,
  setDistanceMarkers,
} from './distanceMarkerLayers';
import { isProOverlayHit, MapProLayers } from './MapProLayers';
import { HeatmapLayers } from './heatmapLayer';
import { StravaLayers } from './stravaLayer';


/** Menus and popovers that float over the map and close on a tap outside them. */
const OPEN_MENU_SELECTOR = [
  '.spice-popover',
  '.mobile-tool-popover',
  '.map-display-popover',
  '.route-row-menu',
  '.app-menu-sheet',
  '.comment-more-menu',
  // The waypoint menu; not the place popover, which stays open until its close button.
  '.wp-menu:not(.poi-popover)',
].join(', ');

export interface MapCanvasHandle {
  zoomIn: () => void;
  zoomOut: () => void;
  resetNorth: () => void;
  fitRoute: () => void;
  /**
   * Centres the map on a point inside the unobscured area (clear of the HUD and drawer), without
   * changing the map's persistent padding. Used by live location follow mode.
   */
  centerOn: (lng: number, lat: number, opts: { zoom?: number; duration: number }) => void;
  /** Hides the one-shot "you are here" dot (live location draws its own). */
  clearUserLocation: () => void;
  setHoverPoint: (lngLat: [number, number] | null) => void;
  /** Frames arbitrary [lng, lat] coordinates (e.g. an imported track preview). */
  fitCoords: (coords: [number, number][]) => void;
  /** The MapLibre instance, for self-contained overlays (e.g. the loop generator preview). */
  getMap: () => maplibregl.Map | null;
}

export interface BackgroundVariantOverlay {
  id: string;
  name: string;
  color: string;
  segments: RouteSegment[];
  waypoints: Waypoint[];
}

interface MapCanvasProps {
  /** The open room: switching rooms frames the new route once it arrives. */
  roomId?: string;
  activeTool: ActiveTool;
  basemap: BasemapId;
  isDark?: boolean;
  apiKeys: ApiKeysConfig;
  segments: RouteSegment[];
  activeColor?: string;
  inactiveVariants?: BackgroundVariantOverlay[];
  followingId: string | number | null;
  onStopFollowing: () => void;
  onToolUsed?: () => void;
  /** Imported track shown as a subtle dashed "ghost" line under the routes (null hides it). */
  importGhost?: [number, number][] | null;
  /** Numbered 1 km / 1 mi markers along the active route in this unit; null hides them. */
  distanceMarkerUnit?: DistanceUnit | null;
  /** Display unit, for labels such as a comment's place along the route. */
  unit?: DistanceUnit;
  /**
   * View-first (touch): this device is only looking at the route until the person taps Edit.
   * Taps and drags can't change the route; a tap that would have added a point says why.
   */
  viewFirst?: boolean;
}

/**
 * Map padding that keeps a fitted route inside the part of the map nothing covers: below the top
 * bar and option chips, above the stats bar, clear of the side controls. Measured from the live
 * layout, so phones (where the bottom bar and buttons take a big share) fit as well as desktops.
 */
function unobscuredPadding(): { top: number; bottom: number; left: number; right: number } {
  const fallback = { top: 110, bottom: 160, left: 72, right: 72 };
  if (typeof document === 'undefined') return fallback;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const rect = (sel: string) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? r : null;
  };
  const phone = vw <= 900;
  let top = 24;
  for (const sel of ['.top-hud', '.variant-bar-wrap', '.status-banner-wrap']) {
    const r = rect(sel);
    if (r && r.top < vh / 2) top = Math.max(top, r.bottom + 16);
  }
  let bottomEdge = vh - 24;
  for (const sel of ['.elevation-drawer', ...(phone ? ['.left-tools', '.right-map-controls'] : [])]) {
    const r = rect(sel);
    if (r && r.top > vh / 2) bottomEdge = Math.min(bottomEdge, r.top - 16);
  }
  let left = phone ? 28 : 72;
  let right = phone ? 28 : 72;
  if (!phone) {
    const l = rect('.left-tools');
    if (l) left = Math.max(left, l.right + 24);
    const rc = rect('.right-map-controls');
    if (rc && rc.top < vh / 2) right = Math.max(right, vw - rc.left + 24);
  }
  const bottom = vh - bottomEdge;
  // Never ask for more padding than the map has: fall back when the screen is too small.
  if (top + bottom > vh - 80 || left + right > vw - 80) return fallback;
  return { top, bottom, left, right };
}

const DEFAULT_CENTER: [number, number] = [115.842, -31.956]; // Perth, Australia (Kings Park / Swan River)
const DEFAULT_ZOOM = 13.0;
const LAST_LOCATION_STORAGE_KEY = 'wayline:last_location_v1';
const PRESERVED_SOURCE_IDS = new Set(['variants-bg', 'route', 'user-location', 'import-ghost']);
const PRESERVED_LAYER_IDS = new Set([
  'import-ghost-line',
  'variants-bg-casing',
  'variants-bg-line',
  'route-casing',
  'route-snapped',
  'route-manual',
  'user-location-halo',
  'user-location-dot',
]);
PRESERVED_SOURCE_IDS.add(DISTANCE_MARKER_SOURCE_ID);
for (const id of DISTANCE_MARKER_LAYER_IDS) PRESERVED_LAYER_IDS.add(id);

function loadSavedLocation(): [number, number] | null {
  try {
    const raw = localStorage.getItem(LAST_LOCATION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'number' &&
      typeof parsed[1] === 'number' &&
      Number.isFinite(parsed[0]) &&
      Number.isFinite(parsed[1])
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch {
    // Ignore storage read errors
  }
  return null;
}

function saveLastLocation(lng: number, lat: number): void {
  try {
    localStorage.setItem(LAST_LOCATION_STORAGE_KEY, JSON.stringify([lng, lat]));
  } catch {
    // Ignore storage quota errors
  }
}

function emptyFeatureCollection(): GeoJSON.FeatureCollection {
  return { type: 'FeatureCollection', features: [] };
}

function makeLineGeometry(seg: RouteSegment): GeoJSON.LineString {
  return {
    type: 'LineString',
    coordinates: seg.coords.map(([lng, lat]) => [lng, lat]),
  };
}

function makeRouteFeature(id: string, seg: RouteSegment): GeoJSON.Feature<GeoJSON.LineString> {
  return {
    type: 'Feature',
    id,
    properties: { id, mode: seg.mode },
    geometry: makeLineGeometry(seg),
  };
}

function makeBgFeature(
  id: string,
  variantId: string,
  color: string,
  name: string,
  seg: RouteSegment
): GeoJSON.Feature<GeoJSON.LineString> {
  return {
    type: 'Feature',
    id,
    properties: { id, variantId, color, name },
    geometry: makeLineGeometry(seg),
  };
}

function ensureRouteLayers(map: maplibregl.Map, activeColor: string, isDarkMap: boolean) {
  const casingColor = isDarkMap ? '#0b1120' : '#ffffff';

  if (!map.getSource('variants-bg')) {
    map.addSource('variants-bg', {
      type: 'geojson',
      promoteId: 'id',
      data: emptyFeatureCollection(),
    });
  }
  if (!map.getSource('route')) {
    map.addSource('route', {
      type: 'geojson',
      promoteId: 'id',
      data: emptyFeatureCollection(),
    });
  }
  if (!map.getSource('import-ghost')) {
    map.addSource('import-ghost', {
      type: 'geojson',
      data: emptyFeatureCollection(),
    });
  }
  if (!map.getSource('user-location')) {
    map.addSource('user-location', {
      type: 'geojson',
      data: emptyFeatureCollection(),
    });
  }

  // Imported-track ghost: subtle dashed line underneath every route layer
  if (!map.getLayer('import-ghost-line')) {
    map.addLayer({
      id: 'import-ghost-line',
      type: 'line',
      source: 'import-ghost',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': isDarkMap ? '#e2e8f0' : '#334155',
        'line-width': 3,
        'line-opacity': 0.5,
        'line-dasharray': [1.2, 1.6],
      },
    });
  }

  // Inactive route variants rendered cleanly underneath the active route
  if (!map.getLayer('variants-bg-casing')) {
    map.addLayer({
      id: 'variants-bg-casing',
      type: 'line',
      source: 'variants-bg',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': casingColor,
        'line-width': 6,
        'line-opacity': 0.72,
      },
    });
  }

  if (!map.getLayer('variants-bg-line')) {
    map.addLayer({
      id: 'variants-bg-line',
      type: 'line',
      source: 'variants-bg',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': 3.4,
        'line-opacity': 0.68,
        'line-dasharray': [2.2, 1.4],
      },
    });
  }

  // Single active route source filtered across casing, snapped, and manual layers (Phase 2a)
  if (!map.getLayer('route-casing')) {
    map.addLayer({
      id: 'route-casing',
      type: 'line',
      source: 'route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': casingColor,
        'line-width': 7.5,
        'line-opacity': 0.94,
      },
    });
  }

  if (!map.getLayer('route-snapped')) {
    map.addLayer({
      id: 'route-snapped',
      type: 'line',
      source: 'route',
      filter: ['!=', ['get', 'mode'], 'manual'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': activeColor,
        'line-width': 4.4,
      },
    });
  }

  if (!map.getLayer('route-manual')) {
    map.addLayer({
      id: 'route-manual',
      type: 'line',
      source: 'route',
      filter: ['==', ['get', 'mode'], 'manual'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': activeColor,
        'line-width': 3.8,
        'line-dasharray': [2.2, 1.8],
      },
    });
  }

  if (!map.getLayer('user-location-halo')) {
    map.addLayer({
      id: 'user-location-halo',
      type: 'circle',
      source: 'user-location',
      paint: {
        'circle-radius': 16,
        'circle-color': '#2563EB',
        'circle-opacity': 0.18,
      },
    });
  }

  if (!map.getLayer('user-location-dot')) {
    map.addLayer({
      id: 'user-location-dot',
      type: 'circle',
      source: 'user-location',
      paint: {
        'circle-radius': 6.5,
        'circle-color': '#2563EB',
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 2.5,
      },
    });
  }
}

interface CursorDomEntry {
  root: HTMLDivElement;
  pathEl: SVGPathElement;
  tagEl: HTMLDivElement;
  nameEl: HTMLSpanElement;
  movingEl: HTMLSpanElement;
  lastColor: string;
  lastName: string;
  lastMoving: boolean;
}

function createCursorDomEntry(color: string, name: string, moving: boolean): CursorDomEntry {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const root = document.createElement('div');
  root.className = 'remote-cursor';
  root.style.opacity = '0';

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '20');
  svg.setAttribute('height', '22');
  svg.setAttribute('viewBox', '0 0 20 22');
  svg.setAttribute('fill', 'none');

  const pathEl = document.createElementNS(SVG_NS, 'path');
  pathEl.setAttribute('d', 'M2.2 1.8L17.4 10.6L10.3 12.1L7.3 19.2L2.2 1.8Z');
  pathEl.setAttribute('fill', color);
  pathEl.setAttribute('stroke', '#ffffff');
  pathEl.setAttribute('stroke-width', '1.8');
  pathEl.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(pathEl);

  const tagEl = document.createElement('div');
  tagEl.className = 'remote-cursor-tag';
  tagEl.style.backgroundColor = color;

  const nameEl = document.createElement('span');
  nameEl.textContent = name;
  tagEl.appendChild(nameEl);

  const movingEl = document.createElement('span');
  movingEl.style.opacity = '0.85';
  movingEl.style.fontSize = '10px';
  movingEl.textContent = 'moving';
  movingEl.style.display = moving ? '' : 'none';
  tagEl.appendChild(movingEl);

  root.appendChild(svg);
  root.appendChild(tagEl);

  return {
    root,
    pathEl,
    tagEl,
    nameEl,
    movingEl,
    lastColor: color,
    lastName: name,
    lastMoving: moving,
  };
}

function shortestBearingDelta(fromDeg: number, toDeg: number): number {
  let d = ((toDeg - fromDeg + 540) % 360) - 180;
  if (d < -180) d += 360;
  return d;
}

export const MapCanvas = memo(
  forwardRef<MapCanvasHandle, MapCanvasProps>(function MapCanvas(
    {
      roomId,
      activeTool: requestedTool,
      basemap,
      isDark = false,
      apiKeys,
      segments,
      activeColor = MAIN_ROUTE_COLOR,
      inactiveVariants = [],
      followingId,
      onStopFollowing,
      onToolUsed,
      importGhost = null,
      distanceMarkerUnit = null,
      unit = 'km',
      viewFirst = false,
    },
    ref
  ) {
    const { meta, waypoints, activeVariantId, comments, role } = useRoomDocument();
    // View-only: the map behaves as in Pan/Inspect mode whatever tool is selected, waypoints
    // cannot be dragged or opened for editing, and comment threads are read-only.
    const canEdit = role === 'edit';
    // Route lock: the route can't be drawn on, dragged or edited, but comments still work.
    // View-first behaves like a lock that only this device sees.
    const canEditRoute = canEdit && !meta.routeLocked && !viewFirst;
    const activeTool: ActiveTool = canEditRoute
      ? requestedTool
      : canEdit && requestedTool === 'comment'
        ? 'comment'
        : 'select';
    const {
      setActiveVariantId,
      updatePresence,
      addWaypoint,
      insertWaypointAt,
      moveWaypoint,
      removeWaypoint,
      keepRouteSection,
      setWaypointMode,
      addComment,
      replyComment,
      toggleResolveComment,
      deleteComment,
    } = useRoomActions();
    const presenceStore = usePresenceStore();

    // Only subscribe to slow peer fields for waypoint soft-locks (never re-renders on cursor/viewport moves)
    const slowOthers = usePresence(selectSlowOthers, slowPeersEqual);

    const containerRef = useRef<HTMLDivElement | null>(null);
    const cursorsLayerRef = useRef<HTMLDivElement | null>(null);
    const mapRef = useRef<maplibregl.Map | null>(null);
    const overlayRef = useRef<MapOverlay | null>(null);
    const heatmapLayersRef = useRef<HeatmapLayers | null>(null);
    const stravaLayersRef = useRef<StravaLayers | null>(null);
    const styleLoadedRef = useRef(false);
    // Map instance for <MapProLayers> (child effects run before this component's init effect).
    const [proLayersMap, setProLayersMap] = useState<maplibregl.Map | null>(null);

    // Incremental diff state for `route` and `variants-bg` GeoJSON sources (Phase 2a)
    const renderedRouteRef = useRef<Map<string, RouteSegment>>(new Map());
    const routeInitializedRef = useRef(false);
    const renderedBgRef = useRef<Map<string, { seg: RouteSegment; color: string; name: string }>>(
      new Map()
    );
    const bgInitializedRef = useRef(false);

    const waypointMarkersRef = useRef<Map<string, maplibregl.Marker>>(new Map());
    const commentMarkersRef = useRef<Map<string, maplibregl.Marker>>(new Map());

    // Explicit discriminated-union drag state machine (verified by WaypointDragPresence.tla)
    type DragState =
      | { kind: 'idle' }
      | {
          kind: 'dragging';
          wpId: string;
          coord: { lng: number; lat: number } | null;
          didMove: boolean;
          broadcastSent: boolean;
        }
      | { kind: 'settling'; wpId: string; lng: number; lat: number; ts: number };

    const dragStateRef = useRef<DragState>({ kind: 'idle' });
    const suppressNextMapClickUntilRef = useRef(0);

    // Refs for latest state & callbacks inside MapLibre DOM listeners without re-binding
    const activeToolRef = useRef(activeTool);
    const canEditRef = useRef(canEditRoute);
    const routeLockBlocksDrawRef = useRef(false);
    const viewFirstBlocksDrawRef = useRef(false);
    const isDarkMap = isDark && basemap === 'outdoors';
    const isDarkMapRef = useRef(isDarkMap);
    const waypointsRef = useRef(waypoints);
    const segmentsRef = useRef(segments);
    const activeColorRef = useRef(activeColor);
    const inactiveVariantsRef = useRef(inactiveVariants);
    const chaosModeRef = useRef(meta.chaosMode);
    const activeVariantIdRef = useRef(activeVariantId);
    const followingIdRef = useRef(followingId);
    const programmaticMoveDepthRef = useRef(0);

    const moveWaypointRef = useRef(moveWaypoint);
    const addWaypointRef = useRef(addWaypoint);
    const insertWaypointAtRef = useRef(insertWaypointAt);
    const setActiveVariantIdRef = useRef(setActiveVariantId);
    const updatePresenceRef = useRef(updatePresence);
    const onStopFollowingRef = useRef(onStopFollowing);

    // Interactive popovers anchored to map coordinates (selectedWpId derives live coords from waypoints)
    const [selectedCommentId, setSelectedCommentId] = useState<string | null>(null);
    const [draftCommentCoord, setDraftCommentCoord] = useState<{ lng: number; lat: number } | null>(
      null
    );
    const [selectedWpId, setSelectedWpId] = useState<string | null>(null);
    const [projectionTick, setProjectionTick] = useState(0);
    const hasOpenPopoverRef = useRef(false);
    /** A room's route usually arrives after the map loads: frame it once when it does, unless the person moved the map first. */
    const awaitingRouteFitRef = useRef(true);
    const prevWaypointCountRef = useRef(waypoints.length);
    const prevRoomIdRef = useRef(roomId);
    const lastWaypointsRef = useRef(waypoints);
    const staleWaypointsRef = useRef<typeof waypoints | null>(null);

    useEffect(() => {
      activeToolRef.current = activeTool;
      canEditRef.current = canEditRoute;
      routeLockBlocksDrawRef.current = canEdit && meta.routeLocked && requestedTool === 'draw';
      viewFirstBlocksDrawRef.current =
        canEdit && !meta.routeLocked && viewFirst && requestedTool === 'draw';
      isDarkMapRef.current = isDarkMap;
      waypointsRef.current = waypoints;
      segmentsRef.current = segments;
      activeColorRef.current = activeColor;
      inactiveVariantsRef.current = inactiveVariants;
      chaosModeRef.current = meta.chaosMode;
      activeVariantIdRef.current = activeVariantId;
      followingIdRef.current = followingId;
      moveWaypointRef.current = moveWaypoint;
      addWaypointRef.current = addWaypoint;
      insertWaypointAtRef.current = insertWaypointAt;
      setActiveVariantIdRef.current = setActiveVariantId;
      updatePresenceRef.current = updatePresence;
      onStopFollowingRef.current = onStopFollowing;
      hasOpenPopoverRef.current =
        selectedCommentId !== null || draftCommentCoord !== null || selectedWpId !== null;
    });

    // Opening a route: the map loads before the room's points sync, so it started wherever the
    // last view was. When the points arrive all at once (none to two or more, which drawing never
    // does), frame the whole route. Drawing the first point, or moving the map, cancels this.
    useEffect(() => {
      // Where the map stays mounted across rooms, a new room counts as starting from nothing; the
      // previous room's points can still be showing for a render, so wait for a different list.
      const previousList = lastWaypointsRef.current;
      lastWaypointsRef.current = waypoints;
      if (prevRoomIdRef.current !== roomId) {
        prevRoomIdRef.current = roomId;
        awaitingRouteFitRef.current = true;
        staleWaypointsRef.current = previousList;
        prevWaypointCountRef.current = 0;
      }
      if (waypoints === staleWaypointsRef.current) return;
      staleWaypointsRef.current = null;
      const prev = prevWaypointCountRef.current;
      prevWaypointCountRef.current = waypoints.length;
      if (!awaitingRouteFitRef.current || prev !== 0 || waypoints.length === 0) return;
      awaitingRouteFitRef.current = false;
      const map = mapRef.current;
      const first = waypoints[0];
      if (!map || !styleLoadedRef.current || waypoints.length < 2 || !first) return;
      const bounds = new maplibregl.LngLatBounds([first.lng, first.lat], [first.lng, first.lat]);
      for (const w of waypoints) bounds.extend([w.lng, w.lat]);
      programmaticMoveDepthRef.current += 1;
      map.once('moveend', () => {
        programmaticMoveDepthRef.current = Math.max(0, programmaticMoveDepthRef.current - 1);
      });
      map.fitBounds(bounds, { padding: unobscuredPadding(), duration: 0, maxZoom: 15.5 });
    }, [waypoints, roomId]);

    // Paint properties sync (only runs when activeColor or isDarkMap changes)
    const syncPaintToMap = useCallback(() => {
      const map = mapRef.current;
      if (!map || !styleLoadedRef.current) return;
      const darkMap = isDarkMapRef.current;
      const color = activeColorRef.current;
      const casingColor = darkMap ? '#0b1120' : '#ffffff';

      if (map.getLayer('variants-bg-casing')) {
        map.setPaintProperty('variants-bg-casing', 'line-color', casingColor);
      }
      if (map.getLayer('route-casing')) {
        map.setPaintProperty('route-casing', 'line-color', casingColor);
      }
      if (map.getLayer('route-snapped')) {
        map.setPaintProperty('route-snapped', 'line-color', color);
      }
      if (map.getLayer('route-manual')) {
        map.setPaintProperty('route-manual', 'line-color', color);
      }
      if (map.getLayer('import-ghost-line')) {
        map.setPaintProperty('import-ghost-line', 'line-color', darkMap ? '#e2e8f0' : '#334155');
      }
      overlayRef.current?.setDarkMode(darkMap);
    }, []);

    // Active route source incremental diff sync (Phase 2a)
    const syncActiveRouteToMap = useCallback(() => {
      const map = mapRef.current;
      if (!map || !styleLoadedRef.current) return;
      ensureRouteLayers(map, activeColorRef.current, isDarkMapRef.current);
      const src = map.getSource('route') as maplibregl.GeoJSONSource | undefined;
      if (!src) return;

      const curSegments = segmentsRef.current;
      const curWaypoints = waypointsRef.current;
      const nextMap = new Map<string, RouteSegment>();

      for (let i = 0; i < curSegments.length; i++) {
        const seg = curSegments[i];
        if (!seg || seg.coords.length < 2) continue;
        // Key by destination waypoint id from current waypoint list (unique even on laps / out-and-back)
        const nextWp = curWaypoints[i + 1];
        const featureId =
          curSegments.length === curWaypoints.length - 1 && nextWp
            ? nextWp.id
            : `${seg.toId}:${i}`;
        nextMap.set(featureId, seg);
      }

      if (!routeInitializedRef.current) {
        const features: GeoJSON.Feature[] = [];
        for (const [id, seg] of nextMap.entries()) {
          features.push(makeRouteFeature(id, seg));
        }
        src.setData({ type: 'FeatureCollection', features });
        renderedRouteRef.current = nextMap;
        routeInitializedRef.current = true;
        return;
      }

      const prevMap = renderedRouteRef.current;
      const remove: string[] = [];
      const add: GeoJSON.Feature[] = [];
      const update: maplibregl.GeoJSONFeatureDiff[] = [];

      for (const id of prevMap.keys()) {
        if (!nextMap.has(id)) {
          remove.push(id);
        }
      }

      for (const [id, seg] of nextMap.entries()) {
        const prev = prevMap.get(id);
        if (!prev) {
          add.push(makeRouteFeature(id, seg));
        } else if (prev !== seg) {
          update.push({
            id,
            newGeometry: makeLineGeometry(seg),
            addOrUpdateProperties: [{ key: 'mode', value: seg.mode }],
          });
        }
      }

      if (remove.length > 0 || add.length > 0 || update.length > 0) {
        const diff: maplibregl.GeoJSONSourceDiff = {};
        if (remove.length > 0) diff.remove = remove;
        if (add.length > 0) diff.add = add;
        if (update.length > 0) diff.update = update;
        src.updateData(diff);
        renderedRouteRef.current = nextMap;
      }
    }, []);

    // Background inactive variants incremental diff sync (Phase 2a)
    const syncBackgroundVariantsToMap = useCallback(() => {
      const map = mapRef.current;
      if (!map || !styleLoadedRef.current) return;
      ensureRouteLayers(map, activeColorRef.current, isDarkMapRef.current);
      const src = map.getSource('variants-bg') as maplibregl.GeoJSONSource | undefined;
      if (!src) return;

      const nextMap = new Map<
        string,
        { seg: RouteSegment; variantId: string; color: string; name: string }
      >();

      for (const v of inactiveVariantsRef.current) {
        for (let i = 0; i < v.segments.length; i++) {
          const seg = v.segments[i];
          if (!seg || seg.coords.length < 2) continue;
          const nextWp = v.waypoints[i + 1];
          const wpKey =
            v.segments.length === v.waypoints.length - 1 && nextWp
              ? nextWp.id
              : String(i);
          const featureId = `${v.id}:${wpKey}`;
          nextMap.set(featureId, { seg, variantId: v.id, color: v.color, name: v.name });
        }
      }

      if (!bgInitializedRef.current) {
        const features: GeoJSON.Feature[] = [];
        for (const [id, entry] of nextMap.entries()) {
          features.push(makeBgFeature(id, entry.variantId, entry.color, entry.name, entry.seg));
        }
        src.setData({ type: 'FeatureCollection', features });
        renderedBgRef.current = new Map(
          Array.from(nextMap.entries()).map(([k, v]) => [
            k,
            { seg: v.seg, color: v.color, name: v.name },
          ])
        );
        bgInitializedRef.current = true;
        return;
      }

      const prevMap = renderedBgRef.current;
      const remove: string[] = [];
      const add: GeoJSON.Feature[] = [];
      const update: maplibregl.GeoJSONFeatureDiff[] = [];

      for (const id of prevMap.keys()) {
        if (!nextMap.has(id)) remove.push(id);
      }

      for (const [id, entry] of nextMap.entries()) {
        const prev = prevMap.get(id);
        if (!prev) {
          add.push(makeBgFeature(id, entry.variantId, entry.color, entry.name, entry.seg));
        } else if (
          prev.seg !== entry.seg ||
          prev.color !== entry.color ||
          prev.name !== entry.name
        ) {
          update.push({
            id,
            newGeometry: makeLineGeometry(entry.seg),
            addOrUpdateProperties: [
              { key: 'variantId', value: entry.variantId },
              { key: 'color', value: entry.color },
              { key: 'name', value: entry.name },
            ],
          });
        }
      }

      if (remove.length > 0 || add.length > 0 || update.length > 0) {
        const diff: maplibregl.GeoJSONSourceDiff = {};
        if (remove.length > 0) diff.remove = remove;
        if (add.length > 0) diff.add = add;
        if (update.length > 0) diff.update = update;
        src.updateData(diff);
        renderedBgRef.current = new Map(
          Array.from(nextMap.entries()).map(([k, v]) => [
            k,
            { seg: v.seg, color: v.color, name: v.name },
          ])
        );
      }
    }, []);

    const setDragPreviewLine = useCallback((coords: [number, number][] | null) => {
      const overlay = overlayRef.current;
      if (!overlay) return;
      if (!coords || coords.length < 2) {
        overlay.setLines('drag', []);
      } else {
        const dragColor = isDarkMapRef.current ? '#f8fafc' : '#0f172a';
        overlay.setLines('drag', [{ coords, color: dragColor }]);
      }
    }, []);

    const userLocationRef = useRef<[number, number] | null>(null);

    // Imported-track ghost line (whole-source replace; it changes only on import/dismiss)
    const importGhostRef = useRef(importGhost);
    const syncImportGhostToMap = useCallback(() => {
      const map = mapRef.current;
      if (!map || !styleLoadedRef.current) return;
      const src = map.getSource('import-ghost') as maplibregl.GeoJSONSource | undefined;
      if (!src) return;
      const coords = importGhostRef.current;
      src.setData(
        coords && coords.length >= 2
          ? {
              type: 'FeatureCollection',
              features: [
                { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coords } },
              ],
            }
          : emptyFeatureCollection()
      );
    }, []);

    useEffect(() => {
      importGhostRef.current = importGhost;
      syncImportGhostToMap();
    }, [importGhost, syncImportGhostToMap]);

    // Distance markers (whole-source replace; recomputed from the active route's geometry)
    const distanceMarkerUnitRef = useRef(distanceMarkerUnit);
    const syncDistanceMarkersToMap = useCallback(() => {
      const map = mapRef.current;
      if (!map || !styleLoadedRef.current) return;
      const markerUnit = distanceMarkerUnitRef.current;
      setDistanceMarkers(
        map,
        markerUnit ? buildDistanceMarkers(segmentsRef.current, markerUnit) : [],
        activeColorRef.current,
        isDarkMapRef.current
      );
    }, []);

    useEffect(() => {
      distanceMarkerUnitRef.current = distanceMarkerUnit;
      syncDistanceMarkersToMap();
    }, [distanceMarkerUnit, segments, activeColor, isDarkMap, syncDistanceMarkersToMap]);

    const syncUserLocationToMap = useCallback(() => {
      const map = mapRef.current;
      if (!map || !styleLoadedRef.current) return;
      const src = map.getSource('user-location') as maplibregl.GeoJSONSource | undefined;
      if (!src) return;
      const loc = userLocationRef.current;
      if (!loc) {
        src.setData(emptyFeatureCollection());
      } else {
        src.setData({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: {},
              geometry: { type: 'Point', coordinates: loc },
            },
          ],
        });
      }
    }, []);

    // Expose imperative map controls including zero-render hover dot (Phase 2c)
    useImperativeHandle(
      ref,
      () => ({
        zoomIn: () => mapRef.current?.zoomIn({ duration: 220 }),
        zoomOut: () => mapRef.current?.zoomOut({ duration: 220 }),
        resetNorth: () => mapRef.current?.easeTo({ bearing: 0, pitch: 0, duration: 300 }),
        getMap: () => mapRef.current,
        setHoverPoint: (lngLat: [number, number] | null) => {
          overlayRef.current?.setDot(lngLat, activeColorRef.current);
        },
        centerOn: (lng: number, lat: number, opts: { zoom?: number; duration: number }) => {
          const map = mapRef.current;
          if (!map) return;
          const pad = unobscuredPadding();
          map.easeTo({
            center: [lng, lat],
            zoom: opts.zoom,
            duration: opts.duration,
            offset: [(pad.left - pad.right) / 2, (pad.top - pad.bottom) / 2],
          });
        },
        clearUserLocation: () => {
          userLocationRef.current = null;
          syncUserLocationToMap();
        },
        fitCoords: (coords: [number, number][]) => {
          const map = mapRef.current;
          const first = coords[0];
          if (!map || !first) return;
          const bounds = new maplibregl.LngLatBounds(first, first);
          for (const p of coords) bounds.extend(p);
          map.fitBounds(bounds, {
            padding: unobscuredPadding(),
            duration: 500,
            maxZoom: 16,
          });
        },
        fitRoute: () => {
          const map = mapRef.current;
          if (!map) return;
          const pts: [number, number][] = [];
          for (const s of segmentsRef.current) {
            for (const [lng, lat] of s.coords) pts.push([lng, lat]);
          }
          if (pts.length === 0) {
            for (const w of waypointsRef.current) pts.push([w.lng, w.lat]);
          }
          if (pts.length === 0) return;
          if (pts.length === 1) {
            map.flyTo({ center: pts[0], zoom: 14, duration: 500 });
            return;
          }
          const bounds = new maplibregl.LngLatBounds(pts[0], pts[0]);
          for (const p of pts) bounds.extend(p);
          map.fitBounds(bounds, {
            padding: unobscuredPadding(),
            duration: 500,
            maxZoom: 16,
          });
        },
      }),
      [syncUserLocationToMap]
    );

    // Imperative transient overlay & cursor animation triggers exposed to map listeners
    const wakeAnimationsRef = useRef<() => void>(() => {});

    // Initialize MapLibre GL map once
    useEffect(() => {
      if (!containerRef.current || mapRef.current) return;

      const initialWaypoints = waypointsRef.current;
      const firstInitialWp = initialWaypoints[0];
      const savedLoc = loadSavedLocation();
      const initialCenter: [number, number] = firstInitialWp
        ? [firstInitialWp.lng, firstInitialWp.lat]
        : savedLoc ?? DEFAULT_CENTER;

      const isMobileViewport = window.innerWidth <= 900;
      const map = new maplibregl.Map({
        container: containerRef.current,
        style: resolveMapStyle(basemap, apiKeys, isDark),
        center: initialCenter,
        zoom: DEFAULT_ZOOM,
        attributionControl: false,
        fadeDuration: 100,
        pixelRatio: isMobileViewport
          ? Math.min(window.devicePixelRatio || 1, 2)
          : window.devicePixelRatio || 1,
      });

      map.addControl(
        new maplibregl.AttributionControl({ compact: true }),
        isMobileViewport ? 'bottom-right' : 'bottom-left'
      );
      if (isMobileViewport) {
        // Phone: put the (i) inside the locate/layers pill instead of on its own row.
        const attrib = containerRef.current.querySelector('.maplibregl-ctrl-attrib');
        const slot = document.getElementById('map-attrib-slot');
        if (attrib && slot) slot.appendChild(attrib);
      }

      mapRef.current = map;
      setProLayersMap(map);
      const overlay = new MapOverlay(map);
      overlay.setDarkMode(isDarkMapRef.current);
      overlayRef.current = overlay;

      let userHasInteracted = false;
      let initialViewportResolved = false;

      const onStyleReady = () => {
        styleLoadedRef.current = true;
        const hadSources = Boolean(map.getSource('route') && map.getSource('variants-bg'));
        ensureRouteLayers(map, activeColorRef.current, isDarkMapRef.current);
        syncPaintToMap();

        if (!hadSources) {
          routeInitializedRef.current = false;
          bgInitializedRef.current = false;
        }
        syncActiveRouteToMap();
        syncBackgroundVariantsToMap();
        syncUserLocationToMap();
        syncImportGhostToMap();
        syncDistanceMarkersToMap();

        // Keep compact attribution collapsed to the clean (i) button by default on all viewports
        const attribEl = document.querySelector('.maplibregl-ctrl-attrib');
        attribEl?.classList.remove('maplibregl-compact-show');
        attribEl?.removeAttribute('open');

        if (!initialViewportResolved) {
          initialViewportResolved = true;
          const wps = waypointsRef.current;
          const firstWp = wps[0];
          if (wps.length > 0) awaitingRouteFitRef.current = false;
          if (wps.length >= 2 && firstWp) {
            const bounds = new maplibregl.LngLatBounds(
              [firstWp.lng, firstWp.lat],
              [firstWp.lng, firstWp.lat]
            );
            for (const w of wps) bounds.extend([w.lng, w.lat]);
            map.fitBounds(bounds, {
              padding: unobscuredPadding(),
              duration: 0,
              maxZoom: 15.5,
            });
          } else if (wps.length === 0 && 'geolocation' in navigator) {
            navigator.geolocation.getCurrentPosition(
              (pos) => {
                const lng = pos.coords.longitude;
                const lat = pos.coords.latitude;
                userLocationRef.current = [lng, lat];
                saveLastLocation(lng, lat);
                syncUserLocationToMap();
                if (!userHasInteracted && waypointsRef.current.length === 0 && mapRef.current) {
                  const m = mapRef.current;
                  programmaticMoveDepthRef.current += 1;
                  m.once('moveend', () => {
                    programmaticMoveDepthRef.current = Math.max(
                      0,
                      programmaticMoveDepthRef.current - 1
                    );
                  });
                  m.flyTo({
                    center: [lng, lat],
                    zoom: 13.8,
                    duration: 600,
                  });
                }
              },
              () => {
                // Permission denied or unavailable — stay on saved location or Perth, Australia
              },
              { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 }
            );
          }
        }
      };

      // Register on `style.load` only (avoid duplicate initial sync from `load` + `style.load`)
      map.on('style.load', onStyleReady);
      // Heatmap layers (Pro): after onStyleReady, so they are inserted beneath the route layers.
      heatmapLayersRef.current = new HeatmapLayers(map, isDarkMapRef.current || basemap === 'satellite');
      // The athlete's own Strava runs (free, owner-only view): same placement as the heatmap.
      stravaLayersRef.current = new StravaLayers(map, isDarkMapRef.current || basemap === 'satellite');

      // MapLibre's AttributionControl adds `maplibregl-compact-show` when the first source metadata
      // arrives (`sourcedata`); collapse it once automatically so it starts minimized to (i).
      const onInitialAttribution = () => {
        const attribEl = document.querySelector('.maplibregl-ctrl-attrib');
        if (!attribEl || !attribEl.classList.contains('maplibregl-compact-show')) return;
        attribEl.classList.remove('maplibregl-compact-show');
        attribEl.removeAttribute('open');
        map.off('sourcedata', onInitialAttribution);
      };
      map.on('sourcedata', onInitialAttribution);

      const broadcastViewport = () => {
        if (presenceStore.getOthers().length === 0) return;
        const c = map.getCenter();
        updatePresenceRef.current({
          viewport: {
            lng: c.lng,
            lat: c.lat,
            zoom: map.getZoom(),
            bearing: map.getBearing(),
            pitch: map.getPitch(),
          },
        });
      };

      // Single mousemove handler: cursor presence broadcast + 1-per-frame hit-test for route hover cursor
      let lastCursorBroadcast = 0;
      let hoverHitRaf = 0;
      let lastPointerPoint: maplibregl.Point | null = null;

      map.on('mousemove', (e) => {
        if (presenceStore.getOthers().length > 0 || chaosModeRef.current) {
          const now = performance.now();
          if (now - lastCursorBroadcast >= 33) {
            lastCursorBroadcast = now;
            updatePresenceRef.current({
              cursor: { lng: e.lngLat.lng, lat: e.lngLat.lat },
            });
          }
        }

        // Throttled 20px box queryRenderedFeatures replacing route-hit & variants-bg-hit layers (Phase 2a)
        lastPointerPoint = e.point;
        if (!hoverHitRaf) {
          hoverHitRaf = window.requestAnimationFrame(() => {
            hoverHitRaf = 0;
            const pt = lastPointerPoint;
            if (!pt || !styleLoadedRef.current) return;
            const box: [maplibregl.PointLike, maplibregl.PointLike] = [
              [pt.x - 10, pt.y - 10],
              [pt.x + 10, pt.y + 10],
            ];
            let nextCursor = '';
            if (isProOverlayHit(map, box)) nextCursor = 'pointer';
            if (activeToolRef.current === 'draw' && map.getLayer('route-casing')) {
              const routeHits = map.queryRenderedFeatures(box, { layers: ['route-casing'] });
              if (routeHits.length > 0) nextCursor = 'copy';
            }
            if (!nextCursor && !chaosModeRef.current && map.getLayer('variants-bg-line')) {
              const bgHits = map.queryRenderedFeatures(box, { layers: ['variants-bg-line'] });
              if (bgHits.length > 0) nextCursor = 'pointer';
            }
            const canvas = map.getCanvas();
            if (canvas.style.cursor !== nextCursor) {
              canvas.style.cursor = nextCursor;
            }
          });
        }
      });

      const containerEl = containerRef.current;
      const wpMarkers = waypointMarkersRef.current;
      const cmtMarkers = commentMarkersRef.current;
      const renderedRoute = renderedRouteRef.current;
      const renderedBg = renderedBgRef.current;

      const onPointerLeave = () => {
        if (presenceStore.getOthers().length === 0 && !chaosModeRef.current) return;
        updatePresenceRef.current({ cursor: null });
      };
      containerEl.addEventListener('pointerleave', onPointerLeave);

      // Leader viewport broadcast at ~13 Hz + guaranteed final broadcast on moveend (Phase 3e)
      let lastViewportBroadcast = 0;
      let pendingProjectionRaf = 0;
      map.on('move', () => {
        wakeAnimationsRef.current();
        if (hasOpenPopoverRef.current && !pendingProjectionRaf) {
          pendingProjectionRaf = window.requestAnimationFrame(() => {
            pendingProjectionRaf = 0;
            setProjectionTick((t) => (t + 1) % 100000);
          });
        }
        if (presenceStore.getOthers().length === 0) return;
        const now = performance.now();
        if (now - lastViewportBroadcast >= 75) {
          lastViewportBroadcast = now;
          broadcastViewport();
        }
      });

      map.on('moveend', () => {
        lastViewportBroadcast = performance.now();
        broadcastViewport();
      });

      map.on('movestart', (e) => {
        if (e.originalEvent) {
          userHasInteracted = true;
          awaitingRouteFitRef.current = false;
          if (followingIdRef.current !== null && programmaticMoveDepthRef.current === 0) {
            onStopFollowingRef.current();
          }
        }
      });

      // A tap on the map while a menu or popover is open only closes it (each closes itself on an
      // outside pointerdown); it must not also add a waypoint. Captured before those close.
      map.getCanvasContainer().addEventListener(
        'pointerdown',
        () => {
          if (document.querySelector(OPEN_MENU_SELECTOR)) {
            suppressNextMapClickUntilRef.current = performance.now() + 1500;
          }
        },
        { capture: true }
      );

      // Main map click handler: draw waypoint, insert on route line (20px box), switch variant, or drop comment pin
      map.on('click', (e) => {
        if (performance.now() < suppressNextMapClickUntilRef.current) {
          suppressNextMapClickUntilRef.current = 0;
          setSelectedWpId(null);
          return;
        }
        // Pro overlay features (water/toilets/cafes) handle their own clicks in MapProLayers.
        if (isProOverlayHit(map, e.point)) return;
        // Placing a heatmap privacy zone takes the click instead of the active tool.
        if (heatmapLayersRef.current?.consumeClick(e.lngLat)) return;

        setSelectedWpId(null);

        if (activeToolRef.current === 'comment') {
          setSelectedCommentId(null);
          setDraftCommentCoord({ lng: e.lngLat.lng, lat: e.lngLat.lat });
          return;
        }

        setSelectedCommentId(null);
        setDraftCommentCoord(null);

        const hitBox: [maplibregl.PointLike, maplibregl.PointLike] = [
          [e.point.x - 10, e.point.y - 10],
          [e.point.x + 10, e.point.y + 10],
        ];

        // Check if clicking directly on active route polyline to insert a shaping point
        const hitFeatures = map.getLayer('route-casing')
          ? map.queryRenderedFeatures(hitBox, { layers: ['route-casing'] })
          : [];
        if (
          activeToolRef.current === 'draw' &&
          hitFeatures.length > 0 &&
          segmentsRef.current.length > 0
        ) {
          const closest = findClosestSegmentIndex(
            e.lngLat.lng,
            e.lngLat.lat,
            segmentsRef.current
          );
          if (closest) {
            insertWaypointAtRef.current(closest.segmentIndex + 1, e.lngLat.lng, e.lngLat.lat);
            return;
          }
        }

        // Check if clicking on an inactive variant line to switch to it (in non-Chaos mode)
        if (!chaosModeRef.current && map.getLayer('variants-bg-line')) {
          const bgHits = map.queryRenderedFeatures(hitBox, { layers: ['variants-bg-line'] });
          const targetVarId = bgHits[0]?.properties?.variantId;
          if (typeof targetVarId === 'string' && targetVarId !== activeVariantIdRef.current) {
            setActiveVariantIdRef.current(targetVarId);
            return;
          }
        }

        if (activeToolRef.current !== 'draw') {
          // A tap that would have added a point on a locked route: say why nothing happened.
          if (routeLockBlocksDrawRef.current) window.dispatchEvent(new Event(ROUTE_LOCKED_EVENT));
          else if (viewFirstBlocksDrawRef.current) {
            window.dispatchEvent(new Event(VIEW_FIRST_BLOCKED_EVENT));
          }
          return;
        }

        addWaypointRef.current(e.lngLat.lng, e.lngLat.lat);
      });

      return () => {
        if (pendingProjectionRaf) window.cancelAnimationFrame(pendingProjectionRaf);
        if (hoverHitRaf) window.cancelAnimationFrame(hoverHitRaf);
        containerEl.removeEventListener('pointerleave', onPointerLeave);
        wpMarkers.forEach((m) => m.remove());
        wpMarkers.clear();
        cmtMarkers.forEach((m) => m.remove());
        cmtMarkers.clear();
        overlay.dispose();
        overlayRef.current = null;
        heatmapLayersRef.current?.dispose();
        heatmapLayersRef.current = null;
        stravaLayersRef.current?.dispose();
        stravaLayersRef.current = null;
        map.remove();
        mapRef.current = null;
        setProLayersMap(null);
        styleLoadedRef.current = false;
        routeInitializedRef.current = false;
        bgInitializedRef.current = false;
        renderedRoute.clear();
        renderedBg.clear();
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Switch basemap while preserving route sources and layers via transformStyle (Phase 2d)
    const styleKey = `${basemap}|${isDarkMap ? 'dark' : 'light'}|${apiKeys.mapboxToken}|${apiKeys.stadiaApiKey}`;
    const prevStyleKeyRef = useRef(styleKey);
    useEffect(() => {
      if (prevStyleKeyRef.current === styleKey) return;
      prevStyleKeyRef.current = styleKey;
      const map = mapRef.current;
      if (!map) return;
      styleLoadedRef.current = false;
      // Force full re-seed on next style.load since transformStyle snapshots initial source specs, not updateData diffs
      routeInitializedRef.current = false;
      bgInitializedRef.current = false;
      renderedRouteRef.current.clear();
      renderedBgRef.current.clear();

      const nextStyle = resolveMapStyle(basemap, apiKeys, isDark);
      map.setStyle(nextStyle, {
        transformStyle: (previousStyle, incomingStyle) => {
          if (!previousStyle) return incomingStyle;
          const preservedSources: Record<string, maplibregl.SourceSpecification> = {};
          for (const [id, spec] of Object.entries(previousStyle.sources ?? {})) {
            if (PRESERVED_SOURCE_IDS.has(id)) {
              preservedSources[id] = spec;
            }
          }
          const preservedLayers = (previousStyle.layers ?? []).filter((l) =>
            PRESERVED_LAYER_IDS.has(l.id)
          );
          return {
            ...incomingStyle,
            sources: { ...incomingStyle.sources, ...preservedSources },
            layers: [...incomingStyle.layers, ...preservedLayers],
          };
        },
      });
    }, [styleKey, basemap, apiKeys, isDark]);

    useEffect(() => {
      heatmapLayersRef.current?.setBright(isDarkMap || basemap === 'satellite');
      stravaLayersRef.current?.setBright(isDarkMap || basemap === 'satellite');
    }, [isDarkMap, basemap]);

    // Split MapLibre sync effects (Phase 2a):
    // 1) Paint properties only
    useEffect(() => {
      syncPaintToMap();
    }, [activeColor, isDarkMap, syncPaintToMap]);

    // 2) Active route geometry diff (depends ONLY on segments, never waypoints!)
    useEffect(() => {
      syncActiveRouteToMap();
    }, [segments, syncActiveRouteToMap]);

    // 3) Background inactive variants diff (only runs when inactiveVariants changes!)
    useEffect(() => {
      syncBackgroundVariantsToMap();
    }, [inactiveVariants, syncBackgroundVariantsToMap]);

    // Imperative Presence Engine: remote cursors, remote drag rubber bands, Chaos tethers, and Follow Mode (Phases 2b & 3e)
    useEffect(() => {
      const cursorDomMap = new Map<string, CursorDomEntry>();
      const cursorSmoothMap = new Map<
        string,
        { curLng: number; curLat: number; targetLng: number; targetLat: number }
      >();

      let cursorRafId = 0;
      let lastCursorFrameTs = 0;
      let followRafId = 0;
      let lastFollowFrameTs = 0;

      const syncRemoteDragAndTethers = () => {
        const overlay = overlayRef.current;
        if (!overlay) return;

        const others = presenceStore.getOthers();
        const curWps = waypointsRef.current;
        const curVarId = activeVariantIdRef.current;
        const isChaos = chaosModeRef.current;

        // Remote drag previews -> SVG overlay (zero GeoJSON worker calls!)
        const remoteDragLines: OverlayLine[] = [];
        for (const peer of others) {
          const { draggingWaypointId, draggingCoord, color } = peer.presence;
          if (
            !draggingWaypointId ||
            !draggingCoord ||
            peer.presence.activeVariantId !== curVarId
          ) {
            continue;
          }
          const idx = curWps.findIndex((w) => w.id === draggingWaypointId);
          if (idx === -1) continue;
          const coords: [number, number][] = [];
          const prevWp = idx > 0 ? curWps[idx - 1] : undefined;
          if (prevWp) coords.push([prevWp.lng, prevWp.lat]);
          coords.push([draggingCoord.lng, draggingCoord.lat]);
          const nextWp = idx < curWps.length - 1 ? curWps[idx + 1] : undefined;
          if (nextWp) {
            coords.push([nextWp.lng, nextWp.lat]);
          }
          if (coords.length >= 2) {
            remoteDragLines.push({ coords, color });
          }
        }
        overlay.setLines('remoteDrag', remoteDragLines);

        // Chaos Mode tethers -> SVG overlay (zero GeoJSON worker calls!)
        const tailWp = curWps[curWps.length - 1];
        if (!isChaos || !tailWp) {
          overlay.setLines('tethers', []);
          return;
        }

        const tetherLines: OverlayLine[] = [];
        for (const peer of others) {
          const key = String(peer.connectionId);
          const smooth = cursorSmoothMap.get(key);
          const cur = smooth
            ? { lng: smooth.curLng, lat: smooth.curLat }
            : peer.presence.cursor;
          if (
            cur &&
            peer.presence.activeTool === 'draw' &&
            !peer.presence.draggingWaypointId
          ) {
            tetherLines.push({
              coords: [
                [tailWp.lng, tailWp.lat],
                [cur.lng, cur.lat],
              ],
              color: peer.presence.color,
            });
          }
        }

        const selfP = presenceStore.getSelf();
        if (
          selfP.cursor &&
          activeToolRef.current === 'draw' &&
          !selfP.draggingWaypointId
        ) {
          tetherLines.push({
            coords: [
              [tailWp.lng, tailWp.lat],
              [selfP.cursor.lng, selfP.cursor.lat],
            ],
            color: selfP.color,
          });
        }
        overlay.setLines('tethers', tetherLines);
      };

      const reconcileCursorElements = () => {
        const layer = cursorsLayerRef.current;
        if (!layer) return;
        const others = presenceStore.getOthers();
        const activeKeys = new Set<string>();

        for (const peer of others) {
          const key = String(peer.connectionId);
          activeKeys.add(key);
          const isMoving = Boolean(peer.presence.draggingWaypointId);
          let entry = cursorDomMap.get(key);
          if (!entry) {
            entry = createCursorDomEntry(peer.presence.color, peer.presence.name, isMoving);
            cursorDomMap.set(key, entry);
            layer.appendChild(entry.root);
          } else {
            if (entry.lastColor !== peer.presence.color) {
              entry.lastColor = peer.presence.color;
              entry.pathEl.setAttribute('fill', peer.presence.color);
              entry.tagEl.style.backgroundColor = peer.presence.color;
            }
            if (entry.lastName !== peer.presence.name) {
              entry.lastName = peer.presence.name;
              entry.nameEl.textContent = peer.presence.name;
            }
            if (entry.lastMoving !== isMoving) {
              entry.lastMoving = isMoving;
              entry.movingEl.style.display = isMoving ? '' : 'none';
            }
          }
        }

        for (const [key, entry] of cursorDomMap.entries()) {
          if (!activeKeys.has(key)) {
            entry.root.remove();
            cursorDomMap.delete(key);
            cursorSmoothMap.delete(key);
          }
        }
      };

      const tickCursors = (now: number) => {
        cursorRafId = 0;
        const m = mapRef.current;
        if (!m) return;

        const dt = lastCursorFrameTs > 0 ? Math.max(1, Math.min(100, now - lastCursorFrameTs)) : 16;
        lastCursorFrameTs = now;
        const k = 1 - Math.exp(-dt / 60);

        const others = presenceStore.getOthers();
        let anyStillMoving = false;

        for (const peer of others) {
          const key = String(peer.connectionId);
          const entry = cursorDomMap.get(key);
          if (!entry) continue;

          const target = peer.presence.cursor;
          if (!target) {
            entry.root.style.opacity = '0';
            cursorSmoothMap.delete(key);
            continue;
          }

          let st = cursorSmoothMap.get(key);
          if (!st) {
            st = {
              curLng: target.lng,
              curLat: target.lat,
              targetLng: target.lng,
              targetLat: target.lat,
            };
            cursorSmoothMap.set(key, st);
          } else {
            st.targetLng = target.lng;
            st.targetLat = target.lat;
            st.curLng += (st.targetLng - st.curLng) * k;
            st.curLat += (st.targetLat - st.curLat) * k;
          }

          const curPt = m.project([st.curLng, st.curLat]);
          const targetPt = m.project([st.targetLng, st.targetLat]);
          const distPx = Math.hypot(curPt.x - targetPt.x, curPt.y - targetPt.y);

          if (distPx <= 0.25) {
            st.curLng = st.targetLng;
            st.curLat = st.targetLat;
            entry.root.style.opacity = '1';
            entry.root.style.transform = `translate3d(${targetPt.x.toFixed(1)}px, ${targetPt.y.toFixed(1)}px, 0)`;
          } else {
            anyStillMoving = true;
            entry.root.style.opacity = '1';
            entry.root.style.transform = `translate3d(${curPt.x.toFixed(1)}px, ${curPt.y.toFixed(1)}px, 0)`;
          }
        }

        syncRemoteDragAndTethers();

        if (anyStillMoving) {
          cursorRafId = window.requestAnimationFrame(tickCursors);
        } else {
          lastCursorFrameTs = 0;
        }
      };

      const startCursorLoop = () => {
        if (cursorRafId) return;
        lastCursorFrameTs = 0;
        cursorRafId = window.requestAnimationFrame(tickCursors);
      };

      // Time-based follow-mode camera smoothing using map.jumpTo (Phase 3e)
      const tickFollow = (now: number) => {
        followRafId = 0;
        const m = mapRef.current;
        const followTargetId = followingIdRef.current;
        if (!m || followTargetId === null) {
          lastFollowFrameTs = 0;
          return;
        }

        const peer = presenceStore.getOthers().find((o) => o.connectionId === followTargetId);
        const vp = peer?.presence.viewport;
        if (!vp) {
          lastFollowFrameTs = 0;
          return;
        }

        const dt = lastFollowFrameTs > 0 ? Math.max(1, Math.min(100, now - lastFollowFrameTs)) : 16;
        lastFollowFrameTs = now;
        const k = 1 - Math.exp(-dt / 60);

        const c = m.getCenter();
        const curZoom = m.getZoom();
        const curBearing = m.getBearing();
        const curPitch = m.getPitch();

        const dLng = vp.lng - c.lng;
        const dLat = vp.lat - c.lat;
        const dZoom = vp.zoom - curZoom;
        const dBearing = shortestBearingDelta(curBearing, vp.bearing);
        const dPitch = vp.pitch - curPitch;

        const curScreen = m.project([c.lng, c.lat]);
        const targetScreen = m.project([vp.lng, vp.lat]);
        const centerDistPx = Math.hypot(curScreen.x - targetScreen.x, curScreen.y - targetScreen.y);

        const withinTol =
          centerDistPx <= 0.35 &&
          Math.abs(dZoom) <= 0.004 &&
          Math.abs(dBearing) <= 0.15 &&
          Math.abs(dPitch) <= 0.15;

        programmaticMoveDepthRef.current += 1;
        try {
          if (withinTol) {
            m.jumpTo({
              center: [vp.lng, vp.lat],
              zoom: vp.zoom,
              bearing: vp.bearing,
              pitch: vp.pitch,
            });
          } else {
            m.jumpTo({
              center: [c.lng + dLng * k, c.lat + dLat * k],
              zoom: curZoom + dZoom * k,
              bearing: curBearing + dBearing * k,
              pitch: curPitch + dPitch * k,
            });
          }
        } finally {
          programmaticMoveDepthRef.current = Math.max(0, programmaticMoveDepthRef.current - 1);
        }

        if (!withinTol) {
          followRafId = window.requestAnimationFrame(tickFollow);
        } else {
          lastFollowFrameTs = 0;
        }
      };

      const startFollowLoop = () => {
        if (followingIdRef.current === null || followRafId) return;
        lastFollowFrameTs = 0;
        followRafId = window.requestAnimationFrame(tickFollow);
      };

      const onPresenceOrMapWake = () => {
        reconcileCursorElements();
        syncRemoteDragAndTethers();
        if (presenceStore.getOthers().length > 0) {
          startCursorLoop();
        }
        if (followingIdRef.current !== null) {
          startFollowLoop();
        }
      };

      wakeAnimationsRef.current = onPresenceOrMapWake;
      const unsub = presenceStore.subscribe(onPresenceOrMapWake);
      onPresenceOrMapWake();

      return () => {
        unsub();
        wakeAnimationsRef.current = () => {};
        if (cursorRafId) window.cancelAnimationFrame(cursorRafId);
        if (followRafId) window.cancelAnimationFrame(followRafId);
        for (const entry of cursorDomMap.values()) {
          entry.root.remove();
        }
        cursorDomMap.clear();
        cursorSmoothMap.clear();
        overlayRef.current?.setLines('remoteDrag', []);
        overlayRef.current?.setLines('tethers', []);
      };
    }, [presenceStore]);

    // Wake transient overlays / follow loop when relevant React props change
    useEffect(() => {
      wakeAnimationsRef.current();
    }, [waypoints, activeVariantId, meta.chaosMode, activeTool, followingId]);

    // Track which waypoints are currently soft-locked by another peer (disabled in Chaos Mode).
    const emptyLocksRef = useRef(new Map<string, { name: string; color: string }>());
    const peerLocksByWpId = useMemo(() => {
      if (meta.chaosMode || slowOthers.length === 0) return emptyLocksRef.current;
      let map: Map<string, { name: string; color: string }> | null = null;
      for (const peer of slowOthers) {
        if (peer.draggingWaypointId && peer.activeVariantId === activeVariantId) {
          if (!map) map = new Map();
          map.set(peer.draggingWaypointId, {
            name: peer.name,
            color: peer.color,
          });
        }
      }
      return map ?? emptyLocksRef.current;
    }, [slowOthers, activeVariantId, meta.chaosMode]);

    // Reconcile draggable Waypoint markers
    useEffect(() => {
      const map = mapRef.current;
      if (!map) return;

      const existing = waypointMarkersRef.current;
      const keepIds = new Set(waypoints.map((w) => w.id));

      for (const [id, marker] of existing.entries()) {
        if (!keepIds.has(id)) {
          // If a peer deletes or clears the waypoint we are actively dragging, tear down drag state & presence cleanly
          const curDrag = dragStateRef.current;
          if (curDrag.kind === 'dragging' && curDrag.wpId === id) {
            dragStateRef.current = { kind: 'idle' };
            setDragPreviewLine(null);
            if (curDrag.broadcastSent || presenceStore.getSelf().draggingWaypointId !== null) {
              updatePresenceRef.current({ draggingWaypointId: null, draggingCoord: null });
            }
          } else if (curDrag.kind === 'settling' && curDrag.wpId === id) {
            dragStateRef.current = { kind: 'idle' };
          }
          marker.remove();
          existing.delete(id);
        }
      }

      waypoints.forEach((wp, idx) => {
        const isStart = idx === 0;
        const isEnd = idx === waypoints.length - 1 && waypoints.length > 1;
        const peerLock = peerLocksByWpId.get(wp.id);

        // Clear settling drag lock once the committed waypoint matches (or after safety timeout)
        const curDragState = dragStateRef.current;
        let isPendingDrop = false;
        if (curDragState.kind === 'settling' && curDragState.wpId === wp.id) {
          const settled =
            haversineMeters(wp.lng, wp.lat, curDragState.lng, curDragState.lat) <= 2 ||
            performance.now() - curDragState.ts > 1500;
          if (settled) {
            dragStateRef.current = { kind: 'idle' };
          } else {
            isPendingDrop = true;
          }
        }

        // Visually snap marker onto the routed street/trail vertex so pins don't float off-line
        let displayLng = wp.lng;
        let displayLat = wp.lat;
        const nextSeg = segments[idx];
        const prevSeg = idx > 0 ? segments[idx - 1] : undefined;
        const nextFirst = nextSeg && nextSeg.mode !== 'manual' ? nextSeg.coords[0] : undefined;
        const prevLast =
          prevSeg && prevSeg.mode !== 'manual'
            ? prevSeg.coords[prevSeg.coords.length - 1]
            : undefined;
        if (nextFirst) {
          const [sLng, sLat] = nextFirst;
          if (haversineMeters(wp.lng, wp.lat, sLng, sLat) <= 75) {
            displayLng = sLng;
            displayLat = sLat;
          }
        } else if (prevLast) {
          const [eLng, eLat] = prevLast;
          if (haversineMeters(wp.lng, wp.lat, eLng, eLat) <= 75) {
            displayLng = eLng;
            displayLat = eLat;
          }
        }

        const roleLabel = isStart ? 'Start' : isEnd ? 'Finish' : `Waypoint #${idx + 1}`;
        const tooltip = peerLock
          ? `${peerLock.name} is moving ${roleLabel}`
          : `${roleLabel} · Drag to move or tap for leg mode / delete`;

        // A loop finishes where it starts: nudge the finish flag aside so both stay visible.
        const first = waypoints[0];
        const endOnStart =
          isEnd && first !== undefined && haversineMeters(wp.lng, wp.lat, first.lng, first.lat) < 30;
        const className = [
          'waypoint-marker',
          isStart ? 'start' : isEnd ? 'end' : '',
          endOnStart ? 'end-on-start' : '',
          idx > 0 && wp.modeFromPrev === 'manual' ? 'manual-leg' : '',
          peerLock ? 'locked-by-peer' : '',
        ]
          .filter(Boolean)
          .join(' ');

        const applyMarkerStyle = (dotEl: HTMLElement) => {
          dotEl.className = className;
          dotEl.title = tooltip;
          if (peerLock) {
            dotEl.style.borderColor = peerLock.color;
            dotEl.style.boxShadow = `0 0 0 4px ${peerLock.color}33`;
          } else if (!isStart && !isEnd) {
            dotEl.style.borderColor = activeColor;
            dotEl.style.boxShadow = '';
          } else {
            dotEl.style.borderColor = '';
            dotEl.style.boxShadow = '';
          }
        };

        let marker = existing.get(wp.id);
        if (!marker) {
          const rootEl = document.createElement('div');
          const dotEl = document.createElement('div');
          applyMarkerStyle(dotEl);
          rootEl.appendChild(dotEl);

          marker = new maplibregl.Marker({ element: rootEl, draggable: canEditRoute && !peerLock })
            .setLngLat([displayLng, displayLat])
            .addTo(map);

          let suppressNextMarkerClick = false;
          let lastDragBroadcast = 0;

          marker.on('dragstart', () => {
            suppressNextMarkerClick = false;
            setSelectedWpId(null);
            const pos = marker!.getLngLat();
            const hasPeers = presenceStore.getOthers().length > 0;
            dragStateRef.current = {
              kind: 'dragging',
              wpId: wp.id,
              coord: null,
              didMove: false,
              broadcastSent: hasPeers,
            };
            if (hasPeers) {
              updatePresenceRef.current({
                draggingWaypointId: wp.id,
                draggingCoord: { lng: pos.lng, lat: pos.lat },
              });
            }
          });

          marker.on('drag', () => {
            const ds = dragStateRef.current;
            if (ds.kind !== 'dragging' || ds.wpId !== wp.id) return;
            const pos = marker!.getLngLat();
            ds.didMove = true;
            ds.coord = { lng: pos.lng, lat: pos.lat };

            const curList = waypointsRef.current;
            const curIdx = curList.findIndex((item) => item.id === wp.id);
            if (curIdx === -1) return;
            const preview: [number, number][] = [];
            const prevWp = curIdx > 0 ? curList[curIdx - 1] : undefined;
            const nextWp = curIdx < curList.length - 1 ? curList[curIdx + 1] : undefined;
            if (prevWp) preview.push([prevWp.lng, prevWp.lat]);
            preview.push([pos.lng, pos.lat]);
            if (nextWp) preview.push([nextWp.lng, nextWp.lat]);
            setDragPreviewLine(preview);

            if (presenceStore.getOthers().length > 0) {
              const now = performance.now();
              if (now - lastDragBroadcast > 45) {
                lastDragBroadcast = now;
                ds.broadcastSent = true;
                updatePresenceRef.current({
                  draggingWaypointId: wp.id,
                  draggingCoord: { lng: pos.lng, lat: pos.lat },
                });
              }
            }
          });

          marker.on('dragend', () => {
            const ds = dragStateRef.current;
            const wasDraggingThis = ds.kind === 'dragging' && ds.wpId === wp.id;
            const didMove = wasDraggingThis ? ds.didMove : false;
            const broadcastSent = wasDraggingThis ? ds.broadcastSent : false;
            const finalPos = (wasDraggingThis && ds.coord) || marker!.getLngLat();

            setDragPreviewLine(null);
            // Always clear draggingWaypointId if it was ever broadcast (even if last peer already left!)
            if (broadcastSent || presenceStore.getSelf().draggingWaypointId !== null) {
              updatePresenceRef.current({ draggingWaypointId: null, draggingCoord: null });
            }

            if (didMove) {
              suppressNextMarkerClick = true;
              suppressNextMapClickUntilRef.current = performance.now() + 200;
              dragStateRef.current = {
                kind: 'settling',
                wpId: wp.id,
                lng: finalPos.lng,
                lat: finalPos.lat,
                ts: performance.now(),
              };
              marker!.setLngLat([finalPos.lng, finalPos.lat]);
              moveWaypointRef.current(wp.id, finalPos.lng, finalPos.lat);
              window.setTimeout(() => {
                suppressNextMarkerClick = false;
              }, 80);
            } else {
              dragStateRef.current = { kind: 'idle' };
            }
          });

          const openWpMenu = () => {
            // The menu only holds edits (leg mode, remove), so a viewer has no use for it.
            if (!canEditRef.current) return;
            setSelectedWpId(wp.id);
          };

          dotEl.addEventListener('contextmenu', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            openWpMenu();
          });

          dotEl.addEventListener('click', (ev) => {
            ev.stopPropagation();
            if (suppressNextMarkerClick) return;
            openWpMenu();
          });

          existing.set(wp.id, marker);
        } else {
          const dotEl = marker.getElement().firstElementChild as HTMLElement | null;
          if (dotEl) applyMarkerStyle(dotEl);

          const isActivelyDragging =
            dragStateRef.current.kind === 'dragging' && dragStateRef.current.wpId === wp.id;
          if (isActivelyDragging || isPendingDrop) {
            return;
          }

          marker.setDraggable(canEditRoute && !peerLock);
          const curPos = marker.getLngLat();
          if (
            Math.abs(curPos.lng - displayLng) > 1e-6 ||
            Math.abs(curPos.lat - displayLat) > 1e-6
          ) {
            marker.setLngLat([displayLng, displayLat]);
          }
        }
      });
    }, [waypoints, segments, activeColor, peerLocksByWpId, setDragPreviewLine, presenceStore, canEditRoute]);

    // Reconcile Comment Pin markers
    useEffect(() => {
      const map = mapRef.current;
      if (!map) return;

      const existing = commentMarkersRef.current;
      const keepIds = new Set(comments.map((c) => c.id));

      for (const [id, marker] of existing.entries()) {
        if (!keepIds.has(id)) {
          marker.remove();
          existing.delete(id);
        }
      }

      comments.forEach((c, idx) => {
        const authorColor = c.messages[0]?.authorColor ?? '#2563EB';
        const isSelected = selectedCommentId === c.id;
        const cls = `comment-pin-marker ${c.resolved ? 'resolved' : ''} ${
          isSelected ? 'selected' : ''
        }`;

        let marker = existing.get(c.id);
        if (!marker) {
          const rootEl = document.createElement('div');
          const btnEl = document.createElement('button');
          btnEl.type = 'button';
          btnEl.className = cls;
          btnEl.style.backgroundColor = authorColor;
          btnEl.textContent = String(idx + 1);
          btnEl.title = c.messages[0]?.text ?? 'Comment';

          btnEl.addEventListener('click', (ev) => {
            ev.stopPropagation();
            setDraftCommentCoord(null);
            setSelectedWpId(null);
            setSelectedCommentId(c.id);
          });

          rootEl.appendChild(btnEl);
          marker = new maplibregl.Marker({ element: rootEl, anchor: 'bottom-left' })
            .setLngLat([c.lng, c.lat])
            .addTo(map);
          existing.set(c.id, marker);
        } else {
          const btnEl = marker.getElement().firstElementChild as HTMLElement | null;
          if (btnEl) {
            btnEl.className = cls;
            btnEl.style.backgroundColor = authorColor;
            btnEl.textContent = String(idx + 1);
          }
          marker.setLngLat([c.lng, c.lat]);
        }
      });
    }, [comments, selectedCommentId]);

    const selectedComment: MapComment | null = useMemo(
      () => comments.find((c) => c.id === selectedCommentId) ?? null,
      [comments, selectedCommentId]
    );

    // Where a comment sits, in runner terms: "2.4 km along the route", not raw coordinates.
    const selectedCommentPlace = useMemo(() => {
      if (!selectedComment) return null;
      const coords = segments.flatMap((s) => s.coords);
      if (coords.length < 2) return null;
      const path = buildRoutePath(coords);
      const proj = projectOntoPath(path, selectedComment.lng, selectedComment.lat);
      if (!proj) return null;
      if (proj.offRouteMeters > 150) return `${formatDistance(proj.offRouteMeters, unit)} off the route`;
      // Scale to the summed leg distances so this matches the stats bar and the km markers.
      const legTotal = segments.reduce((acc, s) => acc + s.distanceMeters, 0);
      const along = path.totalMeters > 0 && legTotal > 0 ? (proj.alongMeters * legTotal) / path.totalMeters : proj.alongMeters;
      return `${formatDistance(along, unit)} along the route`;
    }, [selectedComment, segments, unit]);

    // Derive waypoint popover live from current waypoints (automatically closes on variant switch or delete)
    const selectedWpMenu = useMemo(() => {
      if (!selectedWpId) return null;
      const index = waypoints.findIndex((w) => w.id === selectedWpId);
      if (index === -1) return null;
      const wp = waypoints[index];
      if (!wp) return null;
      // Distance along the route to this point, from the routed legs that end at or before it.
      let distanceMeters = 0;
      let distanceKnown = true;
      for (let i = 1; i <= index; i++) {
        const leg = segments.find((sg) => sg.toId === waypoints[i]?.id && sg.fromId === waypoints[i - 1]?.id);
        if (!leg) {
          distanceKnown = false;
          break;
        }
        distanceMeters += leg.distanceMeters;
      }
      return {
        id: wp.id,
        index,
        count: waypoints.length,
        firstId: waypoints[0]?.id ?? wp.id,
        lastId: waypoints[waypoints.length - 1]?.id ?? wp.id,
        distanceLabel: distanceKnown ? formatDistance(distanceMeters, unit) : null,
        lng: wp.lng,
        lat: wp.lat,
        modeFromPrev: wp.modeFromPrev,
      };
    }, [waypoints, selectedWpId, segments, unit]);

    const commentAnchorScreen = useMemo(() => {
      void projectionTick;
      const map = mapRef.current;
      if (!map) return { x: 240, y: 180 };
      if (selectedComment) {
        const p = map.project([selectedComment.lng, selectedComment.lat]);
        return { x: p.x, y: p.y };
      }
      if (draftCommentCoord) {
        const p = map.project([draftCommentCoord.lng, draftCommentCoord.lat]);
        return { x: p.x, y: p.y };
      }
      return { x: 240, y: 180 };
    }, [selectedComment, draftCommentCoord, projectionTick]);

    const wpMenuScreen = useMemo(() => {
      void projectionTick;
      const map = mapRef.current;
      if (!map || !selectedWpMenu) return null;
      const p = map.project([selectedWpMenu.lng, selectedWpMenu.lat]);
      return {
        left: Math.max(14, Math.min(window.innerWidth - 240, p.x + 14)),
        top: Math.max(110, Math.min(window.innerHeight - 170, p.y - 16)),
      };
    }, [selectedWpMenu, projectionTick]);

    return (
      <div
        className={`map-root ${
          activeTool === 'draw'
            ? 'cursor-draw'
            : activeTool === 'comment'
              ? 'cursor-comment'
              : ''
        }`}
      >
        <div ref={containerRef} style={{ width: '100%', height: '100%' }} />

        {proLayersMap && (
          <MapProLayers map={proLayersMap} segments={segments} isDarkMap={isDarkMap} />
        )}

        {/* Live Geo-Anchored Multiplayer Cursors (imperatively managed, zero React renders) */}
        <div ref={cursorsLayerRef} className="cursors-layer" aria-hidden="true" />

        {/* Anchored Comment Thread Popover */}
        {(selectedComment || draftCommentCoord) && (
          <CommentPopover
            comment={selectedComment}
            placeLabel={selectedCommentPlace}
            draftCoord={draftCommentCoord}
            screenPos={commentAnchorScreen}
            onClose={() => {
              setSelectedCommentId(null);
              setDraftCommentCoord(null);
            }}
            onCreate={(lng, lat, text) => {
              const id = addComment(lng, lat, text);
              setDraftCommentCoord(null);
              setSelectedCommentId(id);
              onToolUsed?.();
            }}
            onReply={replyComment}
            onToggleResolve={toggleResolveComment}
            onDelete={deleteComment}
            readOnly={!canEdit}
          />
        )}

        {/* Waypoint Mode / Delete Menu (tap or right-click) */}
        {canEditRoute && selectedWpMenu && wpMenuScreen && (
          <div
            className="wp-menu"
            style={{ left: wpMenuScreen.left, top: wpMenuScreen.top }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="wp-menu-title">
              Point {selectedWpMenu.index + 1}
              {selectedWpMenu.distanceLabel && (
                <span className="wp-menu-distance"> · {selectedWpMenu.distanceLabel}</span>
              )}
            </div>
            {selectedWpMenu.index > 0 && (
              <div style={{ marginBottom: 6 }}>
                <div style={{ fontSize: 11, color: 'var(--ink-500)', padding: '0 6px 4px' }}>
                  Incoming leg mode
                </div>
                <div className="segmented" style={{ width: '100%' }}>
                  {(['trail', 'direct', 'manual'] as RoutingMode[]).map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`seg-item ${
                        selectedWpMenu.modeFromPrev === m ? 'active-accent' : ''
                      }`}
                      style={{ flex: 1, justifyContent: 'center', padding: '0 6px' }}
                      onClick={() => {
                        setWaypointMode(selectedWpMenu.id, m);
                        setSelectedWpId(null);
                      }}
                    >
                      {m === 'trail' ? 'Trail' : m === 'direct' ? 'Direct' : 'Manual'}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {selectedWpMenu.count >= 3 && selectedWpMenu.index > 0 && (
              <button
                id="wp-start-here-btn"
                type="button"
                className="hud-btn"
                style={{ width: '100%', justifyContent: 'flex-start' }}
                onClick={() => {
                  keepRouteSection(selectedWpMenu.id, selectedWpMenu.lastId);
                  setSelectedWpId(null);
                }}
              >
                <ArrowLeftToLine size={14} />
                <span>Start route here</span>
              </button>
            )}
            {selectedWpMenu.count >= 3 && selectedWpMenu.index < selectedWpMenu.count - 1 && (
              <button
                id="wp-end-here-btn"
                type="button"
                className="hud-btn"
                style={{ width: '100%', justifyContent: 'flex-start' }}
                onClick={() => {
                  keepRouteSection(selectedWpMenu.firstId, selectedWpMenu.id);
                  setSelectedWpId(null);
                }}
              >
                <ArrowRightToLine size={14} />
                <span>End route here</span>
              </button>
            )}
            <button
              type="button"
              className="hud-btn danger"
              style={{ width: '100%', justifyContent: 'flex-start' }}
              onClick={() => {
                removeWaypoint(selectedWpMenu.id);
                setSelectedWpId(null);
              }}
            >
              <Trash2 size={14} />
              <span>Remove point</span>
            </button>
          </div>
        )}
      </div>
    );
  })
);
