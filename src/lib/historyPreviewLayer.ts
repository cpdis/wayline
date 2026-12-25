import type * as maplibregl from 'maplibre-gl';
import type * as GeoJSON from 'geojson';
import type { LngLat } from './routeDiff';

/**
 * Map preview for one history version: the version's line in grey under the live route, the
 * stretches only the live route has in green, and the stretches only the version had in red,
 * dashed. Owns its source and layers, re-adds them after a basemap switch, removes them on destroy.
 */
const SOURCE_ID = 'history-preview';
const OLD_LAYER = 'history-preview-old';
const REMOVED_LAYER = 'history-preview-removed';
const ADDED_CASING_LAYER = 'history-preview-added-casing';
const ADDED_LAYER = 'history-preview-added';
/** The live route's casing (MapCanvas): the version's grey line goes underneath it. */
const ROUTE_CASING_LAYER = 'route-casing';
const LAYERS = [ADDED_LAYER, ADDED_CASING_LAYER, REMOVED_LAYER, OLD_LAYER];

export const HISTORY_ADDED_COLOR = '#16A34A';
export const HISTORY_REMOVED_COLOR = '#DC2626';

export interface HistoryPreviewData {
  version: LngLat[][];
  added: LngLat[][];
  removed: LngLat[][];
}

const EMPTY: HistoryPreviewData = { version: [], added: [], removed: [] };

export class HistoryPreviewLayer {
  private readonly map: maplibregl.Map;
  private data: HistoryPreviewData = EMPTY;
  private destroyed = false;

  constructor(map: maplibregl.Map) {
    this.map = map;
    this.map.on('style.load', this.onStyleLoad);
    this.tryEnsureLayers();
  }

  private readonly onStyleLoad = () => {
    if (this.destroyed) return;
    this.ensureLayers();
    this.sync();
  };

  private tryEnsureLayers(): void {
    if (this.destroyed) return;
    try {
      this.ensureLayers();
    } catch {
      this.map.once('idle', () => {
        if (this.destroyed) return;
        try {
          this.ensureLayers();
          this.sync();
        } catch {
          // The next style.load re-adds them.
        }
      });
    }
  }

  private ensureLayers(): void {
    const map = this.map;
    if (!map.getSource(SOURCE_ID)) {
      map.addSource(SOURCE_ID, { type: 'geojson', data: this.featureCollection() });
    }
    const add = (layer: maplibregl.LineLayerSpecification, beforeId?: string) => {
      if (!map.getLayer(layer.id)) map.addLayer(layer, beforeId && map.getLayer(beforeId) ? beforeId : undefined);
    };
    add({
      id: OLD_LAYER,
      type: 'line',
      source: SOURCE_ID,
      filter: ['==', ['get', 'kind'], 'version'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#64748B', 'line-width': 7, 'line-opacity': 0.35 },
    }, ROUTE_CASING_LAYER);
    add({
      id: REMOVED_LAYER,
      type: 'line',
      source: SOURCE_ID,
      filter: ['==', ['get', 'kind'], 'removed'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': HISTORY_REMOVED_COLOR, 'line-width': 4, 'line-dasharray': [1.6, 1.2] },
    });
    add({
      id: ADDED_CASING_LAYER,
      type: 'line',
      source: SOURCE_ID,
      filter: ['==', ['get', 'kind'], 'added'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#ffffff', 'line-width': 9, 'line-opacity': 0.9 },
    });
    add({
      id: ADDED_LAYER,
      type: 'line',
      source: SOURCE_ID,
      filter: ['==', ['get', 'kind'], 'added'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': HISTORY_ADDED_COLOR, 'line-width': 5 },
    });
  }

  private featureCollection(): GeoJSON.FeatureCollection {
    const features: GeoJSON.Feature[] = [];
    const push = (kind: string, lines: LngLat[][]) => {
      for (const coords of lines) {
        if (coords.length < 2) continue;
        features.push({ type: 'Feature', properties: { kind }, geometry: { type: 'LineString', coordinates: coords } });
      }
    };
    push('version', this.data.version);
    push('removed', this.data.removed);
    push('added', this.data.added);
    return { type: 'FeatureCollection', features };
  }

  private sync(): void {
    if (this.destroyed) return;
    const src = this.map.getSource(SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
    src?.setData(this.featureCollection());
  }

  setData(data: HistoryPreviewData | null): void {
    this.data = data ?? EMPTY;
    this.tryEnsureLayers();
    this.sync();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.map.off('style.load', this.onStyleLoad);
    try {
      for (const id of LAYERS) if (this.map.getLayer(id)) this.map.removeLayer(id);
      if (this.map.getSource(SOURCE_ID)) this.map.removeSource(SOURCE_ID);
    } catch {
      // The map may already be gone.
    }
  }
}
