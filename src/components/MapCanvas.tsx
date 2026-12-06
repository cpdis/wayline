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
import { findClosestSegmentIndex } from '../lib/geo';
import { useRoomSync } from '../sync/RoomContext';
import { CommentPopover } from './CommentPopover';

export interface MapCanvasHandle {
  zoomIn: () => void;
  zoomOut: () => void;
  resetNorth: () => void;
  fitRoute: () => void;
}

interface MapCanvasProps {
  activeTool: ActiveTool;
  basemap: BasemapId;
  apiKeys: ApiKeysConfig;
  segments: RouteSegment[];
  hoverSample: ElevationSample | null;
  followingId: string | number | null;
  onStopFollowing: () => void;
  onToolUsed?: () => void;
}

const DEFAULT_CENTER: [number, number] = [-122.491, 37.832]; // Marin Headlands / Golden Gate
const DEFAULT_ZOOM = 12.6;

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

function ensureRouteLayers(map: maplibregl.Map) {
  if (!map.getSource('route-all')) {
    map.addSource('route-all', { type: 'geojson', data: emptyFeatureCollection() });
  }
  if (!map.getSource('route-snapped')) {
    map.addSource('route-snapped', { type: 'geojson', data: emptyFeatureCollection() });
  }
  if (!map.getSource('route-manual')) {
    map.addSource('route-manual', { type: 'geojson', data: emptyFeatureCollection() });
  }
  if (!map.getSource('drag-preview')) {
    map.addSource('drag-preview', { type: 'geojson', data: emptyFeatureCollection() });
  }
  if (!map.getSource('hover-dot')) {
    map.addSource('hover-dot', { type: 'geojson', data: emptyFeatureCollection() });
  }

  if (!map.getLayer('route-casing')) {
    map.addLayer({
      id: 'route-casing',
      type: 'line',
      source: 'route-all',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#ffffff',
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
        'line-color': '#ea580c',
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
        'line-color': '#ea580c',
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
        'line-color': '#ea580c',
        'line-width': 18,
        'line-opacity': 0.001,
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
        'line-color': '#0f172a',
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
        'circle-color': '#ffffff',
        'circle-stroke-color': '#0f172a',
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
        'circle-color': '#ea580c',
      },
    });
  }
}

export const MapCanvas = forwardRef<MapCanvasHandle, MapCanvasProps>(function MapCanvas(
  {
    activeTool,
    basemap,
    apiKeys,
    segments,
    hoverSample,
    followingId,
    onStopFollowing,
    onToolUsed,
  },
  ref
) {
  const {
    waypoints,
    comments,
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

  // Refs for latest state inside MapLibre DOM callbacks without re-binding listeners
  const activeToolRef = useRef(activeTool);
  activeToolRef.current = activeTool;
  const waypointsRef = useRef(waypoints);
  waypointsRef.current = waypoints;
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;
  const followingIdRef = useRef(followingId);
  followingIdRef.current = followingId;
  const isProgrammaticMoveRef = useRef(false);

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
  const [, setProjectionTick] = useState(0);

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
    ensureRouteLayers(map);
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

  // Expose imperative map controls
  useImperativeHandle(
    ref,
    () => ({
      zoomIn: () => mapRef.current?.zoomIn({ duration: 220 }),
      zoomOut: () => mapRef.current?.zoomOut({ duration: 220 }),
      resetNorth: () => mapRef.current?.easeTo({ bearing: 0, pitch: 0, duration: 300 }),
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
          padding: { top: 90, bottom: 160, left: 72, right: 72 },
          duration: 500,
          maxZoom: 16,
        });
      },
    }),
    []
  );

  // Initialize MapLibre GL map once
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: resolveMapStyle(basemap, apiKeys),
      center: DEFAULT_CENTER,
      zoom: DEFAULT_ZOOM,
      attributionControl: false,
    });

    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-left');

    mapRef.current = map;

    const onStyleReady = () => {
      styleLoadedRef.current = true;
      ensureRouteLayers(map);
      syncRouteToMap();
    };

    map.on('load', onStyleReady);
    map.on('style.load', onStyleReady);

    // Broadcast geo-anchored cursor position
    map.on('mousemove', (e) => {
      updatePresence({
        cursor: { lng: e.lngLat.lng, lat: e.lngLat.lat },
      });
    });

    const containerEl = containerRef.current;
    const onPointerLeave = () => {
      updatePresence({ cursor: null });
    };
    containerEl.addEventListener('pointerleave', onPointerLeave);

    // Sync viewport for Follow Mode + keep anchored popovers positioned during pan/zoom
    let lastViewportBroadcast = 0;
    map.on('move', () => {
      setProjectionTick((t) => (t + 1) % 100000);
      const now = performance.now();
      if (now - lastViewportBroadcast > 120) {
        lastViewportBroadcast = now;
        const c = map.getCenter();
        updatePresence({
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
      if (e.originalEvent && followingIdRef.current !== null && !isProgrammaticMoveRef.current) {
        onStopFollowing();
      }
    });

    // Cursor hint when hovering route line to insert waypoint
    map.on('mouseenter', 'route-hit', () => {
      if (activeToolRef.current === 'draw') {
        map.getCanvas().style.cursor = 'copy';
      }
    });
    map.on('mouseleave', 'route-hit', () => {
      map.getCanvas().style.cursor = '';
    });

    // Main map click handler: draw waypoint, insert on route line, or drop comment pin
    map.on('click', (e) => {
      setSelectedWpMenu(null);

      if (activeToolRef.current === 'comment') {
        setSelectedCommentId(null);
        setDraftCommentCoord({ lng: e.lngLat.lng, lat: e.lngLat.lat });
        return;
      }

      setSelectedCommentId(null);
      setDraftCommentCoord(null);

      if (activeToolRef.current !== 'draw') return;

      // Check if clicking directly on existing route polyline to insert a shaping point
      const hitFeatures = map.getLayer('route-hit')
        ? map.queryRenderedFeatures(e.point, { layers: ['route-hit'] })
        : [];
      if (hitFeatures.length > 0 && segmentsRef.current.length > 0) {
        const closest = findClosestSegmentIndex(
          e.lngLat.lng,
          e.lngLat.lat,
          segmentsRef.current
        );
        if (closest) {
          insertWaypointAt(closest.segmentIndex + 1, e.lngLat.lng, e.lngLat.lat);
          return;
        }
      }

      addWaypoint(e.lngLat.lng, e.lngLat.lat);
    });

    return () => {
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

  // Update basemap style dynamically when user switches Outdoors/Topo/Satellite or updates keys
  const styleKey = `${basemap}|${apiKeys.mapboxToken}|${apiKeys.stadiaApiKey}`;
  const prevStyleKeyRef = useRef(styleKey);
  useEffect(() => {
    if (prevStyleKeyRef.current === styleKey) return;
    prevStyleKeyRef.current = styleKey;
    const map = mapRef.current;
    if (!map) return;
    styleLoadedRef.current = false;
    map.setStyle(resolveMapStyle(basemap, apiKeys));
  }, [styleKey, basemap, apiKeys]);

  // Sync route geometry onto MapLibre WebGL source whenever segments/waypoints change
  useEffect(() => {
    syncRouteToMap();
  }, [segments, waypoints, syncRouteToMap]);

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
      const className = [
        'waypoint-marker',
        isStart ? 'start' : isEnd ? 'end' : '',
        idx > 0 && wp.modeFromPrev === 'manual' ? 'manual-leg' : '',
      ]
        .filter(Boolean)
        .join(' ');

      let marker = existing.get(wp.id);
      if (!marker) {
        const el = document.createElement('div');
        el.className = className;
        el.title = 'Drag to move · Right-click for leg mode or delete';

        marker = new maplibregl.Marker({ element: el, draggable: true })
          .setLngLat([wp.lng, wp.lat])
          .addTo(map);

        marker.on('dragstart', () => {
          setSelectedWpMenu(null);
          updatePresence({ draggingWaypointId: wp.id });
        });

        marker.on('drag', () => {
          const pos = marker!.getLngLat();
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
        });

        marker.on('dragend', () => {
          const pos = marker!.getLngLat();
          setDragPreviewLine(null);
          updatePresence({ draggingWaypointId: null });
          moveWaypoint(wp.id, pos.lng, pos.lat);
        });

        el.addEventListener('contextmenu', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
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
        });

        el.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (activeToolRef.current === 'select' || ev.shiftKey) {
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
          }
        });

        existing.set(wp.id, marker);
      } else {
        marker.getElement().className = className;
        const curPos = marker.getLngLat();
        if (Math.abs(curPos.lng - wp.lng) > 1e-6 || Math.abs(curPos.lat - wp.lat) > 1e-6) {
          marker.setLngLat([wp.lng, wp.lat]);
        }
      }
    });
  }, [waypoints, moveWaypoint, setDragPreviewLine, updatePresence]);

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
        const el = document.createElement('button');
        el.type = 'button';
        el.className = cls;
        el.style.backgroundColor = authorColor;
        el.textContent = String(idx + 1);
        el.title = c.messages[0]?.text ?? 'Comment';

        el.addEventListener('click', (ev) => {
          ev.stopPropagation();
          setDraftCommentCoord(null);
          setSelectedWpMenu(null);
          setSelectedCommentId(c.id);
        });

        marker = new maplibregl.Marker({ element: el, anchor: 'bottom-left' })
          .setLngLat([c.lng, c.lat])
          .addTo(map);
        existing.set(c.id, marker);
      } else {
        const el = marker.getElement();
        el.className = cls;
        el.style.backgroundColor = authorColor;
        el.textContent = String(idx + 1);
        marker.setLngLat([c.lng, c.lat]);
      }
    });
  }, [comments, selectedCommentId]);

  // 60fps requestAnimationFrame loop to smoothly interpolate remote geo-anchored cursors
  useEffect(() => {
    let rafId = 0;

    const tick = () => {
      const map = mapRef.current;
      if (map) {
        const activePeers = othersRef.current;
        const activeKeys = new Set<string>();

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

          const pt = map.project([state.curLng, state.curLat]);
          el.style.opacity = '1';
          el.style.transform = `translate3d(${pt.x.toFixed(1)}px, ${pt.y.toFixed(1)}px, 0)`;
        }

        for (const key of cursorStateRef.current.keys()) {
          if (!activeKeys.has(key)) cursorStateRef.current.delete(key);
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  const selectedComment: MapComment | null = useMemo(
    () => comments.find((c) => c.id === selectedCommentId) ?? null,
    [comments, selectedCommentId]
  );

  const commentAnchorScreen = useMemo(() => {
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
    // Re-evaluate as projection ticks
  }, [selectedComment, draftCommentCoord, waypoints.length, comments.length, mapRef.current?.getCenter().lng, mapRef.current?.getZoom()]);

  const wpMenuScreen = useMemo(() => {
    const map = mapRef.current;
    if (!map || !selectedWpMenu) return null;
    const p = map.project([selectedWpMenu.lng, selectedWpMenu.lat]);
    return {
      left: Math.max(14, Math.min(window.innerWidth - 240, p.x + 14)),
      top: Math.max(76, Math.min(window.innerHeight - 170, p.y - 16)),
    };
  }, [selectedWpMenu, mapRef.current?.getCenter().lng, mapRef.current?.getZoom()]);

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

      {/* Right-click Waypoint Mode / Delete Menu */}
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
