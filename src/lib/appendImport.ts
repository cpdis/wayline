import type { RoutingMode, Sport } from '../types/route';
import type { AppendWaypointInput, RoomActionsContextValue } from '../sync/RoomContext';
import { createId } from './config';
import { computeElevationGainLoss, haversineMeters } from './geo';
import { remixRoutingMode, seedExactSegments } from './importToRoom';
import { buildExactTraceRoute, type ExactTrace, type ExactTraceRoute } from './routeImport';

/**
 * "Add to the end of this route" for imported files: joins an imported track onto the active
 * route instead of creating a variant. Pure planning (gap, reversal, ordering) plus one commit
 * helper that caches exact geometry before writing the waypoints, as the Exact Trace import does.
 */

/** Closer than this, the file's start is treated as the route's end: no connector leg, no question. */
export const SNAP_GAP_METERS = 30;

/** How the leg from the current route end to the first imported point is drawn. */
export type ConnectorChoice = 'route' | 'straight';

export interface LngLat {
  lng: number;
  lat: number;
}

/**
 * True when the file runs the "wrong way": its END is closer to the route's end than its START,
 * so reversing it avoids a long connector back to the far end of the file.
 */
export function shouldOfferReverse(routeEnd: LngLat, trackStart: LngLat, trackEnd: LngLat): boolean {
  const toStart = haversineMeters(routeEnd.lng, routeEnd.lat, trackStart.lng, trackStart.lat);
  const toEnd = haversineMeters(routeEnd.lng, routeEnd.lat, trackEnd.lng, trackEnd.lat);
  return toEnd < toStart;
}

/** Straight-line distance from the route's end to where the (possibly reversed) file starts. */
export function connectorGapMeters(routeEnd: LngLat, firstPoint: LngLat): number {
  return haversineMeters(routeEnd.lng, routeEnd.lat, firstPoint.lng, firstPoint.lat);
}

/**
 * Mode of the connector leg. "Route the gap" uses the room's default routing mode, except that a
 * `manual` default would make it identical to "Straight line", so it routes on trails instead
 * (the same rule Remix legs follow).
 */
export function connectorMode(choice: ConnectorChoice, defaultMode: RoutingMode): RoutingMode {
  return choice === 'straight' ? 'manual' : remixRoutingMode(defaultMode);
}

export type ConnectorKind = 'snapped' | 'routed' | 'straight';

export interface RemixAppendPlan {
  /** Pass to `appendWaypoints` as is. */
  points: AppendWaypointInput[];
  connector: ConnectorKind;
  gapMeters: number;
}

/**
 * Remix: keypoints appended as normally routed waypoints. When the file starts within
 * `SNAP_GAP_METERS` of the route's end, its first keypoint is dropped and the route's end stands
 * in for it; otherwise the first keypoint's leg is the connector.
 */
export function planRemixAppend(opts: {
  routeEnd: LngLat;
  keypoints: readonly LngLat[];
  reverse: boolean;
  remixMode: RoutingMode;
  defaultMode: RoutingMode;
  connector: ConnectorChoice;
}): RemixAppendPlan {
  const pts = opts.reverse ? [...opts.keypoints].reverse() : [...opts.keypoints];
  const first = pts[0];
  if (!first) return { points: [], connector: 'snapped', gapMeters: 0 };
  const gapMeters = connectorGapMeters(opts.routeEnd, first);
  if (gapMeters < SNAP_GAP_METERS) {
    return {
      points: pts.slice(1).map((p) => ({ lng: p.lng, lat: p.lat, mode: opts.remixMode })),
      connector: 'snapped',
      gapMeters,
    };
  }
  return {
    points: pts.map((p, i) => ({
      lng: p.lng,
      lat: p.lat,
      mode: i === 0 ? connectorMode(opts.connector, opts.defaultMode) : opts.remixMode,
    })),
    connector: opts.connector === 'straight' ? 'straight' : 'routed',
    gapMeters,
  };
}

/** The same track driven the other way: anchors and legs reversed, ascent and descent swapped. */
export function reverseExactTrace(trace: ExactTrace): ExactTrace {
  return {
    anchors: [...trace.anchors].reverse(),
    legs: [...trace.legs].reverse().map((leg) => ({
      coords: [...leg.coords].reverse(),
      distanceMeters: leg.distanceMeters,
      ascentMeters: leg.descentMeters,
      descentMeters: leg.ascentMeters,
    })),
    hasElevation: trace.hasElevation,
    totalDistanceMeters: trace.totalDistanceMeters,
    totalAscentMeters: trace.totalDescentMeters,
    totalDescentMeters: trace.totalAscentMeters,
  };
}

/**
 * Moves the trace's first anchor onto the route's end and extends the first exact leg to start
 * there, so the joined route has no stub connector. Used only for gaps under `SNAP_GAP_METERS`.
 */
function snapTraceStart(trace: ExactTrace, routeEnd: LngLat, gapMeters: number): ExactTrace {
  const [leg0, ...rest] = trace.legs;
  if (!leg0 || trace.anchors.length === 0) return trace;
  const start = leg0.coords[0];
  const ele = start ? start[2] : 0;
  const coords: [number, number, number][] = [[routeEnd.lng, routeEnd.lat, ele], ...leg0.coords];
  const { ascent, descent } = trace.hasElevation
    ? computeElevationGainLoss(coords)
    : { ascent: leg0.ascentMeters, descent: leg0.descentMeters };
  return {
    ...trace,
    anchors: [{ lng: routeEnd.lng, lat: routeEnd.lat }, ...trace.anchors.slice(1)],
    legs: [
      { coords, distanceMeters: leg0.distanceMeters + gapMeters, ascentMeters: ascent, descentMeters: descent },
      ...rest,
    ],
    totalDistanceMeters: trace.totalDistanceMeters + gapMeters,
  };
}

export interface ExactAppendPlan {
  /** Pass to `appendWaypoints` AFTER seeding `route` (see `commitExactAppend`). */
  points: AppendWaypointInput[];
  /** The exact legs between appended anchors, keyed as the route engine will look them up. */
  route: ExactTraceRoute;
  connector: ConnectorKind;
  gapMeters: number;
}

/**
 * Exact Trace: anchors appended as `manual` legs whose exact geometry is cached. Manual leg keys
 * depend only on the two endpoint coordinates, so they match once the anchors sit after the
 * existing waypoints. The connector leg (route end -> first anchor) is routed or straight, and
 * is computed by the route engine like any other leg; within `SNAP_GAP_METERS` there is none.
 */
export function planExactAppend(opts: {
  routeEnd: LngLat;
  trace: ExactTrace;
  reverse: boolean;
  sport: Sport;
  defaultMode: RoutingMode;
  connector: ConnectorChoice;
  createId?: () => string;
}): ExactAppendPlan {
  const make = opts.createId ?? (() => createId('wp'));
  const base = opts.reverse ? reverseExactTrace(opts.trace) : opts.trace;
  const first = base.anchors[0];
  const gapMeters = first ? connectorGapMeters(opts.routeEnd, first) : 0;

  if (gapMeters < SNAP_GAP_METERS) {
    const snapped = snapTraceStart(base, opts.routeEnd, gapMeters);
    const route = buildExactTraceRoute(snapped, { sport: opts.sport, createId: make });
    // waypoints[0] is the route's existing end: only what follows it is appended.
    return {
      points: route.waypoints.slice(1).map((w) => ({ lng: w.lng, lat: w.lat, mode: w.modeFromPrev })),
      route,
      connector: 'snapped',
      gapMeters,
    };
  }

  const route = buildExactTraceRoute(base, {
    sport: opts.sport,
    createId: make,
    firstMode: connectorMode(opts.connector, opts.defaultMode),
  });
  return {
    points: route.waypoints.map((w) => ({ lng: w.lng, lat: w.lat, mode: w.modeFromPrev })),
    route,
    connector: opts.connector === 'straight' ? 'straight' : 'routed',
    gapMeters,
  };
}

/**
 * Writes an Exact Trace append: the exact segments are cached FIRST (the shared cache never
 * overwrites an existing key, so a straight placeholder computed first would win), then all
 * anchors are appended as one undoable edit.
 */
export function commitExactAppend(
  actions: Pick<RoomActionsContextValue, 'cacheSegments' | 'appendWaypoints'>,
  plan: ExactAppendPlan,
  extraActiveKeys: string[] = []
): void {
  seedExactSegments(plan.route, actions, extraActiveKeys);
  actions.appendWaypoints(plan.points);
}
