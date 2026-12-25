import type * as maplibregl from 'maplibre-gl';
import { decodeParts, type LngLat } from '../../shared/heatmap/polyline';
import { getStravaState, subscribeStrava, type StravaState } from '../lib/strava/store';
import type { StravaLine } from '../lib/strava/types';
import { buildHeatmapCollection } from './heatmapLayer';

/**
 * "My Strava runs" layer for MapCanvas: the signed-in athlete's own Strava activities, drawn the
 * same way as the personal heatmap (a wide blurred glow under a thin core, so repeated routes
 * build up) in one colour of its own, so it can be told from imported tracks when both are on.
 *
 * Same lifecycle as HeatmapLayers: it reads its store, owns its source and layers, and re-adds
 * them after every style reload. It sits beneath the route layers.
 */

const SOURCE = 'strava-runs';
const LAYER_GLOW = 'strava-runs-glow';
const LAYER_CORE = 'strava-runs-core';
const BELOW_LAYER = 'import-ghost-line';
const COLOR = { bright: '#f472b6', deep: '#be185d' } as const;

const decoded = new WeakMap<StravaLine, LngLat[][]>();
function partsOf(line: StravaLine): LngLat[][] {
  let parts = decoded.get(line);
  if (!parts) {
    parts = decodeParts(line.p);
    decoded.set(line, parts);
  }
  return parts;
}

export class StravaLayers {
  private readonly map: maplibregl.Map;
  private bright: boolean;
  private disposed = false;
  private ready = false;
  private dataKey = '';
  private readonly unsubscribe: () => void;

  private readonly onStyleLoad = () => {
    this.dataKey = '';
    this.ready = true;
    this.sync();
  };

  constructor(map: maplibregl.Map, bright: boolean) {
    this.map = map;
    this.bright = bright;
    map.on('style.load', this.onStyleLoad);
    this.unsubscribe = subscribeStrava(() => this.sync());
  }

  setBright(bright: boolean): void {
    if (this.bright === bright) return;
    this.bright = bright;
    if (!this.ready || this.disposed) return;
    const color = bright ? COLOR.bright : COLOR.deep;
    for (const id of [LAYER_GLOW, LAYER_CORE]) {
      if (this.map.getLayer(id)) this.map.setPaintProperty(id, 'line-color', color);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    this.map.off('style.load', this.onStyleLoad);
  }

  private ensureLayers(): void {
    const map = this.map;
    if (!map.getSource(SOURCE)) {
      map.addSource(SOURCE, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
        maxzoom: 13,
        tolerance: 0.5,
      });
    }
    const before = map.getLayer(BELOW_LAYER) ? BELOW_LAYER : undefined;
    const color = this.bright ? COLOR.bright : COLOR.deep;
    if (!map.getLayer(LAYER_GLOW)) {
      map.addLayer(
        {
          id: LAYER_GLOW,
          type: 'line',
          source: SOURCE,
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': color,
            'line-width': ['interpolate', ['linear'], ['zoom'], 6, 2.5, 11, 5, 14, 9, 17, 16],
            'line-blur': ['interpolate', ['linear'], ['zoom'], 6, 2, 11, 4, 14, 7, 17, 12],
            'line-opacity': 0.15,
          },
        },
        before
      );
    }
    if (!map.getLayer(LAYER_CORE)) {
      map.addLayer(
        {
          id: LAYER_CORE,
          type: 'line',
          source: SOURCE,
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': color,
            'line-width': ['interpolate', ['linear'], ['zoom'], 6, 0.7, 11, 1.2, 14, 1.8, 17, 3],
            'line-opacity': 0.5,
          },
        },
        before
      );
    }
  }

  private sync(): void {
    if (this.disposed || !this.ready) return;
    try {
      this.apply(getStravaState());
    } catch {
      // The style is being replaced: style.load re-seeds.
      this.ready = false;
    }
  }

  private apply(s: StravaState): void {
    const on = s.show && s.connected && s.userId !== null && s.activities.length > 0;
    // Nothing to show and nothing ever added: leave the style untouched.
    if (!on && !this.map.getSource(SOURCE)) return;
    this.ensureLayers();
    const key = on ? `${s.userId}|${s.version}` : 'off';
    if (key === this.dataKey) return;
    this.dataKey = key;
    const data = on
      ? buildHeatmapCollection(
          (function* (lines) {
            for (const line of lines) yield { sport: line.sport, parts: partsOf(line) };
          })(s.activities)
        )
      : { type: 'FeatureCollection' as const, features: [] };
    (this.map.getSource(SOURCE) as maplibregl.GeoJSONSource | undefined)?.setData(data);
  }
}
