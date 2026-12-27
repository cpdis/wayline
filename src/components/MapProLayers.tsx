import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type * as maplibregl from 'maplibre-gl';
import type * as GeoJSON from 'geojson';
import { MapPin, X } from 'lucide-react';
import type { RouteSegment } from '../types/route';
import { getAccessToken, useBilling } from '../lib/entitlements';
import { useMapDisplayPrefs } from '../lib/mapDisplayPrefs';
import { getRouteGradientView } from '../lib/routeGradientLayer';
import { GRADIENT_BANDS, GRADIENT_BAND_COLORS } from '../lib/routeGradient';
import {
  fetchPoiBlock,
  planPoiRequests,
  POI_COLORS,
  POI_LABELS,
  POI_MIN_ZOOM,
  poiPinText,
  splitByTile,
  tilesForBounds,
  type Poi,
  type PoiType,
} from '../lib/poiClient';
import { useRoomActions, useRoomDocument } from '../sync/RoomContext';
import './proTools.css';

/**
 * Pro map layers mounted inside MapCanvas: gradient route colouring and the water / toilet / cafe
 * overlay. Self-contained: owns its sources, layers and images, and re-adds them on every
 * `style.load` (basemap or theme switch), since MapCanvas only carries its own layers across.
 */

export const ROUTE_GRADIENT_SOURCE = 'route-gradient';
export const ROUTE_GRADIENT_LAYER = 'route-gradient-line';
export const POI_SOURCE = 'pro-pois';
export const POI_LAYER = 'pro-pois-symbol';
const POI_IMAGE_PREFIX = 'pro-poi-';
const FETCH_DEBOUNCE_MS = 350;
const MEMO_TTL_MS = 30 * 60_000;
const MEMO_MAX_TILES = 300;

/** True when the point (or box) is over a Pro overlay feature; MapCanvas skips its own click then. */
export function isProOverlayHit(
  map: maplibregl.Map,
  at: maplibregl.PointLike | [maplibregl.PointLike, maplibregl.PointLike]
): boolean {
  if (!map.getLayer(POI_LAYER)) return false;
  try {
    return map.queryRenderedFeatures(at, { layers: [POI_LAYER] }).length > 0;
  } catch {
    return false;
  }
}

function emptyFc(): GeoJSON.FeatureCollection {
  return { type: 'FeatureCollection', features: [] };
}

// --- Icons: drawn once on a canvas, registered with addImage (no sprite fetch) ------------------------

function drawPoiIcon(type: PoiType): ImageData | null {
  const ratio = 2;
  const size = 26 * ratio;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const c = size / 2;
  ctx.beginPath();
  ctx.arc(c, c, c - 2 * ratio, 0, Math.PI * 2);
  ctx.fillStyle = POI_COLORS[type];
  ctx.fill();
  ctx.lineWidth = 2 * ratio;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#ffffff';
  if (type === 'water') {
    // Droplet
    ctx.beginPath();
    ctx.moveTo(c, c - 7 * ratio);
    ctx.bezierCurveTo(c + 2 * ratio, c - 3 * ratio, c + 5.5 * ratio, c, c + 5.5 * ratio, c + 2.5 * ratio);
    ctx.arc(c, c + 2.5 * ratio, 5.5 * ratio, 0, Math.PI);
    ctx.bezierCurveTo(c - 5.5 * ratio, c, c - 2 * ratio, c - 3 * ratio, c, c - 7 * ratio);
    ctx.fill();
  } else if (type === 'toilet') {
    ctx.font = `800 ${9 * ratio}px Inter, -apple-system, Segoe UI, Roboto, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('WC', c, c + 0.5 * ratio);
  } else {
    // Cup with handle
    const w = 9 * ratio;
    const h = 7 * ratio;
    const x = c - w / 2 - 1.5 * ratio;
    const y = c - h / 2 + 1 * ratio;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + w, y);
    ctx.lineTo(x + w - 1 * ratio, y + h);
    ctx.lineTo(x + 1 * ratio, y + h);
    ctx.closePath();
    ctx.fill();
    ctx.lineWidth = 1.6 * ratio;
    ctx.beginPath();
    ctx.arc(x + w + 0.5 * ratio, y + h / 2 - 0.5 * ratio, 2.4 * ratio, -Math.PI / 2, Math.PI / 2);
    ctx.stroke();
    ctx.fillRect(x - 1 * ratio, y + h + 1.2 * ratio, w + 2 * ratio, 1.4 * ratio);
  }
  return ctx.getImageData(0, 0, size, size);
}

function ensurePoiImages(map: maplibregl.Map): void {
  for (const type of Object.keys(POI_COLORS) as PoiType[]) {
    const id = `${POI_IMAGE_PREFIX}${type}`;
    if (map.hasImage(id)) continue;
    const img = drawPoiIcon(type);
    if (img) map.addImage(id, img, { pixelRatio: 2 });
  }
}

function styleReady(map: maplibregl.Map): boolean {
  try {
    return Boolean(map.getStyle()) && Boolean(map.getSource('route'));
  } catch {
    return false;
  }
}

// --- Component ----------------------------------------------------------------------------------------

interface MapProLayersProps {
  map: maplibregl.Map;
  /** Active variant's routed legs. */
  segments: RouteSegment[];
  isDarkMap: boolean;
}

type PoiStatus =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'zoom' }
  | { kind: 'error'; message: string };

export const MapProLayers = memo(function MapProLayers({ map, segments, isDarkMap }: MapProLayersProps) {
  const billing = useBilling();
  const prefs = useMapDisplayPrefs();
  const { role } = useRoomDocument();
  const { addComment } = useRoomActions();
  const pro = billing.billingAvailable && billing.isPro;
  const gradientOn = pro && prefs.routeColoring === 'gradient';
  const poiOn = pro && prefs.poiOverlay;

  // Bumped on every style.load so layer effects re-run after basemap/theme switches.
  const [styleEpoch, setStyleEpoch] = useState(0);
  useEffect(() => {
    const onStyle = () => setStyleEpoch((n) => n + 1);
    map.on('style.load', onStyle);
    return () => {
      map.off('style.load', onStyle);
    };
  }, [map]);

  // ---------------- Gradient route colouring ----------------
  const gradientView = useMemo(
    () => (gradientOn ? getRouteGradientView(segments) : null),
    [gradientOn, segments]
  );

  useEffect(() => {
    if (!styleReady(map)) return;
    const show = gradientView?.status === 'ready' ? gradientView : null;
    if (!show) {
      if (map.getLayer(ROUTE_GRADIENT_LAYER)) map.removeLayer(ROUTE_GRADIENT_LAYER);
      if (map.getSource(ROUTE_GRADIENT_SOURCE)) map.removeSource(ROUTE_GRADIENT_SOURCE);
      return;
    }
    const data: GeoJSON.Feature<GeoJSON.LineString> = {
      type: 'Feature',
      properties: {},
      geometry: { type: 'LineString', coordinates: show.coordinates },
    };
    const src = map.getSource(ROUTE_GRADIENT_SOURCE) as maplibregl.GeoJSONSource | undefined;
    if (src) src.setData(data);
    else map.addSource(ROUTE_GRADIENT_SOURCE, { type: 'geojson', lineMetrics: true, data });
    if (!map.getLayer(ROUTE_GRADIENT_LAYER)) {
      // Above the solid active line (which stays underneath as a fallback), below the location dot.
      const before = map.getLayer('user-location-halo') ? 'user-location-halo' : undefined;
      map.addLayer(
        {
          id: ROUTE_GRADIENT_LAYER,
          type: 'line',
          source: ROUTE_GRADIENT_SOURCE,
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-width': 4.8, 'line-gradient': show.expression as maplibregl.ExpressionSpecification },
        },
        before
      );
    } else {
      map.setPaintProperty(
        ROUTE_GRADIENT_LAYER,
        'line-gradient',
        show.expression as maplibregl.ExpressionSpecification
      );
    }
  }, [map, gradientView, styleEpoch]);

  // ---------------- POI overlay ----------------
  const memoRef = useRef(new Map<string, { pois: Poi[]; at: number }>());
  /** Pushes memoised features into the source; set by the fetch effect, used after style reloads. */
  const publishRef = useRef<() => void>(() => undefined);
  const [poiStatus, setPoiStatus] = useState<PoiStatus>({ kind: 'idle' });
  const [selectedPoi, setSelectedPoi] = useState<Poi | null>(null);
  const [popoverTick, setPopoverTick] = useState(0);

  useEffect(() => {
    if (!styleReady(map)) return;
    if (!poiOn) {
      if (map.getLayer(POI_LAYER)) map.removeLayer(POI_LAYER);
      if (map.getSource(POI_SOURCE)) map.removeSource(POI_SOURCE);
      return;
    }
    ensurePoiImages(map);
    if (!map.getSource(POI_SOURCE)) map.addSource(POI_SOURCE, { type: 'geojson', data: emptyFc() });
    if (!map.getLayer(POI_LAYER)) {
      map.addLayer({
        id: POI_LAYER,
        type: 'symbol',
        source: POI_SOURCE,
        minzoom: POI_MIN_ZOOM - 0.5,
        layout: {
          'icon-image': ['concat', POI_IMAGE_PREFIX, ['get', 'type']],
          'icon-size': ['interpolate', ['linear'], ['zoom'], 13, 0.75, 16, 1],
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
        },
      });
    }
    publishRef.current();
  }, [map, poiOn, styleEpoch]);

  useEffect(() => {
    if (!poiOn) return;
    const memoTiles = memoRef.current;
    let controller: AbortController | null = null;
    let timer = 0;

    const publish = () => {
      const src = map.getSource(POI_SOURCE) as maplibregl.GeoJSONSource | undefined;
      if (!src) return;
      const seen = new Set<string>();
      const features: GeoJSON.Feature<GeoJSON.Point>[] = [];
      for (const { pois } of memoTiles.values()) {
        for (const p of pois) {
          if (seen.has(p.id)) continue;
          seen.add(p.id);
          features.push({
            type: 'Feature',
            properties: { id: p.id, type: p.type, name: p.name ?? '' },
            geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
          });
        }
      }
      src.setData({ type: 'FeatureCollection', features });
    };

    const run = async () => {
      if (map.getZoom() < POI_MIN_ZOOM) {
        setPoiStatus({ kind: 'zoom' });
        return;
      }
      const b = map.getBounds();
      const tiles = tilesForBounds({ west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() });
      if (!tiles) {
        setPoiStatus({ kind: 'zoom' });
        return;
      }
      const now = Date.now();
      for (const [key, entry] of memoTiles) if (now - entry.at > MEMO_TTL_MS) memoTiles.delete(key);
      const plans = planPoiRequests(tiles, (key) => memoTiles.has(key));
      if (plans.length === 0) {
        setPoiStatus({ kind: 'idle' });
        publish();
        return;
      }
      controller?.abort();
      const ctrl = new AbortController();
      controller = ctrl;
      setPoiStatus({ kind: 'loading' });
      try {
        const token = await getAccessToken();
        let failure: string | null = null;
        for (const plan of plans) {
          const result = await fetchPoiBlock(plan, { signal: ctrl.signal, token });
          if (!result.ok) {
            failure =
              result.status === 503 || result.status === 429
                ? 'OpenStreetMap is busy. Try again in a minute.'
                : result.status === 401 || result.status === 402
                  ? 'Sign in with Wayline Pro to load places'
                  : 'Could not load places';
            break;
          }
          const split = splitByTile(result.features, plan.tiles);
          for (const [key, pois] of split) {
            if (result.missingTiles.has(key)) continue;
            memoTiles.delete(key);
            memoTiles.set(key, { pois, at: Date.now() });
          }
          while (memoTiles.size > MEMO_MAX_TILES) {
            const oldest = memoTiles.keys().next().value;
            if (oldest === undefined) break;
            memoTiles.delete(oldest);
          }
          if (result.missingTiles.size > 0) failure = 'Some places did not load. OpenStreetMap is busy.';
          publish();
        }
        if (controller === ctrl) setPoiStatus(failure ? { kind: 'error', message: failure } : { kind: 'idle' });
      } catch {
        // Aborted by a newer move: the next run reports status.
      }
    };

    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void run(), FETCH_DEBOUNCE_MS);
    };
    const onMoveStart = () => {
      window.clearTimeout(timer);
      controller?.abort();
    };

    publishRef.current = publish;
    publish();
    schedule();
    map.on('moveend', schedule);
    map.on('movestart', onMoveStart);
    return () => {
      publishRef.current = () => undefined;
      window.clearTimeout(timer);
      controller?.abort();
      map.off('moveend', schedule);
      map.off('movestart', onMoveStart);
    };
  }, [map, poiOn]);

  // Click a place to open its popover (MapCanvas ignores clicks over this layer).
  useEffect(() => {
    if (!poiOn) return;
    const onClick = (e: maplibregl.MapLayerMouseEvent) => {
      const f = e.features?.[0];
      const props = f?.properties as { id?: string; type?: PoiType; name?: string } | undefined;
      const geom = f?.geometry;
      if (!props?.id || !props.type || geom?.type !== 'Point') return;
      const [lng, lat] = geom.coordinates as [number, number];
      setSelectedPoi({ id: props.id, type: props.type, lng, lat, name: props.name || undefined });
    };
    map.on('click', POI_LAYER, onClick);
    return () => {
      map.off('click', POI_LAYER, onClick);
    };
  }, [map, poiOn]);

  const visiblePoi = poiOn ? selectedPoi : null;

  // Keep the open popover anchored while the map moves (no listener while nothing is open).
  useEffect(() => {
    if (!visiblePoi) return;
    const onMove = () => setPopoverTick((t) => (t + 1) % 100000);
    map.on('move', onMove);
    return () => {
      map.off('move', onMove);
    };
  }, [map, visiblePoi]);
  const popoverPos = useMemo(() => {
    void popoverTick;
    if (!visiblePoi) return null;
    const p = map.project([visiblePoi.lng, visiblePoi.lat]);
    const container = map.getContainer();
    const left = Math.max(10, Math.min(container.clientWidth - 234, p.x - 112));
    // Below the icon, or above it near the bottom edge; never covering the icon itself.
    return p.y > container.clientHeight - 190
      ? { left, bottom: Math.max(10, container.clientHeight - p.y + 16) }
      : { left, top: Math.max(10, p.y + 16) };
  }, [map, visiblePoi, popoverTick]);

  const canPin = role === 'edit';
  const [pinnedIds, setPinnedIds] = useState<ReadonlySet<string>>(() => new Set());

  const showGradientLegend = gradientOn && gradientView !== null && gradientView.status !== 'none';

  return (
    <>
      {(showGradientLegend || poiOn) && (
        <div className={`map-pro-legends ${isDarkMap ? 'dark-map' : ''}`} aria-live="polite">
          {showGradientLegend && gradientView && (
            <div className="map-pro-chip gradient-legend" id="gradient-legend">
              <div className="map-pro-chip-title">Gradient</div>
              {gradientView.status === 'ready' ? (
                <div className="gradient-legend-bands">
                  {gradientView.bands.map((b) => (
                    <span key={b.band} className="gradient-legend-band" title={`${b.roundedPercent}% of the route at ${b.label} grade`}>
                      <span className="gradient-swatch" style={{ background: b.color }} />
                      <span className="gradient-band-label">{b.label}</span>
                      <span className="gradient-band-pct mono">{b.roundedPercent}%</span>
                    </span>
                  ))}
                </div>
              ) : (
                <div className="map-pro-chip-note">
                  {gradientView.status === 'pending'
                    ? 'Waiting for elevation…'
                    : 'No elevation data for this route'}
                  <span className="gradient-legend-bands muted">
                    {GRADIENT_BANDS.map((b) => (
                      <span key={b.band} className="gradient-swatch" style={{ background: GRADIENT_BAND_COLORS[b.band] }} />
                    ))}
                  </span>
                </div>
              )}
            </div>
          )}
          {poiOn && (
            <div className="map-pro-chip poi-legend" id="poi-legend">
              <div className="poi-legend-items">
                {(Object.keys(POI_LABELS) as PoiType[]).map((t) => (
                  <span key={t} className="poi-legend-item">
                    <span className="poi-dot" style={{ background: POI_COLORS[t] }} />
                    {t === 'water' ? 'Water' : t === 'toilet' ? 'Toilets' : 'Cafes'}
                  </span>
                ))}
              </div>
              {poiStatus.kind === 'zoom' && <div className="map-pro-chip-note">Zoom in to see places</div>}
              {poiStatus.kind === 'loading' && <div className="map-pro-chip-note">Loading places…</div>}
              {poiStatus.kind === 'error' && <div className="map-pro-chip-note warn">{poiStatus.message}</div>}
              <a
                className="poi-attribution"
                href="https://www.openstreetmap.org/copyright"
                target="_blank"
                rel="noreferrer"
              >
                © OpenStreetMap contributors
              </a>
            </div>
          )}
        </div>
      )}

      {visiblePoi && popoverPos && (
        <div
          className="wp-menu poi-popover"
          id="poi-popover"
          style={popoverPos}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="poi-popover-head">
            <span className="poi-dot" style={{ background: POI_COLORS[visiblePoi.type] }} />
            <div className="poi-popover-copy">
              <div className="poi-popover-name">{visiblePoi.name || POI_LABELS[visiblePoi.type]}</div>
              <div className="poi-popover-type">{visiblePoi.name ? `${POI_LABELS[visiblePoi.type]}, ` : ''}from OpenStreetMap</div>
            </div>
            <button
              type="button"
              className="hud-btn icon-only poi-popover-close"
              onClick={() => setSelectedPoi(null)}
              aria-label="Close"
            >
              <X size={14} />
            </button>
          </div>
          {canPin && (
            <button
              type="button"
              id="poi-pin-btn"
              className="hud-btn primary"
              style={{ width: '100%' }}
              disabled={pinnedIds.has(visiblePoi.id)}
              onClick={() => {
                addComment(visiblePoi.lng, visiblePoi.lat, poiPinText(visiblePoi));
                setPinnedIds((prev) => new Set(prev).add(visiblePoi.id));
                setSelectedPoi(null);
              }}
            >
              <MapPin size={14} />
              <span>{pinnedIds.has(visiblePoi.id) ? 'Added' : 'Add as comment'}</span>
            </button>
          )}
        </div>
      )}
    </>
  );
});
