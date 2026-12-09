import React, { memo, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Clock, Mountain, TrendingDown, TrendingUp } from 'lucide-react';
import type { DistanceUnit, RouteSegment, Sport } from '../types/route';
import {
  buildElevationSamples,
  estimateMovingTimeSeconds,
  formatDistance,
  formatDuration,
  formatElevation,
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
}: ElevationDrawerProps) {
  const chartRef = useRef<HTMLDivElement | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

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
        return { id: c.id, color: c.color, path: chunks.join(' ') };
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

  const hoveredPoint =
    hoverIdx !== null && svgData && svgData.points[hoverIdx] ? svgData.points[hoverIdx] : null;
  const hoverPercent =
    hoveredPoint && svgData ? (hoveredPoint.x / svgData.width) * 100 : 0;

  return (
    <section className="elevation-drawer" aria-label="Course stats and elevation profile">
      <div className="elevation-header">
        <div className="metrics-row">
          {activeLabel && (
            <div className="metric variant-drawer-tag">
              <span className="variant-dot" style={{ backgroundColor: accentColor }} />
              <span className="variant-drawer-name">{activeLabel}</span>
            </div>
          )}

          <div className="metric">
            <span className="metric-val">{formatDistance(stats.dist, unit)}</span>
            <span className="metric-lbl">dist</span>
          </div>

          <div className="metric">
            <TrendingUp size={13.5} style={{ color: accentColor }} />
            <span className="metric-val">{formatElevation(stats.ascent, unit)}</span>
            <span className="metric-lbl">gain</span>
          </div>

          <div className="metric hide-sm">
            <TrendingDown size={13.5} style={{ color: 'var(--ink-500)' }} />
            <span className="metric-val">{formatElevation(stats.descent, unit)}</span>
            <span className="metric-lbl">loss</span>
          </div>

          <div className="metric" title="Estimated moving time">
            <Clock size={12.5} style={{ color: 'var(--ink-500)', flexShrink: 0 }} />
            <span className="metric-val">~{formatDuration(stats.estSec)}</span>
            <span className="metric-lbl">est</span>
          </div>

          <div className="metric hide-sm">
            <span className="metric-val">{waypointCount}</span>
            <span className="metric-lbl">{waypointCount === 1 ? 'point' : 'points'}</span>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <PaceCardLauncher segments={segments} sport={sport} unit={unit} />
          <button
            id="unit-toggle-btn"
            type="button"
            className="hud-btn mono"
            style={{ fontSize: 12, padding: '0 8px', height: 28 }}
            onClick={onToggleUnit}
            title="Switch kilometers / miles"
          >
            {unit}
          </button>

          <button
            id="elevation-toggle-btn"
            type="button"
            className="hud-btn icon-only"
            style={{ height: 28, width: 28 }}
            onClick={onToggleExpanded}
            title={expanded ? 'Collapse elevation profile' : 'Expand elevation profile'}
          >
            {expanded ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
          </button>
        </div>
      </div>

      {expanded && (
        <div
          ref={chartRef}
          className="elevation-chart-wrap"
          style={{ touchAction: 'none' }}
          onPointerMove={handlePointerMove}
          onPointerDown={handlePointerMove}
          onPointerLeave={handlePointerLeave}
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

              {hoveredPoint && !hoveredPoint.sample.pending && (
                <div
                  className="elevation-tooltip mono"
                  style={{
                    left: `${Math.max(12, Math.min(88, hoverPercent))}%`,
                  }}
                >
                  <span>{formatDistance(hoveredPoint.sample.distanceMeters, unit)}</span>
                  <span>·</span>
                  <span>{formatElevation(hoveredPoint.sample.elevationMeters, unit)}</span>
                  <span>·</span>
                  <span>
                    {hoveredPoint.sample.gradePercent >= 0 ? '+' : ''}
                    {hoveredPoint.sample.gradePercent.toFixed(1)}%
                  </span>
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
              <span>Tap two points on the map to generate a live elevation profile</span>
            </div>
          )}
        </div>
      )}
    </section>
  );
});
