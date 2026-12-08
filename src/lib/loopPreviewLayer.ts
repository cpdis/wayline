import * as maplibregl from 'maplibre-gl';
import type * as GeoJSON from 'geojson';

/**
 * Lightweight map preview for generated loops: one GeoJSON source with every candidate (the
 * highlighted one drawn on top, brighter and wider) plus a start-point marker. Owns its own source
 * and layers, re-adds them after every style reload (basemap switch), and removes everything on
 * {@link LoopPreviewLayer.destroy}.
 */
export interface LoopPreviewLine {
  id: string;
  color: string;
  coords: [number, number][];
}

const SOURCE_ID = 'loop-preview';
const CASING_LAYER_ID = 'loop-preview-casing';
const LINE_LAYER_ID = 'loop-preview-line';

export class LoopPreviewLayer {
  private readonly map: maplibregl.Map;
  private lines: LoopPreviewLine[] = [];
  private highlightId: string | null = null;
  private marker: maplibregl.Marker | null = null;
  private destroyed = false;

  constructor(map: maplibregl.Map) {
    this.map = map;
    this.map.on('style.load', this.onStyleLoad);
    this.tryEnsureLayers();
  }

  /** Adds the layers now, or once the style can take them (mid style switch it cannot). */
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

  private readonly onStyleLoad = () => {
    if (this.destroyed) return;
    this.ensureLayers();
    this.sync();
  };

  private ensureLayers(): void {
    const map = this.map;
    if (!map.getSource(SOURCE_ID)) {
      map.addSource(SOURCE_ID, { type: 'geojson', data: this.featureCollection() });
    }
    if (!map.getLayer(CASING_LAYER_ID)) {
      map.addLayer({
        id: CASING_LAYER_ID,
        type: 'line',
        source: SOURCE_ID,
        layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': ['get', 'rank'] },
        paint: {
          'line-color': '#ffffff',
          'line-width': ['case', ['==', ['get', 'highlight'], 1], 9, 6],
          'line-opacity': ['case', ['==', ['get', 'highlight'], 1], 0.95, 0.55],
        },
      });
    }
    if (!map.getLayer(LINE_LAYER_ID)) {
      map.addLayer({
        id: LINE_LAYER_ID,
        type: 'line',
        source: SOURCE_ID,
        layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': ['get', 'rank'] },
        paint: {
          'line-color': ['get', 'color'],
          'line-width': ['case', ['==', ['get', 'highlight'], 1], 5, 3],
          'line-opacity': ['case', ['==', ['get', 'highlight'], 1], 1, 0.6],
          'line-dasharray': [2, 1.4],
        },
      });
    }
  }

  private featureCollection(): GeoJSON.FeatureCollection {
    return {
      type: 'FeatureCollection',
      features: this.lines
        .filter((l) => l.coords.length >= 2)
        .map((l) => {
          const hi = l.id === this.highlightId ? 1 : 0;
          return {
            type: 'Feature',
            properties: { id: l.id, color: l.color, highlight: hi, rank: hi },
            geometry: { type: 'LineString', coordinates: l.coords },
          };
        }),
    };
  }

  private sync(): void {
    if (this.destroyed) return;
    const src = this.map.getSource(SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
    src?.setData(this.featureCollection());
  }

  setLines(lines: LoopPreviewLine[]): void {
    this.lines = lines;
    if (this.highlightId && !lines.some((l) => l.id === this.highlightId)) this.highlightId = null;
    this.tryEnsureLayers();
    this.sync();
  }

  setHighlight(id: string | null): void {
    if (this.highlightId === id) return;
    this.highlightId = id;
    this.sync();
  }

  setStart(lngLat: { lng: number; lat: number } | null): void {
    if (this.destroyed) return;
    if (!lngLat) {
      this.marker?.remove();
      this.marker = null;
      return;
    }
    if (!this.marker) {
      const el = document.createElement('div');
      el.className = 'loop-start-marker';
      el.setAttribute('aria-label', 'Loop start');
      el.setAttribute('data-testid', 'loop-start-marker');
      this.marker = new maplibregl.Marker({ element: el }).setLngLat(lngLat).addTo(this.map);
    } else {
      this.marker.setLngLat(lngLat);
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.map.off('style.load', this.onStyleLoad);
    this.marker?.remove();
    this.marker = null;
    try {
      if (this.map.getLayer(LINE_LAYER_ID)) this.map.removeLayer(LINE_LAYER_ID);
      if (this.map.getLayer(CASING_LAYER_ID)) this.map.removeLayer(CASING_LAYER_ID);
      if (this.map.getSource(SOURCE_ID)) this.map.removeSource(SOURCE_ID);
    } catch {
      // The map may already be gone (unmount); nothing left to clean.
    }
  }
}
