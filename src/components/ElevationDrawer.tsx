import React, { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { TrimEnd } from '../lib/routeTrim';
import { pointVerb } from '../lib/pointer';
import { ChevronDown, ChevronUp, Clock, Mountain, Scissors, TrendingDown, TrendingUp } from 'lucide-react';
import type { DistanceUnit, RouteSegment, Sport } from '../types/route';
import {
  buildElevationSamples,
  estimateMovingTimeSeconds,
  formatDistance,
  formatDuration,
  formatElevation,
  haversineMeters,
  interpolatePointAtDistance,
  type ElevationSampleWithGap,
} from '../lib/geo';
import { MAIN_ROUTE_COLOR } from '../sync/RoomContext';
import { PaceCardLauncher } from './PaceCardLauncher';

export interface ComparisonVariantSeries {
  id: string;
  name: string;
  color: string;
  segments: RouteSegment[];
}

interface ElevationDrawerProps {
  segments: RouteSegment[];
  comparisonSeries?: ComparisonVariantSeries[];
  accentColor?: string;
  activeLabel?: string;
  waypointCount: number;
  sport: Sport;
  unit: DistanceUnit;
  onToggleUnit: () => void;
  expanded: boolean;
  onToggleExpanded: () => void;
  /** Imperative hover dot callback — updates MapOverlay directly without triggering parent React renders */
  onHoverPoint: (lngLat: [number, number] | null) => void;
  /**
   * Trim: keep the points from `fromId` to `toId` and drop the rest. Omitted where the route
   * can't be edited (view-only or locked), which hides the Trim button.
   */
  onKeepSection?: (from: TrimEnd, to: TrimEnd) => void;
  /** The active route's points, in order (for Trim). */
  trimPoints?: readonly TrimPoint[];
}

const NO_POINTS: readonly TrimPoint[] = [];

export interface TrimPoint {
  id: string;
  lng: number;
  lat: number;
}

/** "3.18 – 7.25 km" (one unit when both ends share it). */
function formatRange(fromM: number, toM: number, unit: DistanceUnit): string {
  const a = formatDistance(fromM, unit);
  const b = formatDistance(toM, unit);
  const ua = a.slice(a.lastIndexOf(' ') + 1);
  const ub = b.slice(b.lastIndexOf(' ') + 1);
  return ua === ub && a.includes(' ') ? `${a.slice(0, a.lastIndexOf(' '))} – ${b}` : `${a} – ${b}`;
}

/**
 * Where each point sits along the route: routed leg distances where a leg is known, a straight
 * line where it isn't yet (still routing, or a leg that was never cached).
 */
function pointStations(segments: RouteSegment[], points: readonly TrimPoint[]) {
  if (points.length < 2) return null;
  const legByEnds = new Map(segments.map((sg) => [`${sg.fromId}>${sg.toId}`, sg]));
  const first = points[0];
  if (!first) return null;
  const out: { id: string; dist: number }[] = [{ id: first.id, dist: 0 }];
  let cum = 0;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const cur = points[i];
    if (!prev || !cur) return null;
    const leg = legByEnds.get(`${prev.id}>${cur.id}`);
    cum += leg ? leg.distanceMeters : haversineMeters(prev.lng, prev.lat, cur.lng, cur.lat);
    out.push({ id: cur.id, dist: cum });
  }
  return out;
}

/** Trim handles move in steps of 0.1 km (0.1 mi in miles) and snap to a point this close to a step. */
const TRIM_SNAP_TO_POINT_M = 20;
function trimStepMeters(unit: DistanceUnit): number {
  return unit === 'mi' ? 160.9344 : 100;
}

/** "4.49 km" → large number, small unit. */
function StatValue({ text }: { text: string }) {
  // Only split off a trailing alphabetic unit ("km", "ft", "min"), never "1h 05m".
  const lastSpace = text.lastIndexOf(' ');
  const cut = lastSpace > 0 && /^[a-z]+$/i.test(text.slice(lastSpace + 1)) ? lastSpace : -1;
  const num = cut > 0 ? text.slice(0, cut) : text;
  const unitLabel = cut > 0 ? text.slice(cut + 1) : '';
  return (
    <dd className="drawer-stat-val">
      {num}
      {unitLabel && <span className="drawer-stat-unit">{unitLabel}</span>}
    </dd>
  );
}

export const ElevationDrawer = memo(function ElevationDrawer({
  segments,
  comparisonSeries = [],
  accentColor = MAIN_ROUTE_COLOR,
  activeLabel,
  waypointCount,
  sport,
  unit,
  onToggleUnit,
  expanded,
  onToggleExpanded,
  onHoverPoint,
  onKeepSection,
  trimPoints = NO_POINTS,
}: ElevationDrawerProps) {
  const chartRef = useRef<HTMLDivElement | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);

  // Publish how far the drawer's top edge sits above the bottom of its container, so the map
  // controls, the first-run hint and the legends can stack just above it at any width
  // (the drawer's height changes with width, expansion and wrapping).
  useLayoutEffect(() => {
    const el = sectionRef.current;
    if (!el) return;
    const root = document.documentElement;
    let last = -1;
    const publish = () => {
      const parent = el.offsetParent as HTMLElement | null;
      if (!parent) return;
      const clear = Math.max(0, Math.round(parent.clientHeight - el.offsetTop));
      if (clear === last) return;
      last = clear;
      root.style.setProperty('--drawer-clear', `${clear}px`);
    };
    publish();
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    if (el.offsetParent) ro.observe(el.offsetParent);
    window.addEventListener('resize', publish);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', publish);
      root.style.removeProperty('--drawer-clear');
    };
  }, []);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  // Trim mode: the start and end of the stretch to keep, in metres along the route.
  const [trim, setTrim] = useState<{ a: number; b: number } | null>(null);
  const dragHandleRef = useRef<'a' | 'b' | null>(null);
  const trimLayerRef = useRef<HTMLDivElement | null>(null);

  const stats = useMemo(() => {
    let dist = 0;
    let ascent = 0;
    let descent = 0;
    for (const s of segments) {
      dist += s.distanceMeters;
      // Skip legs whose fallback elevation is still loading (Phase 1c)
      if (!s.elevationPending) {
        ascent += s.ascentMeters;
        descent += s.descentMeters;
      }
    }
    const estSec = estimateMovingTimeSeconds(dist, ascent, sport);
    return { dist, ascent, descent, estSec };
  }, [segments, sport]);

  const samples = useMemo(() => buildElevationSamples(segments), [segments]);
  const stations = useMemo(() => pointStations(segments, trimPoints), [segments, trimPoints]);
  const canTrim = Boolean(onKeepSection && stations);
  // Leave trim mode if the route changes shape underneath it (a peer edit, or it was just kept).
  const stationsKey = stations?.map((st) => st.id).join(',') ?? '';
  const [trimKey, setTrimKey] = useState(stationsKey);
  if (trimKey !== stationsKey) {
    setTrimKey(stationsKey);
    if (trim) setTrim(null);
  }
  const trimActive = Boolean(trim && stations && expanded && canTrim);
  const trimTotal = stations?.[stations.length - 1]?.dist ?? 0;

  const comparisonSamples = useMemo(
    () =>
      comparisonSeries
        .map((c) => ({
          id: c.id,
          name: c.name,
          color: c.color,
          samples: buildElevationSamples(c.segments),
        }))
        .filter((c) => c.samples.length >= 2),
    [comparisonSeries]
  );

  const svgData = useMemo(() => {
    const resolvedActive = samples.filter((s) => !s.pending);
    if (resolvedActive.length < 2) return null;

    const width = 720;
    const height = 64;
    const padTop = 8;
    const padBot = 4;

    let minEle = Infinity;
    let maxEle = -Infinity;
    let maxDist = samples[samples.length - 1]?.distanceMeters ?? 0;

    const scan = (arr: ElevationSampleWithGap[]) => {
      for (const s of arr) {
        if (s.pending) continue;
        if (s.elevationMeters < minEle) minEle = s.elevationMeters;
        if (s.elevationMeters > maxEle) maxEle = s.elevationMeters;
      }
      const lastDist = arr[arr.length - 1]?.distanceMeters ?? 0;
      if (lastDist > maxDist) maxDist = lastDist;
    };

    scan(samples);
    for (const c of comparisonSamples) scan(c.samples);
    if (!Number.isFinite(minEle) || !Number.isFinite(maxEle)) return null;

    const totalDist = Math.max(1, maxDist);
    const eleSpan = Math.max(12, maxEle - minEle);

    const mapPoints = (arr: ElevationSampleWithGap[]) =>
      arr.map((s) => {
        const x = (s.distanceMeters / totalDist) * width;
        const y = s.pending
          ? height - padBot
          : padTop + (1 - (s.elevationMeters - minEle) / eleSpan) * (height - padTop - padBot);
        return { x, y, sample: s };
      });

    const points = mapPoints(samples);

    // Build contiguous line & area runs, leaving pending legs cleanly as gaps (Phase 1c)
    const lineChunks: string[] = [];
    const areaChunks: string[] = [];
    let run: typeof points = [];
    const flushRun = () => {
      const firstPt = run[0];
      const lastPt = run[run.length - 1];
      if (run.length >= 2 && firstPt && lastPt) {
        const lp = run
          .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
          .join(' ');
        lineChunks.push(lp);
        areaChunks.push(
          `${lp} L ${lastPt.x.toFixed(1)} ${height} L ${firstPt.x.toFixed(1)} ${height} Z`
        );
      }
      run = [];
    };
    for (const p of points) {
      if (p.sample.pending) {
        flushRun();
      } else {
        run.push(p);
      }
    }
    flushRun();

    const ghostPaths = comparisonSamples
      .map((c) => {
        const pts = mapPoints(c.samples);
        const chunks: string[] = [];
        let gRun: typeof pts = [];
        const flushG = () => {
          if (gRun.length >= 2) {
            chunks.push(
              gRun
                .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
                .join(' ')
            );
          }
          gRun = [];
        };
        for (const p of pts) {
          if (p.sample.pending) flushG();
          else gRun.push(p);
        }
        flushG();
        return { id: c.id, name: c.name, color: c.color, path: chunks.join(' ') };
      })
      .filter((g) => g.path.length > 0);

    return {
      width,
      height,
      points,
      linePath: lineChunks.join(' '),
      areaPath: areaChunks.join(' '),
      ghostPaths,
      totalDist,
      minEle,
      maxEle,
    };
  }, [samples, comparisonSamples]);

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!svgData || !chartRef.current) return;
    const rect = chartRef.current.getBoundingClientRect();
    const usableWidth = Math.max(1, rect.width - 28);
    const relX = Math.max(0, Math.min(1, (e.clientX - rect.left - 14) / usableWidth));
    const targetDist = relX * svgData.totalDist;

    let best = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i];
      if (!sample) continue;
      const diff = Math.abs(sample.distanceMeters - targetDist);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = i;
      }
    }
    setHoverIdx(best);

    // Trace the full-resolution route polyline smoothly instead of jumping between downsampled samples (Phase 2c)
    const exactPt = interpolatePointAtDistance(segments, targetDist);
    const bestSample = samples[best];
    if (exactPt) {
      onHoverPoint(exactPt);
    } else if (bestSample) {
      onHoverPoint([bestSample.lng, bestSample.lat]);
    }
  };

  const handlePointerLeave = () => {
    setHoverIdx(null);
    onHoverPoint(null);
  };

  const trimStep = trimStepMeters(unit);

  /** The 0.1 km step nearest the pointer, or a route point when one sits right there. */
  const distanceAtClientX = (clientX: number): number => {
    const layer = trimLayerRef.current;
    if (!layer || !stations) return 0;
    const rect = layer.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    let d = Math.round((frac * trimTotal) / trimStep) * trimStep;
    if (trimTotal - frac * trimTotal < trimStep / 2) d = trimTotal;
    d = Math.max(0, Math.min(trimTotal, d));
    for (const st of stations) if (Math.abs(st.dist - d) <= TRIM_SNAP_TO_POINT_M) return st.dist;
    return d;
  };

  const showDistanceOnMap = (d: number) => {
    const pt = interpolatePointAtDistance(segments, d);
    if (pt) onHoverPoint(pt);
  };

  const moveTrimHandle = (handle: 'a' | 'b', d: number) => {
    if (!trim) return;
    // Keep at least one step between the handles.
    const minGap = Math.min(trimStep, trimTotal);
    const next =
      handle === 'a'
        ? { a: Math.max(0, Math.min(d, trim.b - minGap)), b: trim.b }
        : { a: trim.a, b: Math.min(trimTotal, Math.max(d, trim.a + minGap)) };
    if (next.a !== trim.a || next.b !== trim.b) setTrim(next);
    showDistanceOnMap(handle === 'a' ? next.a : next.b);
  };

  const handleTrimPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!trim || !stations) return;
    const d = distanceAtClientX(e.clientX);
    const handle = Math.abs(d - trim.a) <= Math.abs(d - trim.b) ? 'a' : 'b';
    dragHandleRef.current = handle;
    e.currentTarget.setPointerCapture(e.pointerId);
    moveTrimHandle(handle, d);
  };

  const handleTrimPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const handle = dragHandleRef.current;
    if (!handle) return;
    moveTrimHandle(handle, distanceAtClientX(e.clientX));
  };

  const handleTrimPointerUp = () => {
    dragHandleRef.current = null;
    onHoverPoint(null);
  };

  /** A point id where `d` is a point, else a cut in the leg it falls in (a new point there). */
  const trimEndAt = (d: number): TrimEnd | null => {
    if (!stations) return null;
    for (const st of stations) if (Math.abs(st.dist - d) < 1) return st.id;
    const i = stations.findIndex((st) => st.dist > d);
    const into = stations[i];
    if (i <= 0 || !into) return null;
    const pt = interpolatePointAtDistance(segments, d);
    return pt ? { beforeId: into.id, lng: pt[0], lat: pt[1] } : null;
  };

  const keepTrimmed = () => {
    if (!trim || !onKeepSection) return;
    const from = trimEndAt(trim.a);
    const to = trimEndAt(trim.b);
    if (from && to) onKeepSection(from, to);
    setTrim(null);
    onHoverPoint(null);
  };


  const hoveredPoint =
    hoverIdx !== null && svgData && svgData.points[hoverIdx] ? svgData.points[hoverIdx] : null;
  const hoverPercent =
    hoveredPoint && svgData ? (hoveredPoint.x / svgData.width) * 100 : 0;

  // Distance ticks at a round step (1, 2, 5, 10… km or mi), skipping any that would collide
  // with the start and end labels.
  const ticks = (() => {
    if (!svgData || stats.dist <= 0) return [] as { frac: number; label: string }[];
    const per = unit === 'mi' ? 1609.344 : 1000;
    const total = stats.dist / per;
    const step = [0.5, 1, 2, 5, 10, 20, 50, 100].find((st) => total / st <= 6) ?? 200;
    const out: { frac: number; label: string }[] = [];
    for (let v = step; v < total; v += step) {
      const frac = v / total;
      if (frac < 0.08 || frac > 0.86) continue;
      out.push({ frac, label: `${Number.isInteger(v) ? v : v.toFixed(1)}` });
    }
    return out;
  })();

  return (
    <section
      ref={sectionRef}
      className={`elevation-drawer ${expanded ? 'expanded' : 'collapsed'}`}
      aria-label="Course stats and elevation profile"
    >
      <div className="elevation-header">
        {activeLabel && (
          <div className="drawer-variant-tag" title={activeLabel}>
            <span className="variant-dot" style={{ backgroundColor: accentColor }} />
            <span className="variant-drawer-name">{activeLabel}</span>
          </div>
        )}

        <dl className="drawer-stats">
          <div className="drawer-stat">
            <dt>Distance</dt>
            <StatValue text={formatDistance(stats.dist, unit)} />
          </div>
          <div className="drawer-stat">
            <dt>
              <TrendingUp size={11} style={{ color: accentColor }} />
              Gain
            </dt>
            <StatValue text={formatElevation(stats.ascent, unit)} />
          </div>
          <div className="drawer-stat drawer-stat-loss">
            <dt>
              <TrendingDown size={11} />
              Loss
            </dt>
            <StatValue text={formatElevation(stats.descent, unit)} />
          </div>
          <div className="drawer-stat drawer-stat-time" title={`Estimated moving time across ${waypointCount} ${waypointCount === 1 ? 'point' : 'points'}`}>
            <dt>
              <Clock size={11} />
              Time
            </dt>
            <StatValue text={`~${formatDuration(stats.estSec)}`} />
          </div>
        </dl>

        <div className="drawer-actions">
          <PaceCardLauncher segments={segments} sport={sport} unit={unit} />
          {canTrim && (
            <button
              id="trim-route-btn"
              type="button"
              className={`hud-btn drawer-trim-btn ${trimActive ? 'pressed' : ''}`}
              aria-pressed={trimActive}
              onClick={() => {
                if (trimActive) {
                  setTrim(null);
                  onHoverPoint(null);
                } else if (stations) {
                  setTrim({ a: 0, b: trimTotal });
                  if (!expanded) onToggleExpanded();
                }
              }}
              title="Trim: keep only part of this route"
            >
              <Scissors size={14} />
              <span className="hide-sm">Trim</span>
            </button>
          )}
          <div className="segmented drawer-unit-toggle" role="group" aria-label="Distance unit">
            {(['km', 'mi'] as const).map((u) => (
              <button
                key={u}
                id={u === unit ? 'unit-toggle-btn' : undefined}
                type="button"
                className={`seg-item mono ${unit === u ? 'active' : ''}`}
                aria-pressed={unit === u}
                onClick={() => {
                  if (unit !== u) onToggleUnit();
                }}
              >
                {u}
              </button>
            ))}
          </div>
          {/* Nothing to chart before the second point: the panel stays shut until then. */}
          {waypointCount >= 2 && (
            <button
              id="elevation-toggle-btn"
              type="button"
              className="hud-btn icon-only"
              style={{ height: 28, width: 28 }}
              onClick={onToggleExpanded}
              title={expanded ? 'Collapse elevation profile' : 'Expand elevation profile'}
              aria-expanded={expanded}
            >
              {expanded ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div
          ref={chartRef}
          className="elevation-chart-wrap"
          style={{ touchAction: 'none' }}
          onPointerMove={trimActive ? undefined : handlePointerMove}
          onPointerDown={trimActive ? undefined : handlePointerMove}
          onPointerLeave={trimActive ? undefined : handlePointerLeave}
        >
          {svgData ? (
            <>
              <svg
                viewBox={`0 0 ${svgData.width} ${svgData.height}`}
                preserveAspectRatio="none"
                style={{ width: '100%', height: '100%', display: 'block' }}
              >
                <defs>
                  <linearGradient id="eleFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={accentColor} stopOpacity="0.28" />
                    <stop offset="100%" stopColor={accentColor} stopOpacity="0.02" />
                  </linearGradient>
                </defs>

                {/* Faint distance gridlines under the profile */}
                {ticks.map((t) => (
                  <line
                    key={t.label}
                    x1={t.frac * svgData.width}
                    x2={t.frac * svgData.width}
                    y1={0}
                    y2={svgData.height}
                    stroke="var(--ink-200)"
                    strokeWidth="1"
                    vectorEffect="non-scaling-stroke"
                  />
                ))}

                {/* Ghost comparison curves for other route variants */}
                {svgData.ghostPaths.map((g) => (
                  <path
                    key={g.id}
                    d={g.path}
                    fill="none"
                    stroke={g.color}
                    strokeOpacity="0.45"
                    strokeWidth="1.6"
                    strokeDasharray="4 3"
                    vectorEffect="non-scaling-stroke"
                  />
                ))}

                <path d={svgData.areaPath} fill="url(#eleFill)" />
                <path
                  d={svgData.linePath}
                  fill="none"
                  stroke={accentColor}
                  strokeWidth="2.2"
                  vectorEffect="non-scaling-stroke"
                />
                {hoveredPoint && !hoveredPoint.sample.pending && (
                  <>
                    <line
                      x1={hoveredPoint.x}
                      y1={0}
                      x2={hoveredPoint.x}
                      y2={svgData.height}
                      stroke="var(--ink-950)"
                      strokeWidth="1.2"
                      strokeDasharray="3 3"
                      vectorEffect="non-scaling-stroke"
                    />
                    <circle
                      cx={hoveredPoint.x}
                      cy={hoveredPoint.y}
                      r="4"
                      fill={accentColor}
                      stroke="var(--surface-solid)"
                      strokeWidth="2"
                      vectorEffect="non-scaling-stroke"
                    />
                  </>
                )}
              </svg>

              <div className="elevation-axis mono" aria-hidden="true">
                <span className="axis-max">{formatElevation(svgData.maxEle, unit)}</span>
                <span className="axis-min">{formatElevation(svgData.minEle, unit)}</span>
                <span className="axis-end">{formatDistance(stats.dist, unit)}</span>
                {ticks.map((t) => (
                  <span key={t.label} className="axis-tick" style={{ left: `${t.frac * 100}%` }}>
                    {t.label}
                  </span>
                ))}
              </div>

              {svgData.ghostPaths.length > 0 && (
                <div className="elevation-legend" aria-label="Chart key">
                  <span>
                    <i className="legend-solid" style={{ background: accentColor }} />
                    {activeLabel ?? 'Main'}
                  </span>
                  {svgData.ghostPaths.slice(0, 3).map((g) => (
                    <span key={g.id}>
                      <i className="legend-dashed" style={{ color: g.color }} />
                      {g.name}
                    </span>
                  ))}
                </div>
              )}

              {hoveredPoint && !hoveredPoint.sample.pending && (
                <div
                  className="elevation-tooltip mono"
                  style={{
                    left: `${Math.max(12, Math.min(88, hoverPercent))}%`,
                  }}
                >
                  <span>
                    {formatDistance(
                      // Scaled so the readout agrees with the route distance in the stats row.
                      svgData.totalDist > 0
                        ? (hoveredPoint.sample.distanceMeters * stats.dist) / svgData.totalDist
                        : hoveredPoint.sample.distanceMeters,
                      unit
                    )}
                  </span>
                  <span>·</span>
                  <span>{formatElevation(hoveredPoint.sample.elevationMeters, unit)}</span>
                  <span>·</span>
                  <span>
                    {hoveredPoint.sample.gradePercent >= 0 ? '+' : ''}
                    {hoveredPoint.sample.gradePercent.toFixed(1)}%
                  </span>
                </div>
              )}
              {trimActive && trim && stations && trimTotal > 0 && (
                <div
                  ref={trimLayerRef}
                  className="trim-layer"
                  onPointerDown={handleTrimPointerDown}
                  onPointerMove={handleTrimPointerMove}
                  onPointerUp={handleTrimPointerUp}
                  onPointerCancel={handleTrimPointerUp}
                >
                  {(() => {
                    const aFrac = trim.a / trimTotal;
                    const bFrac = trim.b / trimTotal;
                    return (
                      <>
                        <div className="trim-shade" style={{ left: 0, width: `${aFrac * 100}%` }} />
                        <div className="trim-shade" style={{ left: `${bFrac * 100}%`, right: 0 }} />
                        <div className="trim-handle" style={{ left: `${aFrac * 100}%` }} aria-hidden="true" />
                        <div className="trim-handle" style={{ left: `${bFrac * 100}%` }} aria-hidden="true" />
                      </>
                    );
                  })()}
                </div>
              )}
            </>
          ) : (
            <div
              style={{
                height: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 7,
                fontSize: 12.5,
                color: 'var(--ink-500)',
              }}
            >
              <Mountain size={15} />
              <span>{pointVerb()} two points on the map to see the elevation profile</span>
            </div>
          )}
        </div>
      )}

      {trimActive && trim && stations && (
        <div className="trim-bar" role="group" aria-label="Trim route">
          <span className="trim-bar-range mono">
            Keep {formatRange(trim.a, trim.b, unit)}
          </span>
          <button
            type="button"
            className="hud-btn"
            onClick={() => {
              setTrim(null);
              onHoverPoint(null);
            }}
          >
            Cancel
          </button>
          <button
            id="trim-keep-btn"
            type="button"
            className="hud-btn primary"
            disabled={trim.a <= 0 && trim.b >= trimTotal}
            onClick={keepTrimmed}
          >
            Keep section
          </button>
        </div>
      )}
    </section>
  );
});
