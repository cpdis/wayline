import type * as maplibregl from 'maplibre-gl';
import type * as GeoJSON from 'geojson';
import type { DistanceMarker } from '../lib/geo';

/**
 * Numbered 1 km / 1 mi markers along the active route: a GeoJSON source with a circle layer (route
 * colour, casing-coloured ring) and a symbol layer for the number. The numbers are small canvas
 * images generated on demand (`styleimagemissing`) instead of text, because the keyless raster
 * basemaps have no glyph server; images also come back by themselves after a basemap switch.
 */

export const DISTANCE_MARKER_SOURCE_ID = 'distance-markers';
export const DISTANCE_MARKER_LAYER_IDS = ['distance-markers-dot', 'distance-markers-label'] as const;
const [DOT_LAYER, LABEL_LAYER] = DISTANCE_MARKER_LAYER_IDS;
const IMAGE_PREFIX = 'wl-dist-';
const IMAGE_PIXEL_RATIO = 2;

/** Largest of 100, 50, 10, 5, 1 that divides `count`: decides from which zoom a marker shows. */
export function distanceMarkerTier(count: number): number {
  for (const tier of [100, 50, 10, 5]) if (count % tier === 0) return tier;
  return 1;
}

/**
 * Thinning by zoom: every marker from z12.5, every 5th from z10.5, every 10th from z9, every
 * 50th from z7, every 100th below. At those zooms consecutive visible markers sit roughly 50 px
 * or more apart, so they never clutter.
 */
const VISIBLE_AT_ZOOM: maplibregl.ExpressionSpecification = [
  'step',
  ['zoom'],
  ['case', ['>=', ['get', 'tier'], 100], 1, 0],
  7,
  ['case', ['>=', ['get', 'tier'], 50], 1, 0],
  9,
  ['case', ['>=', ['get', 'tier'], 10], 1, 0],
  10.5,
  ['case', ['>=', ['get', 'tier'], 5], 1, 0],
  12.5,
  1,
];

export function distanceMarkersGeoJSON(markers: readonly DistanceMarker[]): GeoJSON.FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: markers.map((m) => ({
      type: 'Feature',
      properties: { count: m.count, tier: distanceMarkerTier(m.count), label: String(m.count) },
      geometry: { type: 'Point', coordinates: [m.lng, m.lat] },
    })),
  };
}

/**
 * Markers are dark badges with white numbers, not route-coloured dots: waypoints are white dots
 * ringed in the route colour, and the two kept being mistaken for each other.
 */
function markerFill(isDarkMap: boolean): string {
  return isDarkMap ? '#4b5563' : '#1f2937';
}

function casingColor(isDarkMap: boolean): string {
  return isDarkMap ? '#0b1120' : '#ffffff';
}

/** White digits on a transparent background, drawn at 2x for crisp edges. */
function drawLabelImage(label: string): ImageData | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  const fontPx = 11 * IMAGE_PIXEL_RATIO;
  canvas.width = Math.ceil((label.length * 7.2 + 4) * IMAGE_PIXEL_RATIO);
  canvas.height = Math.ceil(15 * IMAGE_PIXEL_RATIO);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.font = `700 ${fontPx}px Inter, system-ui, -apple-system, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  ctx.fillText(label, canvas.width / 2, canvas.height / 2 + IMAGE_PIXEL_RATIO * 0.5, canvas.width);
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

const imageHandlerMaps = new WeakSet<maplibregl.Map>();

function registerImageHandler(map: maplibregl.Map): void {
  if (imageHandlerMaps.has(map)) return;
  imageHandlerMaps.add(map);
  map.on('styleimagemissing', (e: { id: string }) => {
    if (!e.id.startsWith(IMAGE_PREFIX) || map.hasImage(e.id)) return;
    const image = drawLabelImage(e.id.slice(IMAGE_PREFIX.length));
    if (image) map.addImage(e.id, image, { pixelRatio: IMAGE_PIXEL_RATIO });
  });
}

function ensureLayers(map: maplibregl.Map, isDarkMap: boolean): void {
  if (!map.getSource(DISTANCE_MARKER_SOURCE_ID)) {
    map.addSource(DISTANCE_MARKER_SOURCE_ID, {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
  }
  // Above the route lines, below the "you are here" dot.
  const beforeId = map.getLayer('user-location-halo') ? 'user-location-halo' : undefined;
  if (!map.getLayer(DOT_LAYER)) {
    map.addLayer(
      {
        id: DOT_LAYER,
        type: 'circle',
        source: DISTANCE_MARKER_SOURCE_ID,
        paint: {
          'circle-radius': ['case', ['>=', ['get', 'count'], 100], 12.5, ['>=', ['get', 'count'], 10], 11, 9.5],
          'circle-color': markerFill(isDarkMap),
          'circle-stroke-color': casingColor(isDarkMap),
          'circle-stroke-width': 2,
          'circle-opacity': VISIBLE_AT_ZOOM,
          'circle-stroke-opacity': VISIBLE_AT_ZOOM,
        },
      },
      beforeId
    );
  }
  if (!map.getLayer(LABEL_LAYER)) {
    map.addLayer(
      {
        id: LABEL_LAYER,
        type: 'symbol',
        source: DISTANCE_MARKER_SOURCE_ID,
        layout: {
          'icon-image': ['concat', IMAGE_PREFIX, ['get', 'label']],
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          'icon-padding': 0,
        },
        paint: { 'icon-opacity': VISIBLE_AT_ZOOM },
      },
      beforeId
    );
  }
}

/**
 * Creates the source and layers if the style lacks them, applies the colours, and replaces the
 * markers. Safe to call on every change and after every `style.load`.
 */
export function setDistanceMarkers(
  map: maplibregl.Map,
  markers: readonly DistanceMarker[],
  _routeColor: string,
  isDarkMap: boolean
): void {
  registerImageHandler(map);
  ensureLayers(map, isDarkMap);
  map.setPaintProperty(DOT_LAYER, 'circle-color', markerFill(isDarkMap));
  map.setPaintProperty(DOT_LAYER, 'circle-stroke-color', casingColor(isDarkMap));
  const src = map.getSource(DISTANCE_MARKER_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
  src?.setData(distanceMarkersGeoJSON(markers));
  if (import.meta.env.DEV) {
    // Dev builds only: lets browser checks read the source without map tiles or pixels.
    (globalThis as { waylineDebugMap?: maplibregl.Map }).waylineDebugMap = map;
  }
}
