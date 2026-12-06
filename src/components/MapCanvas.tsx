import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import * as maplibregl from 'maplibre-gl';
import { Trash2 } from 'lucide-react';
import type {
  ActiveTool,
  ApiKeysConfig,
  BasemapId,
  ElevationSample,
  MapComment,
  RouteSegment,
  RoutingMode,
  Waypoint,
} from '../types/route';
import { resolveMapStyle } from '../lib/mapStyles';
import { findClosestSegmentIndex, haversineMeters } from '../lib/geo';
import { MAIN_ROUTE_COLOR, useRoomSync } from '../sync/RoomContext';
import { CommentPopover } from './CommentPopover';

export interface MapCanvasHandle {
  zoomIn: () => void;
  zoomOut: () => void;
  resetNorth: () => void;
  fitRoute: () => void;
  flyToLocation: (lng: number, lat: number) => void;
}

export interface BackgroundVariantOverlay {
  id: string;
  name: string;
  color: string;
  segments: RouteSegment[];
  waypoints: Waypoint[];
}

interface MapCanvasProps {
  activeTool: ActiveTool;
  basemap: BasemapId;
  isDark?: boolean;
  apiKeys: ApiKeysConfig;
  segments: RouteSegment[];
  activeColor?: string;
  inactiveVariants?: BackgroundVariantOverlay[];
  hoverSample: ElevationSample | null;
  followingId: string | number | null;
  onStopFollowing: () => void;
  onToolUsed?: () => void;
}

const DEFAULT_CENTER: [number, number] = [115.842, -31.956]; // Perth, Australia (Kings Park / Swan River)
const DEFAULT_ZOOM = 13.0;
const LAST_LOCATION_STORAGE_KEY = 'wayline:last_location_v1';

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

type GeoFeature = {
  type: 'Feature';
  properties: Record<string, unknown>;
  geometry:
    | { type: 'LineString'; coordinates: [number, number][] }
    | { type: 'Point'; coordinates: [number, number] };
};

type GeoFeatureCollection = {
  type: 'FeatureCollection';
  features: GeoFeature[];
};

function emptyFeatureCollection(): GeoFeatureCollection {
  return { type: 'FeatureCollection', features: [] };
}

function buildBackgroundVariantsGeoJson(
  variants: BackgroundVariantOverlay[]
): GeoFeatureCollection {
  const features: GeoFeature[] = [];
  for (const v of variants) {
    if (v.segments.length > 0) {
      for (const seg of v.segments) {
        const coords: [number, number][] = seg.coords.map(([lng, lat]) => [lng, lat]);
        if (coords.length < 2) continue;
        features.push({
          type: 'Feature',
          properties: { variantId: v.id, color: v.color, name: v.name },
          geometry: { type: 'LineString', coordinates: coords },
        });
      }
    } else if (v.waypoints.length >= 2) {
      features.push({
        type: 'Feature',
        properties: { variantId: v.id, color: v.color, name: v.name },
        geometry: {
          type: 'LineString',
          coordinates: v.waypoints.map((w) => [w.lng, w.lat]),
        },
      });
    }
  }
  return { type: 'FeatureCollection', features };
}

function buildRouteGeoJson(segments: RouteSegment[], waypoints: Waypoint[]) {
  const snappedFeatures: GeoFeature[] = [];
  const manualFeatures: GeoFeature[] = [];

  if (segments.length > 0) {
    for (const seg of segments) {
      const coords: [number, number][] = seg.coords.map(([lng, lat]) => [lng, lat]);
      if (coords.length < 2) continue;
      const feature: GeoFeature = {
        type: 'Feature',
        properties: { mode: seg.mode, key: seg.key },
        geometry: { type: 'LineString', coordinates: coords },
      };
      if (seg.mode === 'manual') manualFeatures.push(feature);
      else snappedFeatures.push(feature);
    }
  } else if (waypoints.length >= 2) {
    // Immediate straight-line preview before first routing response arrives
    manualFeatures.push({
      type: 'Feature',
      properties: { mode: 'pending' },
      geometry: {
        type: 'LineString',
        coordinates: waypoints.map((w) => [w.lng, w.lat]),
      },
    });
  }

  return {
    all: {
      type: 'FeatureCollection',
      features: [...snappedFeatures, ...manualFeatures],
    } as GeoFeatureCollection,
    snapped: {
      type: 'FeatureCollection',
      features: snappedFeatures,
    } as GeoFeatureCollection,
    manual: {
      type: 'FeatureCollection',
      features: manualFeatures,
    } as GeoFeatureCollection,
  };
}

function ensureRouteLayers(map: maplibregl.Map, activeColor: string, isDarkMap: boolean) {
  const casingColor = isDarkMap ? '#0b1120' : '#ffffff';
  const dragLineColor = isDarkMap ? '#f8fafc' : '#0f172a';
  const hoverFillColor = isDarkMap ? '#0f172a' : '#ffffff';
  const hoverStrokeColor = isDarkMap ? '#f8fafc' : '#0f172a';

  if (!map.getSource('variants-bg')) {
    map.addSource('variants-bg', { type: 'geojson', data: emptyFeatureCollection() });
  }
  if (!map.getSource('route-all')) {
    map.addSource('route-all', { type: 'geojson', data: emptyFeatureCollection() });
  }
  if (!map.getSource('route-snapped')) {
    map.addSource('route-snapped', { type: 'geojson', data: emptyFeatureCollection() });
  }
  if (!map.getSource('route-manual')) {
    map.addSource('route-manual', { type: 'geojson', data: emptyFeatureCollection() });
  }
  if (!map.getSource('chaos-tethers')) {
    map.addSource('chaos-tethers', { type: 'geojson', data: emptyFeatureCollection() });
  }
  if (!map.getSource('remote-drag-preview')) {
    map.addSource('remote-drag-preview', { type: 'geojson', data: emptyFeatureCollection() });
  }
  if (!map.getSource('drag-preview')) {
    map.addSource('drag-preview', { type: 'geojson', data: emptyFeatureCollection() });
  }
  if (!map.getSource('hover-dot')) {
    map.addSource('hover-dot', { type: 'geojson', data: emptyFeatureCollection() });
  }
  if (!map.getSource('user-location')) {
    map.addSource('user-location', { type: 'geojson', data: emptyFeatureCollection() });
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

  if (!map.getLayer('variants-bg-hit')) {
    map.addLayer({
      id: 'variants-bg-hit',
      type: 'line',
      source: 'variants-bg',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#0f172a',
        'line-width': 16,
        'line-opacity': 0.001,
      },
    });
  }

  if (!map.getLayer('route-casing')) {
    map.addLayer({
      id: 'route-casing',
      type: 'line',
      source: 'route-all',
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
      source: 'route-snapped',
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
      source: 'route-manual',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': activeColor,
        'line-width': 3.8,
        'line-dasharray': [2.2, 1.8],
      },
    });
  }

  // Wide invisible hit-target so clicking along the route line inserts a waypoint
  if (!map.getLayer('route-hit')) {
    map.addLayer({
      id: 'route-hit',
      type: 'line',
      source: 'route-all',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': activeColor,
        'line-width': 20,
        'line-opacity': 0.001,
      },
    });
  }

  // Chaos Mode live colored cursor tethers
  if (!map.getLayer('chaos-tethers-layer')) {
    map.addLayer({
      id: 'chaos-tethers-layer',
      type: 'line',
      source: 'chaos-tethers',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': 2.5,
        'line-dasharray': [2.4, 2],
        'line-opacity': 0.78,
      },
    });
  }

  // Live remote peer rubber-band previews while dragging a waypoint
  if (!map.getLayer('remote-drag-preview-layer')) {
    map.addLayer({
      id: 'remote-drag-preview-layer',
      type: 'line',
      source: 'remote-drag-preview',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': 3,
        'line-dasharray': [2, 1.8],
        'line-opacity': 0.85,
      },
    });
  }

  if (!map.getLayer('drag-preview-layer')) {
    map.addLayer({
      id: 'drag-preview-layer',
      type: 'line',
      source: 'drag-preview',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': dragLineColor,
        'line-width': 2.6,
        'line-dasharray': [2, 2],
        'line-opacity': 0.72,
      },
    });
  }

  if (!map.getLayer('hover-dot-outer')) {
    map.addLayer({
      id: 'hover-dot-outer',
      type: 'circle',
      source: 'hover-dot',
      paint: {
        'circle-radius': 8.5,
        'circle-color': hoverFillColor,
        'circle-stroke-color': hoverStrokeColor,
        'circle-stroke-width': 2.5,
      },
    });
  }

  if (!map.getLayer('hover-dot-inner')) {
    map.addLayer({
      id: 'hover-dot-inner',
      type: 'circle',
      source: 'hover-dot',
      paint: {
        'circle-radius': 4.2,
        'circle-color': activeColor,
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

export const MapCanvas = forwardRef<MapCanvasHandle, MapCanvasProps>(function MapCanvas(
  {
    activeTool,
    basemap,
    isDark = false,
    apiKeys,
    segments,
    activeColor = MAIN_ROUTE_COLOR,
    inactiveVariants = [],
    hoverSample,
    followingId,
    onStopFollowing,
    onToolUsed,
  },
  ref
) {
  const {
    meta,
    waypoints,
    activeVariantId,
    setActiveVariantId,
    comments,
    myPresence,
    others,
    updatePresence,
    addWaypoint,
    insertWaypointAt,
    moveWaypoint,
    removeWaypoint,
    setWaypointMode,
    addComment,
    replyComment,
    toggleResolveComment,
    deleteComment,
  } = useRoomSync();

  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const styleLoadedRef = useRef(false);

  const waypointMarkersRef = useRef<Map<string, maplibregl.Marker>>(new Map());
  const commentMarkersRef = useRef<Map<string, maplibregl.Marker>>(new Map());

  // Drag protection refs: never let background re-renders yank a marker while dragging or settling
  const activeDragWpIdRef = useRef<string | null>(null);
  const pendingDragTargetRef = useRef<{
    id: string;
    lng: number;
    lat: number;
    ts: number;
  } | null>(null);
  const suppressNextMapClickUntilRef = useRef(0);

  // Refs for latest state & callbacks inside MapLibre DOM listeners without re-binding
  const activeToolRef = useRef(activeTool);
  activeToolRef.current = activeTool;
  const isDarkMap = isDark && basemap === 'outdoors';
  const isDarkMapRef = useRef(isDarkMap);
  isDarkMapRef.current = isDarkMap;
  const waypointsRef = useRef(waypoints);
  waypointsRef.current = waypoints;
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;
  const activeColorRef = useRef(activeColor);
  activeColorRef.current = activeColor;
  const inactiveVariantsRef = useRef(inactiveVariants);
  inactiveVariantsRef.current = inactiveVariants;
  const chaosModeRef = useRef(meta.chaosMode);
  chaosModeRef.current = meta.chaosMode;
  const myPresenceRef = useRef(myPresence);
  myPresenceRef.current = myPresence;
  const activeVariantIdRef = useRef(activeVariantId);
  activeVariantIdRef.current = activeVariantId;
  const followingIdRef = useRef(followingId);
  followingIdRef.current = followingId;
  const isProgrammaticMoveRef = useRef(false);

  const moveWaypointRef = useRef(moveWaypoint);
  moveWaypointRef.current = moveWaypoint;
  const addWaypointRef = useRef(addWaypoint);
  addWaypointRef.current = addWaypoint;
  const insertWaypointAtRef = useRef(insertWaypointAt);
  insertWaypointAtRef.current = insertWaypointAt;
  const setActiveVariantIdRef = useRef(setActiveVariantId);
  setActiveVariantIdRef.current = setActiveVariantId;
  const updatePresenceRef = useRef(updatePresence);
  updatePresenceRef.current = updatePresence;
  const onStopFollowingRef = useRef(onStopFollowing);
  onStopFollowingRef.current = onStopFollowing;

  // Interactive popovers anchored to map coordinates
  const [selectedCommentId, setSelectedCommentId] = useState<string | null>(null);
  const [draftCommentCoord, setDraftCommentCoord] = useState<{ lng: number; lat: number } | null>(
    null
  );
  const [selectedWpMenu, setSelectedWpMenu] = useState<{
    id: string;
    index: number;
    lng: number;
    lat: number;
    modeFromPrev: RoutingMode;
  } | null>(null);
  const [projectionTick, setProjectionTick] = useState(0);
  const hasOpenPopoverRef = useRef(false);
  hasOpenPopoverRef.current =
    selectedCommentId !== null || draftCommentCoord !== null || selectedWpMenu !== null;

  // Smooth interpolated cursor positions (keyed by connectionId)
  const cursorElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const cursorStateRef = useRef<
    Map<string, { curLng: number; curLat: number; targetLng: number; targetLat: number }>
  >(new Map());
  const othersRef = useRef(others);
  othersRef.current = others;

  const syncRouteToMap = useCallback(() => {
    const map = mapRef.current;
    if (!map || !styleLoadedRef.current) return;
    const darkMap = isDarkMapRef.current;
    ensureRouteLayers(map, activeColorRef.current, darkMap);

    const color = activeColorRef.current;
    const casingColor = darkMap ? '#0b1120' : '#ffffff';
    const dragLineColor = darkMap ? '#f8fafc' : '#0f172a';
    const hoverFillColor = darkMap ? '#0f172a' : '#ffffff';
    const hoverStrokeColor = darkMap ? '#f8fafc' : '#0f172a';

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
    if (map.getLayer('drag-preview-layer')) {
      map.setPaintProperty('drag-preview-layer', 'line-color', dragLineColor);
    }
    if (map.getLayer('hover-dot-outer')) {
      map.setPaintProperty('hover-dot-outer', 'circle-color', hoverFillColor);
      map.setPaintProperty('hover-dot-outer', 'circle-stroke-color', hoverStrokeColor);
    }
    if (map.getLayer('hover-dot-inner')) {
      map.setPaintProperty('hover-dot-inner', 'circle-color', color);
    }

    const bgData = buildBackgroundVariantsGeoJson(inactiveVariantsRef.current);
    (map.getSource('variants-bg') as maplibregl.GeoJSONSource | undefined)?.setData(bgData);

    const data = buildRouteGeoJson(segmentsRef.current, waypointsRef.current);
    (map.getSource('route-all') as maplibregl.GeoJSONSource | undefined)?.setData(data.all);
    (map.getSource('route-snapped') as maplibregl.GeoJSONSource | undefined)?.setData(
      data.snapped
    );
    (map.getSource('route-manual') as maplibregl.GeoJSONSource | undefined)?.setData(data.manual);
  }, []);

  const setDragPreviewLine = useCallback((coords: [number, number][] | null) => {
    const map = mapRef.current;
    if (!map || !styleLoadedRef.current) return;
    const src = map.getSource('drag-preview') as maplibregl.GeoJSONSource | undefined;
    if (!src) return;
    if (!coords || coords.length < 2) {
      src.setData(emptyFeatureCollection());
    } else {
      src.setData({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {},
            geometry: { type: 'LineString', coordinates: coords },
          },
        ],
      });
    }
  }, []);

  const userLocationRef = useRef<[number, number] | null>(null);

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

  // Expose imperative map controls
  useImperativeHandle(
    ref,
    () => ({
      zoomIn: () => mapRef.current?.zoomIn({ duration: 220 }),
      zoomOut: () => mapRef.current?.zoomOut({ duration: 220 }),
      resetNorth: () => mapRef.current?.easeTo({ bearing: 0, pitch: 0, duration: 300 }),
      flyToLocation: (lng: number, lat: number) => {
        userLocationRef.current = [lng, lat];
        saveLastLocation(lng, lat);
        syncUserLocationToMap();
        mapRef.current?.flyTo({
          center: [lng, lat],
          zoom: Math.max(mapRef.current.getZoom(), 14.2),
          duration: 650,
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
          padding: { top: 110, bottom: 160, left: 72, right: 72 },
          duration: 500,
          maxZoom: 16,
        });
      },
    }),
    [syncUserLocationToMap]
  );

  // Initialize MapLibre GL map once
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const initialWaypoints = waypointsRef.current;
    const savedLoc = loadSavedLocation();
    const initialCenter: [number, number] =
      initialWaypoints.length > 0
        ? [initialWaypoints[0].lng, initialWaypoints[0].lat]
        : savedLoc ?? DEFAULT_CENTER;

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: resolveMapStyle(basemap, apiKeys, isDark),
      center: initialCenter,
      zoom: DEFAULT_ZOOM,
      attributionControl: false,
      fadeDuration: 100,
    });

    const isMobileViewport = window.innerWidth <= 600;
    map.addControl(
      new maplibregl.AttributionControl({ compact: true }),
      isMobileViewport ? 'bottom-right' : 'bottom-left'
    );

    mapRef.current = map;

    let userHasInteracted = false;
    let initialViewportResolved = false;

    const onStyleReady = () => {
      styleLoadedRef.current = true;
      ensureRouteLayers(map, activeColorRef.current, isDarkMapRef.current);
      syncRouteToMap();
      syncUserLocationToMap();

      // Keep compact attribution collapsed to the clean (i) button on phones
      if (window.innerWidth <= 600) {
        const attribEl = containerRef.current?.querySelector('.maplibregl-ctrl-attrib');
        attribEl?.classList.remove('maplibregl-compact-show');
        attribEl?.removeAttribute('open');
      }

      if (!initialViewportResolved) {
        initialViewportResolved = true;
        const wps = waypointsRef.current;
        if (wps.length >= 2) {
          const bounds = new maplibregl.LngLatBounds([wps[0].lng, wps[0].lat], [wps[0].lng, wps[0].lat]);
          for (const w of wps) bounds.extend([w.lng, w.lat]);
          map.fitBounds(bounds, {
            padding: { top: 110, bottom: 160, left: 72, right: 72 },
            duration: 0,
            maxZoom: 15.5,
          });
        } else if (wps.length === 0 && 'geolocation' in navigator) {
          // Silently default to user's live GPS location on empty rooms; falls back to Perth
          navigator.geolocation.getCurrentPosition(
            (pos) => {
              const lng = pos.coords.longitude;
              const lat = pos.coords.latitude;
              userLocationRef.current = [lng, lat];
              saveLastLocation(lng, lat);
              syncUserLocationToMap();
              if (!userHasInteracted && waypointsRef.current.length === 0 && mapRef.current) {
                isProgrammaticMoveRef.current = true;
                mapRef.current.flyTo({
                  center: [lng, lat],
                  zoom: 13.8,
                  duration: 600,
                });
                window.setTimeout(() => {
                  isProgrammaticMoveRef.current = false;
                }, 650);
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

    map.on('load', onStyleReady);
    map.on('style.load', onStyleReady);

    // Broadcast geo-anchored cursor position (throttled ~30fps, skipped completely when solo)
    let lastCursorBroadcast = 0;
    map.on('mousemove', (e) => {
      if (othersRef.current.length === 0 && !chaosModeRef.current) return;
      const now = performance.now();
      if (now - lastCursorBroadcast < 33) return;
      lastCursorBroadcast = now;
      updatePresenceRef.current({
        cursor: { lng: e.lngLat.lng, lat: e.lngLat.lat },
      });
    });

    const containerEl = containerRef.current;
    const onPointerLeave = () => {
      if (othersRef.current.length === 0 && !chaosModeRef.current) return;
      updatePresenceRef.current({ cursor: null });
    };
    containerEl.addEventListener('pointerleave', onPointerLeave);

    // Zero-render pan/zoom when no popover is open; rAF-coalesced projection tick when open
    let lastViewportBroadcast = 0;
    let pendingProjectionRaf = 0;
    map.on('move', () => {
      if (hasOpenPopoverRef.current && !pendingProjectionRaf) {
        pendingProjectionRaf = window.requestAnimationFrame(() => {
          pendingProjectionRaf = 0;
          setProjectionTick((t) => (t + 1) % 100000);
        });
      }
      if (othersRef.current.length === 0) return;
      const now = performance.now();
      if (now - lastViewportBroadcast > 150) {
        lastViewportBroadcast = now;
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
      }
    });

    map.on('movestart', (e) => {
      if (e.originalEvent) {
        userHasInteracted = true;
        if (followingIdRef.current !== null && !isProgrammaticMoveRef.current) {
          onStopFollowingRef.current();
        }
      }
    });

    // Cursor hint when hovering active route line or inactive variant line
    map.on('mouseenter', 'route-hit', () => {
      if (activeToolRef.current === 'draw') {
        map.getCanvas().style.cursor = 'copy';
      }
    });
    map.on('mouseleave', 'route-hit', () => {
      map.getCanvas().style.cursor = '';
    });
    map.on('mouseenter', 'variants-bg-hit', () => {
      map.getCanvas().style.cursor = 'pointer';
    });
    map.on('mouseleave', 'variants-bg-hit', () => {
      map.getCanvas().style.cursor = '';
    });

    // Main map click handler: draw waypoint, insert on route line, switch variant, or drop comment pin
    map.on('click', (e) => {
      if (performance.now() < suppressNextMapClickUntilRef.current) return;

      setSelectedWpMenu(null);

      if (activeToolRef.current === 'comment') {
        setSelectedCommentId(null);
        setDraftCommentCoord({ lng: e.lngLat.lng, lat: e.lngLat.lat });
        return;
      }

      setSelectedCommentId(null);
      setDraftCommentCoord(null);

      // Check if clicking directly on active route polyline to insert a shaping point
      const hitFeatures = map.getLayer('route-hit')
        ? map.queryRenderedFeatures(e.point, { layers: ['route-hit'] })
        : [];
      if (activeToolRef.current === 'draw' && hitFeatures.length > 0 && segmentsRef.current.length > 0) {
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
      if (!chaosModeRef.current && map.getLayer('variants-bg-hit')) {
        const bgHits = map.queryRenderedFeatures(e.point, { layers: ['variants-bg-hit'] });
        const targetVarId = bgHits[0]?.properties?.variantId;
        if (typeof targetVarId === 'string' && targetVarId !== activeVariantIdRef.current) {
          setActiveVariantIdRef.current(targetVarId);
          return;
        }
      }

      if (activeToolRef.current !== 'draw') return;

      addWaypointRef.current(e.lngLat.lng, e.lngLat.lat);
    });

    return () => {
      if (pendingProjectionRaf) window.cancelAnimationFrame(pendingProjectionRaf);
      containerEl.removeEventListener('pointerleave', onPointerLeave);
      waypointMarkersRef.current.forEach((m) => m.remove());
      waypointMarkersRef.current.clear();
      commentMarkersRef.current.forEach((m) => m.remove());
      commentMarkersRef.current.clear();
      map.remove();
      mapRef.current = null;
      styleLoadedRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Update basemap style dynamically when user switches Outdoors/Topo/Satellite, toggles dark mode, or updates keys
  const styleKey = `${basemap}|${isDarkMap ? 'dark' : 'light'}|${apiKeys.mapboxToken}|${apiKeys.stadiaApiKey}`;
  const prevStyleKeyRef = useRef(styleKey);
  useEffect(() => {
    if (prevStyleKeyRef.current === styleKey) return;
    prevStyleKeyRef.current = styleKey;
    const map = mapRef.current;
    if (!map) return;
    styleLoadedRef.current = false;
    map.setStyle(resolveMapStyle(basemap, apiKeys, isDark));
  }, [styleKey, basemap, apiKeys, isDark]);

  // Sync active + inactive route geometry onto MapLibre WebGL sources
  useEffect(() => {
    syncRouteToMap();
  }, [segments, waypoints, activeColor, inactiveVariants, isDarkMap, syncRouteToMap]);

  // Sync live remote peer drag rubber-band previews
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleLoadedRef.current) return;
    const src = map.getSource('remote-drag-preview') as maplibregl.GeoJSONSource | undefined;
    if (!src) return;

    const features: GeoFeature[] = [];
    for (const peer of others) {
      const { draggingWaypointId, draggingCoord, color } = peer.presence;
      if (
        !draggingWaypointId ||
        !draggingCoord ||
        peer.presence.activeVariantId !== activeVariantId
      ) {
        continue;
      }
      const idx = waypoints.findIndex((w) => w.id === draggingWaypointId);
      if (idx === -1) continue;
      const line: [number, number][] = [];
      if (idx > 0) line.push([waypoints[idx - 1].lng, waypoints[idx - 1].lat]);
      line.push([draggingCoord.lng, draggingCoord.lat]);
      if (idx < waypoints.length - 1) {
        line.push([waypoints[idx + 1].lng, waypoints[idx + 1].lat]);
      }
      if (line.length >= 2) {
        features.push({
          type: 'Feature',
          properties: { color },
          geometry: { type: 'LineString', coordinates: line },
        });
      }
    }

    src.setData({ type: 'FeatureCollection', features });
  }, [others, waypoints, activeVariantId]);

  // Sync elevation scrubber hover dot on the map
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleLoadedRef.current) return;
    const src = map.getSource('hover-dot') as maplibregl.GeoJSONSource | undefined;
    if (!src) return;
    if (!hoverSample) {
      src.setData(emptyFeatureCollection());
    } else {
      src.setData({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {},
            geometry: {
              type: 'Point',
              coordinates: [hoverSample.lng, hoverSample.lat],
            },
          },
        ],
      });
    }
  }, [hoverSample]);

  // Follow collaborator viewport smoothly
  const followedUser = useMemo(
    () => others.find((o) => o.connectionId === followingId) ?? null,
    [others, followingId]
  );

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !followedUser?.presence.viewport) return;
    const vp = followedUser.presence.viewport;
    isProgrammaticMoveRef.current = true;
    map.easeTo({
      center: [vp.lng, vp.lat],
      zoom: vp.zoom,
      bearing: vp.bearing,
      pitch: vp.pitch,
      duration: 180,
      easing: (t) => t,
    });
    const timer = window.setTimeout(() => {
      isProgrammaticMoveRef.current = false;
    }, 200);
    return () => window.clearTimeout(timer);
  }, [
    followedUser?.presence.viewport?.lng,
    followedUser?.presence.viewport?.lat,
    followedUser?.presence.viewport?.zoom,
    followedUser?.presence.viewport?.bearing,
    followedUser?.presence.viewport?.pitch,
  ]);

  // Track which waypoints are currently soft-locked by another peer (disabled in Chaos Mode).
  // Reuse a stable empty map when no locks exist so solo dragging never churns marker reconciliation.
  const emptyLocksRef = useRef(new Map<string, { name: string; color: string }>());
  const peerLocksByWpId = useMemo(() => {
    if (meta.chaosMode || others.length === 0) return emptyLocksRef.current;
    let map: Map<string, { name: string; color: string }> | null = null;
    for (const peer of others) {
      if (
        peer.presence.draggingWaypointId &&
        peer.presence.activeVariantId === activeVariantId
      ) {
        if (!map) map = new Map();
        map.set(peer.presence.draggingWaypointId, {
          name: peer.presence.name,
          color: peer.presence.color,
        });
      }
    }
    return map ?? emptyLocksRef.current;
  }, [others, activeVariantId, meta.chaosMode]);

  // Reconcile draggable Waypoint markers
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const existing = waypointMarkersRef.current;
    const keepIds = new Set(waypoints.map((w) => w.id));

    for (const [id, marker] of existing.entries()) {
      if (!keepIds.has(id)) {
        marker.remove();
        existing.delete(id);
      }
    }

    waypoints.forEach((wp, idx) => {
      const isStart = idx === 0;
      const isEnd = idx === waypoints.length - 1 && waypoints.length > 1;
      const peerLock = peerLocksByWpId.get(wp.id);

      // Clear pending drag lock once the committed waypoint matches (or after safety timeout)
      const pending = pendingDragTargetRef.current;
      let isPendingDrop = false;
      if (pending && pending.id === wp.id) {
        const settled =
          haversineMeters(wp.lng, wp.lat, pending.lng, pending.lat) <= 2 ||
          performance.now() - pending.ts > 1500;
        if (settled) {
          pendingDragTargetRef.current = null;
        } else {
          isPendingDrop = true;
        }
      }

      // Visually snap marker onto the routed street/trail vertex so pins don't float off-line
      let displayLng = wp.lng;
      let displayLat = wp.lat;
      const nextSeg = segments[idx];
      const prevSeg = idx > 0 ? segments[idx - 1] : undefined;
      if (nextSeg && nextSeg.mode !== 'manual' && nextSeg.coords.length > 0) {
        const [sLng, sLat] = nextSeg.coords[0];
        if (haversineMeters(wp.lng, wp.lat, sLng, sLat) <= 75) {
          displayLng = sLng;
          displayLat = sLat;
        }
      } else if (prevSeg && prevSeg.mode !== 'manual' && prevSeg.coords.length > 0) {
        const [eLng, eLat] = prevSeg.coords[prevSeg.coords.length - 1];
        if (haversineMeters(wp.lng, wp.lat, eLng, eLat) <= 75) {
          displayLng = eLng;
          displayLat = eLat;
        }
      }

      const roleLabel = isStart ? 'Start' : isEnd ? 'Finish' : `Waypoint #${idx + 1}`;
      const tooltip = peerLock
        ? `${peerLock.name} is moving ${roleLabel}`
        : `${roleLabel} · Drag to move or tap for leg mode / delete`;

      const className = [
        'waypoint-marker',
        isStart ? 'start' : isEnd ? 'end' : '',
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
        // Keep MapLibre's root .maplibregl-marker element untouched so its
        // position:absolute & transform positioning are never clobbered by class updates or hover scales.
        const rootEl = document.createElement('div');
        const dotEl = document.createElement('div');
        applyMarkerStyle(dotEl);
        rootEl.appendChild(dotEl);

        marker = new maplibregl.Marker({ element: rootEl, draggable: !peerLock })
          .setLngLat([displayLng, displayLat])
          .addTo(map);

        let didDrag = false;
        let lastDraggedPos: { lng: number; lat: number } | null = null;
        let lastDragBroadcast = 0;

        marker.on('dragstart', () => {
          didDrag = false;
          lastDraggedPos = null;
          activeDragWpIdRef.current = wp.id;
          setSelectedWpMenu(null);
          const pos = marker!.getLngLat();
          if (othersRef.current.length > 0) {
            updatePresenceRef.current({
              draggingWaypointId: wp.id,
              draggingCoord: { lng: pos.lng, lat: pos.lat },
            });
          }
        });

        marker.on('drag', () => {
          didDrag = true;
          const pos = marker!.getLngLat();
          lastDraggedPos = { lng: pos.lng, lat: pos.lat };

          const curList = waypointsRef.current;
          const curIdx = curList.findIndex((item) => item.id === wp.id);
          if (curIdx === -1) return;
          const preview: [number, number][] = [];
          if (curIdx > 0) preview.push([curList[curIdx - 1].lng, curList[curIdx - 1].lat]);
          preview.push([pos.lng, pos.lat]);
          if (curIdx < curList.length - 1) {
            preview.push([curList[curIdx + 1].lng, curList[curIdx + 1].lat]);
          }
          setDragPreviewLine(preview);

          if (othersRef.current.length > 0) {
            const now = performance.now();
            if (now - lastDragBroadcast > 45) {
              lastDragBroadcast = now;
              updatePresenceRef.current({
                draggingWaypointId: wp.id,
                draggingCoord: { lng: pos.lng, lat: pos.lat },
              });
            }
          }
        });

        marker.on('dragend', () => {
          const finalPos = lastDraggedPos ?? marker!.getLngLat();
          activeDragWpIdRef.current = null;
          setDragPreviewLine(null);
          if (othersRef.current.length > 0) {
            updatePresenceRef.current({ draggingWaypointId: null, draggingCoord: null });
          }
          if (didDrag) {
            suppressNextMapClickUntilRef.current = performance.now() + 200;
            pendingDragTargetRef.current = {
              id: wp.id,
              lng: finalPos.lng,
              lat: finalPos.lat,
              ts: performance.now(),
            };
            marker!.setLngLat([finalPos.lng, finalPos.lat]);
            moveWaypointRef.current(wp.id, finalPos.lng, finalPos.lat);
            // Swallow the trailing synthetic click fired after dragend
            window.setTimeout(() => {
              didDrag = false;
            }, 80);
          }
          lastDraggedPos = null;
        });

        const openWpMenu = () => {
          const curList = waypointsRef.current;
          const curIdx = curList.findIndex((item) => item.id === wp.id);
          if (curIdx !== -1) {
            const cur = curList[curIdx];
            setSelectedWpMenu({
              id: cur.id,
              index: curIdx,
              lng: cur.lng,
              lat: cur.lat,
              modeFromPrev: cur.modeFromPrev,
            });
          }
        };

        dotEl.addEventListener('contextmenu', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          openWpMenu();
        });

        // Plain tap/click opens the compact leg-mode & delete menu (great for mobile!)
        dotEl.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (didDrag) return;
          openWpMenu();
        });

        existing.set(wp.id, marker);
      } else {
        const dotEl = marker.getElement().firstElementChild as HTMLElement | null;
        if (dotEl) applyMarkerStyle(dotEl);

        // Never disturb a marker currently being dragged or awaiting its drop commit
        if (activeDragWpIdRef.current === wp.id || isPendingDrop) {
          return;
        }

        marker.setDraggable(!peerLock);
        const curPos = marker.getLngLat();
        if (
          Math.abs(curPos.lng - displayLng) > 1e-6 ||
          Math.abs(curPos.lat - displayLat) > 1e-6
        ) {
          marker.setLngLat([displayLng, displayLat]);
        }
      }
    });
  }, [waypoints, segments, activeColor, peerLocksByWpId, setDragPreviewLine]);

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
          setSelectedWpMenu(null);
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

  // Smooth 60fps cursor interpolation + Chaos Mode tethers.
  // Completely idle (zero rAF / zero WebGL GeoJSON worker updates) when solo in normal mode.
  const shouldAnimateCursors = others.length > 0 || meta.chaosMode;
  useEffect(() => {
    const map = mapRef.current;
    if (!shouldAnimateCursors) {
      if (map && styleLoadedRef.current) {
        const tetherSrc = map.getSource('chaos-tethers') as
          | maplibregl.GeoJSONSource
          | undefined;
        tetherSrc?.setData(emptyFeatureCollection());
      }
      return;
    }

    let rafId = 0;
    let hadTethers = false;

    const tick = () => {
      const m = mapRef.current;
      if (m) {
        const activePeers = othersRef.current;
        const activeKeys = new Set<string>();
        const tetherFeatures: GeoFeature[] = [];
        const isChaos = chaosModeRef.current;
        const curWps = waypointsRef.current;
        const tailWp = curWps.length > 0 ? curWps[curWps.length - 1] : null;

        for (const peer of activePeers) {
          const key = String(peer.connectionId);
          activeKeys.add(key);
          const el = cursorElsRef.current.get(key);
          const target = peer.presence.cursor;
          if (!el) continue;

          if (!target) {
            el.style.opacity = '0';
            continue;
          }

          let state = cursorStateRef.current.get(key);
          if (!state) {
            state = {
              curLng: target.lng,
              curLat: target.lat,
              targetLng: target.lng,
              targetLat: target.lat,
            };
            cursorStateRef.current.set(key, state);
          } else {
            state.targetLng = target.lng;
            state.targetLat = target.lat;
            state.curLng += (state.targetLng - state.curLng) * 0.32;
            state.curLat += (state.targetLat - state.curLat) * 0.32;
          }

          const pt = m.project([state.curLng, state.curLat]);
          el.style.opacity = '1';
          el.style.transform = `translate3d(${pt.x.toFixed(1)}px, ${pt.y.toFixed(1)}px, 0)`;

          if (
            isChaos &&
            tailWp &&
            peer.presence.activeTool === 'draw' &&
            !peer.presence.draggingWaypointId
          ) {
            tetherFeatures.push({
              type: 'Feature',
              properties: { color: peer.presence.color },
              geometry: {
                type: 'LineString',
                coordinates: [
                  [tailWp.lng, tailWp.lat],
                  [state.curLng, state.curLat],
                ],
              },
            });
          }
        }

        // Also show your own live tether in Chaos Mode so you can see where your next click lands
        const selfP = myPresenceRef.current;
        if (
          isChaos &&
          tailWp &&
          selfP.cursor &&
          activeToolRef.current === 'draw' &&
          !selfP.draggingWaypointId
        ) {
          tetherFeatures.push({
            type: 'Feature',
            properties: { color: selfP.color },
            geometry: {
              type: 'LineString',
              coordinates: [
                [tailWp.lng, tailWp.lat],
                [selfP.cursor.lng, selfP.cursor.lat],
              ],
            },
          });
        }

        if (styleLoadedRef.current && (isChaos || hadTethers)) {
          const tetherSrc = m.getSource('chaos-tethers') as
            | maplibregl.GeoJSONSource
            | undefined;
          if (tetherSrc) {
            tetherSrc.setData({ type: 'FeatureCollection', features: tetherFeatures });
            hadTethers = tetherFeatures.length > 0;
          }
        }

        for (const key of cursorStateRef.current.keys()) {
          if (!activeKeys.has(key)) cursorStateRef.current.delete(key);
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [shouldAnimateCursors]);

  const selectedComment: MapComment | null = useMemo(
    () => comments.find((c) => c.id === selectedCommentId) ?? null,
    [comments, selectedCommentId]
  );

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

      {/* Live Geo-Anchored Multiplayer Cursors */}
      <div className="cursors-layer" aria-hidden="true">
        {others.map((peer) => {
          const key = String(peer.connectionId);
          return (
            <div
              key={key}
              className="remote-cursor"
              style={{ opacity: 0 }}
              ref={(el) => {
                if (el) cursorElsRef.current.set(key, el);
                else cursorElsRef.current.delete(key);
              }}
            >
              <svg width="20" height="22" viewBox="0 0 20 22" fill="none">
                <path
                  d="M2.2 1.8L17.4 10.6L10.3 12.1L7.3 19.2L2.2 1.8Z"
                  fill={peer.presence.color}
                  stroke="#ffffff"
                  strokeWidth="1.8"
                  strokeLinejoin="round"
                />
              </svg>
              <div
                className="remote-cursor-tag"
                style={{ backgroundColor: peer.presence.color }}
              >
                <span>{peer.presence.name}</span>
                {peer.presence.draggingWaypointId && (
                  <span style={{ opacity: 0.85, fontSize: 10 }}>moving</span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Anchored Comment Thread Popover */}
      {(selectedComment || draftCommentCoord) && (
        <CommentPopover
          comment={selectedComment}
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
        />
      )}

      {/* Waypoint Mode / Delete Menu (tap or right-click) */}
      {selectedWpMenu && wpMenuScreen && (
        <div
          className="wp-menu"
          style={{ left: wpMenuScreen.left, top: wpMenuScreen.top }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="wp-menu-title">Waypoint #{selectedWpMenu.index + 1}</div>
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
                      setSelectedWpMenu(null);
                    }}
                  >
                    {m === 'trail' ? 'Trail' : m === 'direct' ? 'Direct' : 'Manual'}
                  </button>
                ))}
              </div>
            </div>
          )}
          <button
            type="button"
            className="hud-btn danger"
            style={{ width: '100%', justifyContent: 'flex-start' }}
            onClick={() => {
              removeWaypoint(selectedWpMenu.id);
              setSelectedWpMenu(null);
            }}
          >
            <Trash2 size={14} />
            <span>Remove waypoint</span>
          </button>
        </div>
      )}
    </div>
  );
});
