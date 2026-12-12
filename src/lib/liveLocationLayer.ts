import * as maplibregl from 'maplibre-gl';
import type * as GeoJSON from 'geojson';
import { circlePolygon, unwrapDeg, type LiveFix } from './liveLocation';

/**
 * Draws the live-location blue dot, heading cone and accuracy circle. The dot and cone are a DOM
 * marker (so the cone can turn with a CSS transition); the accuracy circle is a GeoJSON polygon in
 * metres so it scales with zoom. Owns its source and layers, re-adds them after a basemap switch,
 * and removes everything on {@link LiveLocationLayer.destroy}.
 */

const SOURCE_ID = 'live-location-accuracy';
const FILL_LAYER_ID = 'live-location-accuracy-fill';
const LINE_LAYER_ID = 'live-location-accuracy-line';
/** A fix older than this greys the dot (lost signal). */
export const LIVE_FIX_STALE_MS = 30_000;

export class LiveLocationLayer {
  private readonly map: maplibregl.Map;
  private fix: LiveFix | null = null;
  private heading: number | null = null;
  private drawnRotation: number | null = null;
  private marker: maplibregl.Marker | null = null;
  private root: HTMLDivElement | null = null;
  private cone: HTMLDivElement | null = null;
  private staleTimer: number | null = null;
  private destroyed = false;

  constructor(map: maplibregl.Map) {
    this.map = map;
    this.map.on('style.load', this.onStyleLoad);
    this.map.on('rotate', this.onRotate);
    this.tryEnsureLayers();
  }

  private tryEnsureLayers(): void {
    if (this.destroyed) return;
    try {
      this.ensureLayers();
    } catch {
      this.map.once('idle', () => {
        if (this.destroyed) return;
        try {
          this.ensureLayers();
          this.syncAccuracy();
        } catch {
          // The next style.load re-adds them.
        }
      });
    }
  }

  private readonly onStyleLoad = () => {
    if (this.destroyed) return;
    this.ensureLayers();
    this.syncAccuracy();
  };

  private readonly onRotate = () => this.syncHeading();

  private ensureLayers(): void {
    const map = this.map;
    if (!map.getSource(SOURCE_ID)) {
      map.addSource(SOURCE_ID, { type: 'geojson', data: this.accuracyData(), tolerance: 0.05 });
    }
    if (!map.getLayer(FILL_LAYER_ID)) {
      map.addLayer({
        id: FILL_LAYER_ID,
        type: 'fill',
        source: SOURCE_ID,
        paint: { 'fill-color': '#2563EB', 'fill-opacity': 0.12 },
      });
    }
    if (!map.getLayer(LINE_LAYER_ID)) {
      map.addLayer({
        id: LINE_LAYER_ID,
        type: 'line',
        source: SOURCE_ID,
        paint: { 'line-color': '#2563EB', 'line-opacity': 0.35, 'line-width': 1 },
      });
    }
  }

  private accuracyData(): GeoJSON.FeatureCollection {
    const f = this.fix;
    if (!f || !(f.accuracy > 0)) return { type: 'FeatureCollection', features: [] };
    return {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {},
          geometry: { type: 'Polygon', coordinates: [circlePolygon(f.lng, f.lat, f.accuracy)] },
        },
      ],
    };
  }

  private syncAccuracy(): void {
    if (this.destroyed) return;
    const src = this.map.getSource(SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
    src?.setData(this.accuracyData());
  }

  private ensureMarker(): void {
    if (this.marker || !this.fix) return;
    const root = document.createElement('div');
    root.className = 'live-loc-marker';
    root.setAttribute('data-testid', 'live-location-marker');
    root.setAttribute('aria-hidden', 'true');
    const cone = document.createElement('div');
    cone.className = 'live-loc-cone';
    const dot = document.createElement('div');
    dot.className = 'live-loc-dot';
    root.append(cone, dot);
    this.root = root;
    this.cone = cone;
    this.marker = new maplibregl.Marker({ element: root })
      .setLngLat([this.fix.lng, this.fix.lat])
      .addTo(this.map);
  }

  private syncHeading(): void {
    const cone = this.cone;
    if (!cone) return;
    if (this.heading === null) {
      cone.classList.remove('visible');
      return;
    }
    // Heading is clockwise from north; screen rotation also subtracts the map's bearing.
    const target = this.heading - this.map.getBearing();
    const next = this.drawnRotation === null ? target : unwrapDeg(this.drawnRotation, target);
    this.drawnRotation = next;
    cone.style.transform = `rotate(${next}deg)`;
    cone.classList.add('visible');
  }

  private markStale = () => {
    if (!this.root || !this.fix) return;
    this.root.classList.toggle('stale', Date.now() - this.fix.timestamp > LIVE_FIX_STALE_MS);
  };

  setFix(fix: LiveFix): void {
    if (this.destroyed) return;
    this.fix = fix;
    this.ensureMarker();
    this.marker?.setLngLat([fix.lng, fix.lat]);
    this.markStale();
    if (this.staleTimer === null) this.staleTimer = window.setInterval(this.markStale, 5000);
    this.tryEnsureLayers();
    this.syncAccuracy();
    this.syncHeading();
  }

  setHeading(deg: number | null): void {
    if (this.destroyed) return;
    this.heading = deg;
    this.syncHeading();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.map.off('style.load', this.onStyleLoad);
    this.map.off('rotate', this.onRotate);
    if (this.staleTimer !== null) window.clearInterval(this.staleTimer);
    this.marker?.remove();
    this.marker = null;
    try {
      if (this.map.getLayer(LINE_LAYER_ID)) this.map.removeLayer(LINE_LAYER_ID);
      if (this.map.getLayer(FILL_LAYER_ID)) this.map.removeLayer(FILL_LAYER_ID);
      if (this.map.getSource(SOURCE_ID)) this.map.removeSource(SOURCE_ID);
    } catch {
      // The map may already be gone (unmount).
    }
  }
}
