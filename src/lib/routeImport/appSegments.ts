import type { RouteSegment, RoutingMode, Sport, Waypoint } from '../../types/route';
import { estimateMovingTimeSeconds } from '../geo';
import { buildLegKey, buildSegmentKey } from '../routing';
import type { ExactTrace } from './simplify';

export interface ExactTraceRoute {
  /** All `modeFromPrev: 'manual'`, coordinates identical to the leg endpoints. */
  waypoints: Waypoint[];
  /** segments[i] joins waypoints[i] -> waypoints[i + 1]; `key` is the routing context key. */
  segments: RouteSegment[];
  /** Same as segments.map(s => s.key): pass as `activeKeys` so pruning never drops them. */
  contextKeys: string[];
  /** Endpoint-cache keys, for `commitLocalSegment(segment, endpointKeys[i], contextKeys[i])`. */
  endpointKeys: string[];
}

/**
 * Materialises an Exact Trace as app waypoints plus `manual` RouteSegments whose keys
 * match what `getImmediateSegments` looks up (`buildLegKey`). Seed them into the shared
 * segment cache (and optionally the local LRU) *before* writing the waypoints, and the
 * route engine reports every leg as `fresh` instead of drawing straight manual lines.
 *
 * Note: the key embeds `sport`, so if the room's sport may change, build and cache the
 * segments for both sports.
 */
export function buildExactTraceRoute(
  trace: ExactTrace,
  opts: { sport: Sport; createId: () => string; firstMode?: RoutingMode }
): ExactTraceRoute {
  const waypoints: Waypoint[] = trace.anchors.map((a, i) => ({
    id: opts.createId(),
    lng: a.lng,
    lat: a.lat,
    modeFromPrev: i === 0 ? (opts.firstMode ?? 'manual') : 'manual',
  }));
  const segments: RouteSegment[] = [];
  const contextKeys: string[] = [];
  const endpointKeys: string[] = [];
  for (let i = 0; i < trace.legs.length; i++) {
    const leg = trace.legs[i];
    const from = waypoints[i];
    const to = waypoints[i + 1];
    if (!leg || !from || !to) continue;
    const key = buildLegKey(waypoints, i, opts.sport);
    contextKeys.push(key);
    endpointKeys.push(buildSegmentKey(from, to, 'manual', opts.sport));
    segments.push({
      key,
      fromId: from.id,
      toId: to.id,
      mode: 'manual',
      sport: opts.sport,
      coords: leg.coords,
      distanceMeters: Math.round(leg.distanceMeters * 10) / 10,
      ascentMeters: leg.ascentMeters,
      descentMeters: leg.descentMeters,
      durationSeconds: estimateMovingTimeSeconds(leg.distanceMeters, leg.ascentMeters, opts.sport),
      provider: 'manual',
      maneuvers: [],
    });
  }
  return { waypoints, segments, contextKeys, endpointKeys };
}
