/**
 * Glue between the active route's segments and the gradient line layer: flattens the route,
 * runs computeRouteGradient once per distinct geometry (memoised by segment keys) and yields the
 * single LineString + `line-gradient` expression MapLibre needs, or why it cannot be shown yet.
 */
import type { RouteSegment } from '../types/route';
import { flattenSegmentCoords } from './routeProfile';
import {
  buildLineGradientExpression,
  computeRouteGradient,
  summarizeGradientComposition,
  type GradientBandSummary,
  type LineGradientExpression,
} from './routeGradient';

export type RouteGradientView =
  | { status: 'none' }
  /** Some leg's elevation is still loading: draw the normal solid line meanwhile. */
  | { status: 'pending' }
  /** No usable elevation on this route (e.g. provider without heights). */
  | { status: 'no-elevation' }
  | {
      status: 'ready';
      coordinates: [number, number][];
      expression: LineGradientExpression;
      bands: GradientBandSummary[];
      totalMeters: number;
    };

/** Identity of the route geometry: changes only when a leg is re-routed or its elevation lands. */
export function routeGeometryKey(segments: readonly RouteSegment[]): string {
  return segments.map((s) => `${s.key}:${s.elevationPending ? 'p' : 'e'}:${s.coords.length}`).join('|');
}

export function buildRouteGradientView(segments: readonly RouteSegment[]): RouteGradientView {
  const usable = segments.filter((s) => s.coords.length >= 2);
  if (usable.length === 0) return { status: 'none' };
  if (usable.some((s) => s.elevationPending)) return { status: 'pending' };
  const coords = flattenSegmentCoords(usable);
  if (coords.length < 2) return { status: 'none' };
  const gradient = computeRouteGradient(coords);
  if (!gradient.hasElevation || !(gradient.totalMeters > 0)) return { status: 'no-elevation' };
  // Valhalla fills unknown heights with 0: a route that is all zeros has no real elevation.
  if (coords.every((c) => !Number.isFinite(c[2]) || c[2] === 0)) return { status: 'no-elevation' };
  return {
    status: 'ready',
    coordinates: coords.map(([lng, lat]) => [lng, lat]),
    expression: buildLineGradientExpression(gradient),
    bands: summarizeGradientComposition(gradient),
    totalMeters: gradient.totalMeters,
  };
}

let memo: { key: string; view: RouteGradientView } | null = null;

/** {@link buildRouteGradientView}, recomputed only when {@link routeGeometryKey} changes. */
export function getRouteGradientView(segments: readonly RouteSegment[]): RouteGradientView {
  const key = routeGeometryKey(segments);
  if (memo && memo.key === key) return memo.view;
  const view = buildRouteGradientView(segments);
  memo = { key, view };
  return view;
}
