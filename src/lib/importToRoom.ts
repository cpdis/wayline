import type { ApiKeysConfig, RoutingMode, Sport, Waypoint } from '../types/route';
import { MAIN_VARIANT_ID, type RoomActionsContextValue } from '../sync/RoomContext';
import { createId } from './config';
import { computeElevationGainLoss } from './geo';
import { commitLocalSegment, fetchElevations } from './routing';
import {
  buildExactTraceRoute,
  type ExactTrace,
  type ExactTraceRoute,
  type RemixResult,
} from './routeImport';

/**
 * Glue between the import library (`routeImport`) and a room. Only uses room actions, so it
 * behaves the same on the Local, Liveblocks and Cloudflare transports.
 */

export type ImportMode = 'remix' | 'exact';

/** Name for the new variant: the track's own name, else the file name without extension. */
export function importVariantName(trackName: string | undefined, fileName: string): string {
  const fromFile = fileName.replace(/\.(gpx|tcx|fit)$/i, '').replace(/[_]+/g, ' ');
  const name = (trackName?.trim() || fromFile.trim() || 'Imported route').replace(/\s+/g, ' ');
  return name.length > 40 ? `${name.slice(0, 39).trimEnd()}…` : name;
}

/** Routing mode for Remix legs: the room default, unless that is `manual` (then trail). */
export function remixRoutingMode(defaultMode: RoutingMode): RoutingMode {
  return defaultMode === 'manual' ? 'trail' : defaultMode;
}

export function buildRemixWaypoints(remix: RemixResult, mode: RoutingMode): Waypoint[] {
  return remix.waypoints.map((p) => ({
    id: createId('wp'),
    lng: p.lng,
    lat: p.lat,
    modeFromPrev: mode,
  }));
}

/**
 * Files without elevation: look it up (sampled, one request) and recompute ascent/descent per
 * leg. Returns the trace unchanged when the lookup fails, so the import still works (flat).
 */
export async function fillMissingElevation(
  trace: ExactTrace,
  keys: ApiKeysConfig,
  signal?: AbortSignal
): Promise<{ trace: ExactTrace; filled: boolean }> {
  if (trace.hasElevation || trace.legs.length === 0) return { trace, filled: false };
  const flat: [number, number][] = [];
  for (const leg of trace.legs) for (const [lng, lat] of leg.coords) flat.push([lng, lat]);
  let withEle: [number, number, number][];
  try {
    withEle = await fetchElevations(flat, keys, signal);
  } catch {
    return { trace, filled: false };
  }
  if (withEle.length !== flat.length) return { trace, filled: false };
  let offset = 0;
  let totalAscent = 0;
  let totalDescent = 0;
  const legs = trace.legs.map((leg) => {
    const coords = withEle
      .slice(offset, offset + leg.coords.length)
      .map(([lng, lat, ele]) => [lng, lat, Math.round(ele * 10) / 10] as [number, number, number]);
    offset += leg.coords.length;
    const { ascent, descent } = computeElevationGainLoss(coords);
    totalAscent += ascent;
    totalDescent += descent;
    return { ...leg, coords, ascentMeters: ascent, descentMeters: descent };
  });
  return {
    trace: {
      ...trace,
      legs,
      hasElevation: true,
      totalAscentMeters: totalAscent,
      totalDescentMeters: totalDescent,
    },
    filled: true,
  };
}

export function buildExactImport(trace: ExactTrace, sport: Sport): ExactTraceRoute {
  return buildExactTraceRoute(trace, { sport, createId: () => createId('wp') });
}

/**
 * Seeds the exact legs into the tab's segment cache and the room's shared cache. Must run
 * BEFORE the waypoints are written: the shared cache never overwrites an existing key, so a
 * straight placeholder computed first would win. `extraActiveKeys` are the keys other variants
 * are currently showing, so the cache pruning does not evict them to make room.
 */
export function seedExactSegments(
  route: ExactTraceRoute,
  actions: Pick<RoomActionsContextValue, 'cacheSegments'>,
  extraActiveKeys: string[] = []
): void {
  route.segments.forEach((seg, i) => {
    const endpointKey = route.endpointKeys[i];
    const contextKey = route.contextKeys[i];
    if (endpointKey && contextKey) commitLocalSegment(seg, endpointKey, contextKey);
  });
  actions.cacheSegments(route.segments, [...route.contextKeys, ...extraActiveKeys]);
}

/**
 * Adds the imported waypoints to the room: as a new variant, or as Main when the room is empty
 * (there is no bulk "set waypoints" action, so Main goes through a variant that is adopted).
 * Returns the id that ends up active.
 */
export function commitImportedWaypoints(
  actions: Pick<RoomActionsContextValue, 'createVariant' | 'adoptVariantAsMain'>,
  waypoints: Waypoint[],
  name: string,
  asMain: boolean
): string {
  const variantId = actions.createVariant(waypoints, name);
  if (!asMain) return variantId;
  actions.adoptVariantAsMain(variantId);
  return MAIN_VARIANT_ID;
}
