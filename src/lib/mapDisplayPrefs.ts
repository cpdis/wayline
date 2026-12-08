import { useSyncExternalStore } from 'react';

/**
 * Per-device map display options for the Pro overlays (gradient route colouring, the water /
 * toilet / cafe overlay). A tiny module store so the layers control (FloatingTools) and the map
 * (MapCanvas) share it without threading props through App. These are wishes: consumers still
 * gate on `useEntitlements().isPro` and `useBilling().billingAvailable`.
 */
export type RouteColoringMode = 'off' | 'gradient';

export interface MapDisplayPrefs {
  routeColoring: RouteColoringMode;
  poiOverlay: boolean;
}

const STORAGE_KEY = 'wayline:map_display_v1';
const DEFAULTS: MapDisplayPrefs = { routeColoring: 'off', poiOverlay: false };

function load(): MapDisplayPrefs {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULTS;
    const parsed = JSON.parse(raw) as Partial<MapDisplayPrefs>;
    return {
      routeColoring: parsed.routeColoring === 'gradient' ? 'gradient' : 'off',
      poiOverlay: parsed.poiOverlay === true,
    };
  } catch {
    return DEFAULTS;
  }
}

let state: MapDisplayPrefs = load();
const listeners = new Set<() => void>();

export function getMapDisplayPrefs(): MapDisplayPrefs {
  return state;
}

export function setMapDisplayPrefs(patch: Partial<MapDisplayPrefs>): void {
  const next = { ...state, ...patch };
  if (next.routeColoring === state.routeColoring && next.poiOverlay === state.poiOverlay) return;
  state = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Storage full or blocked: keep the in-memory value.
  }
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useMapDisplayPrefs(): MapDisplayPrefs {
  return useSyncExternalStore(subscribe, getMapDisplayPrefs, getMapDisplayPrefs);
}
