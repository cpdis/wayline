import type * as maplibregl from 'maplibre-gl';
import { decodeParts, type LngLat } from '../../shared/heatmap/polyline';
import type { PrivacyZone } from '../../shared/heatmap/privacy';
import type { HeatmapSport } from '../../shared/heatmap/track';
import type { StoredTrack } from '../lib/heatmap/data';
import {
  getHeatmapState,
  placeZoneAt,
  subscribeHeatmap,
  tracksInRange,
  type CrewTrack,
  type HeatmapState,
} from '../lib/heatmap/store';

/**
 * Personal and crew heatmap layers for MapCanvas. Self-contained: it reads the heatmap store,
 * owns its sources and layers, and re-adds them after every style reload (it does not take part
 * in MapCanvas's transformStyle preservation, so a basemap switch simply re-seeds it).
 *
 * Look: each track is drawn twice, a wide, blurred, very transparent line under a thin core.
 * Lines are separate overlapping geometries, so where tracks pile up the alpha accumulates and
 * the usual routes glow while a street run once stays faint. MapLibre has no additive blending
 * for line layers; on dark and satellite basemaps the bright plan colours read as a glow, on
 * light basemaps deeper tones of the same hues keep the contrast.
 *
 * Cost: tracks are grouped into MultiLineString features (CHUNK_SIZE tracks per feature, one
 * sport per feature) in a single GeoJSON source per layer set, so 1,000 tracks are about a
 * dozen features. The sport filter is a layer filter (no rebuild); a date-range change rebuilds.
 */

const SOURCE_PERSONAL = 'heatmap-personal';
const SOURCE_CREW = 'heatmap-crew';
const SOURCE_ZONES = 'heatmap-zones';
const LAYERS_PERSONAL = ['heatmap-personal-glow', 'heatmap-personal-core'] as const;
const LAYERS_CREW = ['heatmap-crew-glow', 'heatmap-crew-core'] as const;
const LAYER_ZONE_FILL = 'heatmap-zones-fill';
const LAYER_ZONE_LINE = 'heatmap-zones-line';
/** The lowest route layer: heatmap layers go beneath it. */
const BELOW_LAYER = 'import-ghost-line';
const CHUNK_SIZE = 100;
const SPORTS: readonly HeatmapSport[] = ['bike', 'other', 'run'];

/** Plan colours (#fb923c runs, #38bdf8 rides) for dark and satellite maps; deeper tones on light maps. */
const PALETTE = {
  bright: { run: '#fb923c', bike: '#38bdf8', other: '#c4b5fd' },
  deep: { run: '#ea580c', bike: '#0369a1', other: '#7c3aed' },
} as const;

type FC = GeoJSON.FeatureCollection<GeoJSON.MultiLineString | GeoJSON.Polygon>;

const emptyCollection = (): FC => ({ type: 'FeatureCollection', features: [] });
const NO_CREW: readonly CrewTrack[] = [];
const NO_ZONES: readonly PrivacyZone[] = [];

const decoded = new WeakMap<StoredTrack, LngLat[][]>();
function partsOf(track: StoredTrack): LngLat[][] {
  let parts = decoded.get(track);
  if (!parts) {
    parts = decodeParts(track.encoded);
    decoded.set(track, parts);
  }
  return parts;
}

/** Chunked MultiLineStrings, one sport per feature. Exported for tests and measurements. */
export function buildHeatmapCollection(
  tracks: Iterable<{ sport: HeatmapSport; parts: LngLat[][] }>
): GeoJSON.FeatureCollection<GeoJSON.MultiLineString> {
  const open: Record<HeatmapSport, { lines: LngLat[][]; count: number }> = {
    run: { lines: [], count: 0 },
    bike: { lines: [], count: 0 },
    other: { lines: [], count: 0 },
  };
  const features: GeoJSON.Feature<GeoJSON.MultiLineString>[] = [];
  const flush = (sport: HeatmapSport): void => {
    const bucket = open[sport];
    if (bucket.lines.length === 0) return;
    features.push({
      type: 'Feature',
      properties: { sport, tracks: bucket.count, order: SPORTS.indexOf(sport) },
      geometry: { type: 'MultiLineString', coordinates: bucket.lines },
    });
    open[sport] = { lines: [], count: 0 };
  };
  for (const track of tracks) {
    const bucket = open[track.sport];
    for (const part of track.parts) bucket.lines.push(part);
    bucket.count += 1;
    if (bucket.count >= CHUNK_SIZE) flush(track.sport);
  }
  for (const sport of SPORTS) flush(sport);
  return { type: 'FeatureCollection', features };
}

function circlePolygon(zone: PrivacyZone, steps = 64): GeoJSON.Polygon {
  const ring: LngLat[] = [];
  const dLat = zone.radiusM / 111_195;
  const dLng = dLat / Math.max(0.01, Math.cos((zone.lat * Math.PI) / 180));
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * 2 * Math.PI;
    ring.push([zone.lng + Math.cos(a) * dLng, zone.lat + Math.sin(a) * dLat]);
  }
  return { type: 'Polygon', coordinates: [ring] };
}

export class HeatmapLayers {
  private readonly map: maplibregl.Map;
  private bright: boolean;
  private disposed = false;
  private readonly unsubscribe: () => void;
  /** What the sources currently hold, so unrelated store changes cost nothing. */
  private personalKey = '';
  private crewKey: readonly CrewTrack[] | null = null;
  private zonesKey: readonly PrivacyZone[] | null = null;
  private filterKey = '';
  /** True between a style.load and the next style replacement. */
  private ready = false;

  private readonly onStyleLoad = () => {
    // A new style dropped our sources: start from nothing and re-seed.
    this.personalKey = '';
    this.crewKey = null;
    this.zonesKey = null;
    this.filterKey = '';
    this.ready = true;
    this.sync();
  };

  constructor(map: maplibregl.Map, bright: boolean) {
    this.map = map;
    this.bright = bright;
    // Registered after MapCanvas's own style.load handler, so the route layers exist first.
    map.on('style.load', this.onStyleLoad);
    this.unsubscribe = subscribeHeatmap(() => this.sync());
  }

  /** Bright palette for dark and satellite basemaps, deep for light ones. */
  setBright(bright: boolean): void {
    if (this.bright === bright) return;
    this.bright = bright;
    this.applyPaint();
  }

  /** MapCanvas's click handler asks first; true means the click placed a privacy zone. */
  consumeClick(lngLat: { lng: number; lat: number }): boolean {
    return placeZoneAt(lngLat.lng, lngLat.lat);
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    this.map.off('style.load', this.onStyleLoad);
    this.map.getContainer().classList.remove('heatmap-placing-zone');
  }

  private beforeId(): string | undefined {
    return this.map.getLayer(BELOW_LAYER) ? BELOW_LAYER : undefined;
  }

  private colorExpression(): maplibregl.ExpressionSpecification {
    const c = this.bright ? PALETTE.bright : PALETTE.deep;
    return ['match', ['get', 'sport'], 'run', c.run, 'bike', c.bike, c.other];
  }

  private ensureLineLayers(source: string, layers: readonly [string, string], dashed: boolean): void {
    const map = this.map;
    if (!map.getSource(source)) {
      map.addSource(source, {
        type: 'geojson',
        data: emptyCollection(),
        // Tracks are already simplified to about 15 m: z13 tiles carry all the detail there is.
        maxzoom: 13,
        tolerance: 0.5,
      });
    }
    const [glow, core] = layers;
    const before = this.beforeId();
    if (!map.getLayer(glow)) {
      map.addLayer(
        {
          id: glow,
          type: 'line',
          source,
          layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': ['get', 'order'] },
          paint: {
            'line-color': this.colorExpression(),
            'line-width': ['interpolate', ['linear'], ['zoom'], 6, 2.5, 11, 5, 14, 9, 17, 16],
            'line-blur': ['interpolate', ['linear'], ['zoom'], 6, 2, 11, 4, 14, 7, 17, 12],
            'line-opacity': this.bright ? 0.16 : 0.13,
          },
        },
        before
      );
    }
    if (!map.getLayer(core)) {
      map.addLayer(
        {
          id: core,
          type: 'line',
          source,
          layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': ['get', 'order'] },
          paint: {
            'line-color': this.colorExpression(),
            'line-width': ['interpolate', ['linear'], ['zoom'], 6, 0.7, 11, 1.2, 14, 1.8, 17, 3],
            'line-opacity': this.bright ? 0.5 : 0.46,
            // Crew tracks are dashed so they can be told from your own when both are on.
            ...(dashed ? { 'line-dasharray': [2, 1.6] } : {}),
          },
        },
        before
      );
    }
  }

  private ensureZoneLayers(): void {
    const map = this.map;
    if (!map.getSource(SOURCE_ZONES)) map.addSource(SOURCE_ZONES, { type: 'geojson', data: emptyCollection() });
    const before = this.beforeId();
    if (!map.getLayer(LAYER_ZONE_FILL)) {
      map.addLayer(
        {
          id: LAYER_ZONE_FILL,
          type: 'fill',
          source: SOURCE_ZONES,
          paint: { 'fill-color': this.bright ? '#f8fafc' : '#0f172a', 'fill-opacity': 0.16 },
        },
        before
      );
    }
    if (!map.getLayer(LAYER_ZONE_LINE)) {
      map.addLayer(
        {
          id: LAYER_ZONE_LINE,
          type: 'line',
          source: SOURCE_ZONES,
          paint: {
            'line-color': this.bright ? '#f8fafc' : '#0f172a',
            'line-width': 1.6,
            'line-opacity': 0.8,
            'line-dasharray': [2, 2],
          },
        },
        before
      );
    }
  }

  private applyPaint(): void {
    const map = this.map;
    if (this.disposed || !this.ready) return;
    for (const [glow, core] of [LAYERS_PERSONAL, LAYERS_CREW]) {
      if (map.getLayer(glow)) {
        map.setPaintProperty(glow, 'line-color', this.colorExpression());
        map.setPaintProperty(glow, 'line-opacity', this.bright ? 0.16 : 0.13);
      }
      if (map.getLayer(core)) {
        map.setPaintProperty(core, 'line-color', this.colorExpression());
        map.setPaintProperty(core, 'line-opacity', this.bright ? 0.5 : 0.46);
      }
    }
    const zoneColor = this.bright ? '#f8fafc' : '#0f172a';
    if (map.getLayer(LAYER_ZONE_FILL)) map.setPaintProperty(LAYER_ZONE_FILL, 'fill-color', zoneColor);
    if (map.getLayer(LAYER_ZONE_LINE)) map.setPaintProperty(LAYER_ZONE_LINE, 'line-color', zoneColor);
  }

  private setData(source: string, data: FC | GeoJSON.FeatureCollection<GeoJSON.MultiLineString>): void {
    (this.map.getSource(source) as maplibregl.GeoJSONSource | undefined)?.setData(data);
  }

  private sync(): void {
    if (this.disposed) return;
    const s = getHeatmapState();
    this.map.getContainer().classList.toggle('heatmap-placing-zone', s.placingZone && s.panelOpen);
    if (!this.ready) return;
    try {
      this.apply(s);
    } catch {
      // The style is being replaced (basemap switch): style.load re-seeds everything.
      this.ready = false;
    }
  }

  private apply(s: HeatmapState): void {
    const map = this.map;
    const personal = s.showPersonal && s.userId !== null && s.tracks.length > 0;
    const crewTracks = s.showCrew && s.crew.status === 'ready' ? s.crew.tracks : NO_CREW;
    const zones = s.panelOpen ? s.draftZones : NO_ZONES;

    // Nothing to show and nothing ever added: leave the style untouched (most users, most visits).
    if (!personal && crewTracks.length === 0 && zones.length === 0 && !map.getSource(SOURCE_PERSONAL)) return;

    this.ensureLineLayers(SOURCE_PERSONAL, LAYERS_PERSONAL, false);
    this.ensureLineLayers(SOURCE_CREW, LAYERS_CREW, true);
    this.ensureZoneLayers();

    const personalKey = personal ? `${s.userId}|${s.tracksVersion}|${s.range}` : 'off';
    if (personalKey !== this.personalKey) {
      this.personalKey = personalKey;
      this.setData(
        SOURCE_PERSONAL,
        personal
          ? buildHeatmapCollection(
              (function* (tracks) {
                for (const track of tracks) yield { sport: track.sport, parts: partsOf(track) };
              })(tracksInRange(s.tracks, s.range))
            )
          : emptyCollection()
      );
    }

    if (crewTracks !== this.crewKey) {
      this.crewKey = crewTracks;
      this.setData(
        SOURCE_CREW,
        buildHeatmapCollection(
          (function* (tracks) {
            for (const track of tracks) yield { sport: track.s, parts: decodeParts(track.p) };
          })(crewTracks)
        )
      );
    }

    if (zones !== this.zonesKey) {
      this.zonesKey = zones;
      this.setData(SOURCE_ZONES, {
        type: 'FeatureCollection',
        features: zones.map((zone, index) => ({
          type: 'Feature',
          properties: { index },
          geometry: circlePolygon(zone),
        })),
      });
    }

    const visible = SPORTS.filter((sport) => s.sports[sport]);
    const filterKey = visible.join(',');
    if (filterKey !== this.filterKey) {
      this.filterKey = filterKey;
      const filter: maplibregl.FilterSpecification = ['in', ['get', 'sport'], ['literal', visible]];
      for (const id of [...LAYERS_PERSONAL, ...LAYERS_CREW]) {
        if (map.getLayer(id)) map.setFilter(id, filter);
      }
    }
  }
}
