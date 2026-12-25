import type { RouteSegment, RoutingMode, Sport, Waypoint } from '../types/route';
import type { AppendWaypointInput, RoomActionsContextValue } from '../sync/RoomContext';
import {
  connectorGapMeters,
  connectorMode,
  planExactAppend,
  planRemixAppend,
  SNAP_GAP_METERS,
  type ConnectorChoice,
  type LngLat,
} from './appendImport';
import { createId } from './config';
import { computeElevationGainLoss, haversineMeters } from './geo';
import { seedExactSegments } from './importToRoom';
import {
  buildExactTraceRoute,
  type ExactTrace,
  type ExactTraceLeg,
  type ExactTraceRoute,
  type TrackPoint,
} from './routeImport';

/**
 * Connecting an imported track to something else: a new start (an address or a map tap), or the
 * active route (after its end, before its start, or part-way along where the two come closest).
 *
 * The track is first cut to the way it will be run (`orientTrack`: direction, and for a loop the
 * point where it is joined), then planned as a list of waypoints. Everything here is pure; the
 * dialog commits a plan with one room action, so it is one undo step.
 */

/** A track whose ends are this close (and much closer than its length) is run as a loop. */
export const LOOP_CLOSE_METERS = 100;
/** Joining a leg this close to one of its points uses that point instead of adding another. */
const REUSE_POINT_METERS = 20;
/** Spots this much further than the closest one still count as closest; the earliest one wins. */
const NEAREST_TIE_METERS = 5;
/** Points of a loop compared with the route when looking for where they come closest. */
const MAX_TRACK_SAMPLES = 800;

export type JoinPlace = 'end' | 'closest' | 'start';
/** Where the file is entered: at its first point, or wherever it passes closest. */
export type FileEntry = 'nearest' | 'start';

export interface NearestOnLine extends LngLat {
  /** The spot lies between line[index] and line[index + 1], at fraction t. */
  index: number;
  t: number;
  distanceMeters: number;
  /** Distance along the line from its first point. */
  alongMeters: number;
}

const EARTH_RADIUS_M = 6371000;
const RAD = Math.PI / 180;

/** A line in local metres, so searching it is plain arithmetic. */
interface FlatLine {
  line: readonly LngLat[];
  x: Float64Array;
  y: Float64Array;
  cosLat: number;
}

function flatten(line: readonly LngLat[]): FlatLine {
  const cosLat = Math.cos((line[0]?.lat ?? 0) * RAD);
  const x = Float64Array.from(line, (p) => p.lng * RAD * EARTH_RADIUS_M * cosLat);
  const y = Float64Array.from(line, (p) => p.lat * RAD * EARTH_RADIUS_M);
  return { line, x, y, cosLat };
}

/** Closest spot on one hop of the line: its distance and how far along the hop it is. */
function hopDistance(f: FlatLine, i: number, px: number, py: number): { d: number; t: number } {
  const ax = f.x[i]!;
  const ay = f.y[i]!;
  const j = Math.min(i + 1, f.x.length - 1);
  const dx = f.x[j]! - ax;
  const dy = f.y[j]! - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  return { d: Math.hypot(ax + dx * t - px, ay + dy * t - py), t };
}

function nearestOnFlat(f: FlatLine, target: LngLat): NearestOnLine | null {
  const n = f.line.length;
  if (n === 0) return null;
  const px = target.lng * RAD * EARTH_RADIUS_M * f.cosLat;
  const py = target.lat * RAD * EARTH_RADIUS_M;
  const hops = Math.max(1, n - 1);
  let min = Infinity;
  for (let i = 0; i < hops; i++) min = Math.min(min, hopDistance(f, i, px, py).d);
  // Without the tie rule, a spot beside a stretch run twice would flip between passes on noise.
  let index = 0;
  while (hopDistance(f, index, px, py).d > min + NEAREST_TIE_METERS) index++;
  // Then on to the bottom of that first approach.
  let at = hopDistance(f, index, px, py);
  for (let i = index + 1; i < hops; i++) {
    const next = hopDistance(f, i, px, py);
    if (next.d >= at.d) break;
    at = next;
    index = i;
  }
  const a = f.line[index]!;
  const b = f.line[Math.min(index + 1, n - 1)]!;
  const lng = a.lng + (b.lng - a.lng) * at.t;
  const lat = a.lat + (b.lat - a.lat) * at.t;
  return {
    lng,
    lat,
    index,
    t: at.t,
    distanceMeters: haversineMeters(target.lng, target.lat, lng, lat),
    alongMeters: lineMeters([...f.line.slice(0, index + 1), { lng, lat }]),
  };
}

/** The spot on a line closest to `target`; of several about equally close, the earliest. */
export function nearestOnLine(line: readonly LngLat[], target: LngLat): NearestOnLine | null {
  return nearestOnFlat(flatten(line), target);
}

export function lineMeters(points: readonly LngLat[]): number {
  let sum = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    sum += haversineMeters(a.lng, a.lat, b.lng, b.lat);
  }
  return sum;
}

/** True when the track ends about where it starts, so it can be joined anywhere along it. */
export function isLoopTrack(points: readonly LngLat[]): boolean {
  const a = points[0];
  const b = points[points.length - 1];
  if (!a || !b || points.length < 4) return false;
  const gap = haversineMeters(a.lng, a.lat, b.lng, b.lat);
  return gap <= LOOP_CLOSE_METERS && gap * 10 < lineMeters(points);
}

export interface OrientedTrack {
  points: TrackPoint[];
  isLoop: boolean;
  /** Length of the file's own line left out because it was joined part-way (never for a loop). */
  skippedMeters: number;
}

/**
 * The track as it will be run: reversed if asked, and entered where it passes closest to `near`
 * if given. A loop is turned round to start and end there, so nothing is lost; a one-way track
 * loses the stretch before that spot.
 */
export function orientTrack(
  points: readonly TrackPoint[],
  opts: { reverse: boolean; near?: LngLat | null }
): OrientedTrack {
  const pts = opts.reverse ? [...points].reverse() : [...points];
  const isLoop = isLoopTrack(pts);
  const spot = opts.near ? nearestOnLine(pts, opts.near) : null;
  if (!spot) return { points: pts, isLoop, skippedMeters: 0 };
  const a = pts[spot.index]!;
  const b = pts[spot.index + 1];
  const join: TrackPoint = { lng: spot.lng, lat: spot.lat };
  if (a.ele !== undefined) join.ele = b?.ele !== undefined ? a.ele + (b.ele - a.ele) * spot.t : a.ele;
  const after = pts.slice(spot.index + 1);
  if (isLoop) {
    return { points: [join, ...after, ...pts.slice(0, spot.index + 1), { ...join }], isLoop, skippedMeters: 0 };
  }
  // Joined at the very end there would be nothing left to run.
  if (lineMeters([join, ...after]) < SNAP_GAP_METERS) return { points: pts, isLoop, skippedMeters: 0 };
  return { points: [join, ...after], isLoop, skippedMeters: spot.alongMeters };
}

/** The oriented track in the shape the chosen import mode needs. */
export type TrackBody =
  | { kind: 'remix'; keypoints: readonly LngLat[] }
  | { kind: 'exact'; trace: ExactTrace };

export interface ConnectOptions {
  body: TrackBody;
  sport: Sport;
  defaultMode: RoutingMode;
  /** Mode of the file's own legs when it is made editable. */
  remixMode: RoutingMode;
  connector: ConnectorChoice;
  createId?: () => string;
}

export interface ConnectPlan {
  points: AppendWaypointInput[];
  /** Exact geometry to seed before the points are written (see `seedExactSegments`). */
  exact: ExactTraceRoute[];
}

function bodyEnd(body: TrackBody): LngLat | undefined {
  return body.kind === 'exact' ? body.trace.anchors[body.trace.anchors.length - 1] : body.keypoints[body.keypoints.length - 1];
}

/** `from` -> the whole track. `from` itself is not in the returned points. */
function trackAfter(from: LngLat, o: ConnectOptions): ConnectPlan {
  if (o.body.kind === 'exact') {
    const plan = planExactAppend({
      routeEnd: from,
      trace: o.body.trace,
      reverse: false,
      sport: o.sport,
      defaultMode: o.defaultMode,
      connector: o.connector,
      createId: o.createId,
    });
    return { points: plan.points, exact: [plan.route] };
  }
  const plan = planRemixAppend({
    routeEnd: from,
    keypoints: o.body.keypoints,
    reverse: false,
    remixMode: o.remixMode,
    defaultMode: o.defaultMode,
    connector: o.connector,
  });
  return { points: plan.points, exact: [] };
}

/** Mode of a leg that joins two spots: a hop too short to route is drawn straight. */
function joinMode(from: LngLat, to: LngLat, o: ConnectOptions): RoutingMode {
  return connectorGapMeters(from, to) < SNAP_GAP_METERS ? 'manual' : connectorMode(o.connector, o.defaultMode);
}

/** New start -> track (-> back to the start). The first point is the start itself. */
export function planFromStart(start: LngLat, finishAtStart: boolean, o: ConnectOptions): ConnectPlan {
  const body = trackAfter(start, o);
  const points: AppendWaypointInput[] = [{ lng: start.lng, lat: start.lat, mode: o.remixMode }, ...body.points];
  const end = bodyEnd(o.body);
  if (finishAtStart && end && connectorGapMeters(end, start) >= 1) {
    points.push({ lng: start.lng, lat: start.lat, mode: joinMode(end, start, o) });
  }
  return { points, exact: body.exact };
}

/** Where a set of points goes in the active route, for the `insertWaypoints` action. */
export interface InsertPlan extends ConnectPlan {
  /** Insert before this point; null adds to the end. */
  beforeId: string | null;
  /** New mode for the leg into `beforeId`, when that leg is now a connector. */
  nextMode?: RoutingMode;
}

/** Route's last point -> track. */
export function planAfterRoute(routeEnd: LngLat, o: ConnectOptions): InsertPlan {
  return { ...trackAfter(routeEnd, o), beforeId: null };
}

/** Track -> the route's first point. */
export function planBeforeRoute(routeStart: Waypoint, o: ConnectOptions): InsertPlan {
  const end = bodyEnd(o.body);
  const nextMode = end ? joinMode(end, routeStart, o) : undefined;
  if (o.body.kind === 'exact') {
    const first = o.body.trace.anchors[0];
    if (!first) return { points: [], exact: [], beforeId: routeStart.id };
    // Planned from its own first point: that yields everything after it, with the exact legs.
    const rest = trackAfter(first, o);
    return {
      points: [{ lng: first.lng, lat: first.lat, mode: 'manual' }, ...rest.points],
      exact: rest.exact,
      beforeId: routeStart.id,
      nextMode,
    };
  }
  return {
    points: o.body.keypoints.map((p) => ({ lng: p.lng, lat: p.lat, mode: o.remixMode })),
    exact: [],
    beforeId: routeStart.id,
    nextMode,
  };
}

/** Where the active route is left to run the track. */
export interface RouteSpot extends LngLat {
  /** The spot is on the leg from waypoints[leg] to waypoints[leg + 1]. */
  leg: number;
  alongMeters: number;
  /** The spot in the leg's drawn line, for splitting an exact leg. */
  coordIndex: number;
}

type Coord = [number, number, number];

/** Each leg's drawn line; a leg that has not been routed yet falls back to a straight one. */
function legLines(waypoints: readonly Waypoint[], segments: readonly RouteSegment[]): LngLat[][] {
  return waypoints.slice(1).map((to, i) => {
    const seg = segments[i];
    if (seg && seg.coords.length >= 2) return seg.coords.map(([lng, lat]) => ({ lng, lat }));
    const from = waypoints[i]!;
    return [from, to].map((w) => ({ lng: w.lng, lat: w.lat }));
  });
}

/**
 * The spot on the active route closest to the track. A one-way track is compared by its first
 * point only (that is where it is entered); a loop by its whole line.
 */
export function closestRouteSpot(
  waypoints: readonly Waypoint[],
  segments: readonly RouteSegment[],
  track: readonly LngLat[]
): RouteSpot | null {
  if (waypoints.length < 2 || track.length === 0) return null;
  const legs = legLines(waypoints, segments);
  const line: LngLat[] = [];
  const legOf: { leg: number; coordIndex: number }[] = [];
  legs.forEach((leg, l) => leg.forEach((p, k) => {
    line.push(p);
    legOf.push({ leg: l, coordIndex: k });
  }));
  const flat = flatten(line);
  let found: NearestOnLine | null = null;
  if (!isLoopTrack(track)) {
    found = nearestOnFlat(flat, track[0]!);
  } else {
    const step = Math.max(1, Math.ceil(track.length / MAX_TRACK_SAMPLES));
    const spots = track
      .filter((_, i) => i % step === 0)
      .map((p) => nearestOnFlat(flat, p))
      .filter((s): s is NearestOnLine => s !== null);
    const min = Math.min(...spots.map((s) => s.distanceMeters));
    for (const s of spots) {
      if (s.distanceMeters <= min + NEAREST_TIE_METERS && (!found || s.alongMeters < found.alongMeters)) found = s;
    }
  }
  if (!found) return null;
  const at = legOf[found.index]!;
  const next = legOf[found.index + 1];
  // On the hop between two legs' lines: use the start of the later leg.
  const onHop = next !== undefined && next.leg !== at.leg;
  return {
    lng: found.lng,
    lat: found.lat,
    leg: onHop ? next.leg : at.leg,
    coordIndex: onHop ? 0 : at.coordIndex,
    alongMeters: found.alongMeters,
  };
}

/**
 * The two halves of a manual leg cut at a spot. Manual legs are cached by their endpoints alone,
 * so without this the halves of an exact leg would be redrawn as straight lines.
 */
function splitManualLeg(from: Waypoint, to: Waypoint, seg: RouteSegment, spot: RouteSpot, sport: Sport): ExactTraceRoute[] {
  const a = seg.coords[spot.coordIndex];
  const b = seg.coords[spot.coordIndex + 1] ?? a;
  if (!a || !b) return [];
  const hop = haversineMeters(a[0], a[1], b[0], b[1]);
  const t = hop > 0 ? Math.min(1, haversineMeters(a[0], a[1], spot.lng, spot.lat) / hop) : 0;
  const cut: Coord = [spot.lng, spot.lat, a[2] + (b[2] - a[2]) * t];
  const legs = [
    [...seg.coords.slice(0, spot.coordIndex + 1), cut],
    [cut, ...seg.coords.slice(spot.coordIndex + 1)],
  ].map((coords) => {
    const { ascent, descent } = computeElevationGainLoss(coords);
    return {
      coords,
      distanceMeters: lineMeters(coords.map(([lng, lat]) => ({ lng, lat }))),
      ascentMeters: ascent,
      descentMeters: descent,
    };
  });
  const sum = (pick: (leg: ExactTraceLeg) => number) => legs.reduce((acc, leg) => acc + pick(leg), 0);
  const trace: ExactTrace = {
    anchors: [from, spot, to].map(({ lng, lat }) => ({ lng, lat })),
    legs,
    hasElevation: true,
    totalDistanceMeters: sum((l) => l.distanceMeters),
    totalAscentMeters: sum((l) => l.ascentMeters),
    totalDescentMeters: sum((l) => l.descentMeters),
  };
  return [buildExactTraceRoute(trace, { sport, createId: () => createId('wp') })];
}

/**
 * Route as far as `spot` -> track -> back to `spot` -> the rest of the route. Nothing of the
 * existing route is dropped.
 */
export function planAtSpot(
  waypoints: readonly Waypoint[],
  segments: readonly RouteSegment[],
  spot: RouteSpot,
  o: ConnectOptions
): InsertPlan | null {
  const from = waypoints[spot.leg];
  const to = waypoints[spot.leg + 1];
  const end = bodyEnd(o.body);
  if (!from || !to || !end) return null;

  const near = (w: Waypoint) => connectorGapMeters(w, spot) < REUSE_POINT_METERS;
  const reuse = near(from) ? from : near(to) ? to : null;
  if (reuse === to && spot.leg + 2 >= waypoints.length) {
    // The closest spot is the route's end: there is nothing left to come back for.
    return { ...trackAfter(to, o), beforeId: null };
  }
  const at: LngLat = reuse ?? { lng: spot.lng, lat: spot.lat };
  const track = trackAfter(at, o);
  const back: AppendWaypointInput[] =
    connectorGapMeters(end, at) >= 1 ? [{ lng: at.lng, lat: at.lat, mode: joinMode(end, at, o) }] : [];
  if (reuse) {
    const after = reuse === from ? to : waypoints[spot.leg + 2]!;
    return { points: [...track.points, ...back], exact: track.exact, beforeId: after.id };
  }
  const seg = segments[spot.leg];
  return {
    points: [{ lng: at.lng, lat: at.lat, mode: to.modeFromPrev }, ...track.points, ...back],
    exact:
      to.modeFromPrev === 'manual' && seg && seg.mode === 'manual' && !seg.elevationPending
        ? [...track.exact, ...splitManualLeg(from, to, seg, spot, o.sport)]
        : track.exact,
    beforeId: to.id,
  };
}

/** Caches a plan's exact geometry. Run before its points are written (see `seedExactSegments`). */
export function seedConnectPlan(
  plan: ConnectPlan,
  actions: Pick<RoomActionsContextValue, 'cacheSegments'>,
  activeKeys: string[]
): void {
  const keep = [...activeKeys, ...plan.exact.flatMap((e) => e.contextKeys)];
  for (const exact of plan.exact) seedExactSegments(exact, actions, keep);
}

/** Waypoints for a new route (a variant or an empty room's main route). */
export function toWaypoints(points: readonly AppendWaypointInput[]): Waypoint[] {
  return points.map((p) => ({ id: createId('wp'), lng: p.lng, lat: p.lat, modeFromPrev: p.mode }));
}
