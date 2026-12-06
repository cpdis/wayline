import type { StyleSpecification } from 'maplibre-gl';
import type { ApiKeysConfig, BasemapId } from '../types/route';

function rasterStyle(
  sourceId: string,
  tiles: string[],
  attribution: string,
  tileSize = 256,
  maxzoom = 19
): StyleSpecification {
  return {
    version: 8,
    sources: {
      [sourceId]: {
        type: 'raster',
        tiles,
        tileSize,
        attribution,
        maxzoom,
      },
    },
    layers: [
      {
        id: `${sourceId}-layer`,
        type: 'raster',
        source: sourceId,
        minzoom: 0,
        maxzoom: 22,
      },
    ],
  };
}

/**
 * Resolves the best MapLibre style URL or StyleSpecification based on configured API keys and theme.
 * - Uses Mapbox Outdoors v12 / Navigation Night v1 / Satellite Streets v12 when a Mapbox token is set.
 * - Uses Stadia Maps Outdoors / Alidade Smooth Dark / Alidade Satellite when a Stadia API key is set.
 * - Falls back seamlessly to zero-key OpenFreeMap Liberty, CARTO Dark Matter, OpenTopoMap, and Esri Satellite.
 */
export function resolveMapStyle(
  basemap: BasemapId,
  keys: ApiKeysConfig,
  isDark = false
): string | StyleSpecification {
  const { mapboxToken, stadiaApiKey } = keys;

  if (basemap === 'satellite') {
    if (mapboxToken) {
      return rasterStyle(
        'mapbox-satellite',
        [
          `https://api.mapbox.com/styles/v1/mapbox/satellite-streets-v12/tiles/512/{z}/{x}/{y}@2x?access_token=${encodeURIComponent(mapboxToken)}`,
        ],
        '© Mapbox © OpenStreetMap',
        512,
        20
      );
    }
    if (stadiaApiKey) {
      return `https://tiles.stadiamaps.com/styles/alidade_satellite.json?api_key=${encodeURIComponent(stadiaApiKey)}`;
    }
    return rasterStyle(
      'esri-satellite',
      [
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      ],
      'Tiles © Esri',
      256,
      18
    );
  }

  if (basemap === 'topo') {
    if (stadiaApiKey) {
      return `https://tiles.stadiamaps.com/styles/stamen_terrain.json?api_key=${encodeURIComponent(stadiaApiKey)}`;
    }
    return rasterStyle(
      'opentopomap',
      [
        'https://a.tile.opentopomap.org/{z}/{x}/{y}.png',
        'https://b.tile.opentopomap.org/{z}/{x}/{y}.png',
        'https://c.tile.opentopomap.org/{z}/{x}/{y}.png',
      ],
      '© OpenStreetMap contributors, SRTM | Style: © OpenTopoMap',
      256,
      17
    );
  }

  // Default: 'outdoors' — adapts cleanly to dark mode with Mapbox Navigation Night / CARTO Dark Matter
  if (isDark) {
    if (stadiaApiKey) {
      return `https://tiles.stadiamaps.com/styles/alidade_smooth_dark.json?api_key=${encodeURIComponent(stadiaApiKey)}`;
    }
    if (mapboxToken) {
      return rasterStyle(
        'mapbox-night',
        [
          `https://api.mapbox.com/styles/v1/mapbox/navigation-night-v1/tiles/512/{z}/{x}/{y}@2x?access_token=${encodeURIComponent(mapboxToken)}`,
        ],
        '© Mapbox © OpenStreetMap',
        512,
        20
      );
    }
    return rasterStyle(
      'carto-dark',
      [
        'https://a.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png',
        'https://b.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png',
        'https://c.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png',
        'https://d.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png',
      ],
      '© OpenStreetMap contributors © CARTO',
      256,
      20
    );
  }

  if (stadiaApiKey) {
    return `https://tiles.stadiamaps.com/styles/outdoors.json?api_key=${encodeURIComponent(stadiaApiKey)}`;
  }
  if (mapboxToken) {
    return rasterStyle(
      'mapbox-outdoors',
      [
        `https://api.mapbox.com/styles/v1/mapbox/outdoors-v12/tiles/512/{z}/{x}/{y}@2x?access_token=${encodeURIComponent(mapboxToken)}`,
      ],
      '© Mapbox © OpenStreetMap',
      512,
      20
    );
  }
  // Zero-key crisp vector tiles via OpenFreeMap Liberty
  return 'https://tiles.openfreemap.org/styles/liberty';
}

export function getActiveMapProviderLabel(
  basemap: BasemapId,
  keys: ApiKeysConfig,
  isDark = false
): string {
  if (basemap === 'satellite') {
    if (keys.mapboxToken) return 'Mapbox Satellite';
    if (keys.stadiaApiKey) return 'Stadia Satellite';
    return 'Esri Imagery';
  }
  if (basemap === 'topo') {
    if (keys.stadiaApiKey) return 'Stadia Terrain';
    return 'OpenTopoMap';
  }
  if (isDark) {
    if (keys.stadiaApiKey) return 'Stadia Dark';
    if (keys.mapboxToken) return 'Mapbox Night';
    return 'CARTO Dark';
  }
  if (keys.stadiaApiKey) return 'Stadia Outdoors';
  if (keys.mapboxToken) return 'Mapbox Outdoors';
  return 'OpenFreeMap Vector';
}

/**
 * Returns a base color matching the active basemap so mobile Safari's translucent
 * status bar and bottom Liquid Glass toolbar blend seamlessly with the map.
 */
export function getBasemapChromeColor(basemap: BasemapId, isDark: boolean): string {
  if (basemap === 'satellite') return '#141d26';
  if (basemap === 'topo') return '#e4e8dc';
  return isDark ? '#26383c' : '#e4ebe1';
}
