import React, { useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Mountain, TrendingDown, TrendingUp } from 'lucide-react';
import type { DistanceUnit, ElevationSample, RouteSegment, Sport } from '../types/route';
import {
  buildElevationSamples,
  estimateMovingTimeSeconds,
  formatDistance,
  formatDuration,
  formatElevation,
} from '../lib/geo';
import { MAIN_ROUTE_COLOR } from '../sync/RoomContext';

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
  onHoverPoint: (sample: ElevationSample | null) => void;
}

export function ElevationDrawer({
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
      ascent += s.ascentMeters;
      descent += s.descentMeters;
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
    if (samples.length < 2) return null;
    const width = 720;
    const height = 64;
    const padTop = 8;
    const padBot = 4;

    let minEle = Infinity;
    let maxEle = -Infinity;
    let maxDist = samples[samples.length - 1].distanceMeters;

    const scan = (arr: ElevationSample[]) => {
      for (const s of arr) {
        if (s.elevationMeters < minEle) minEle = s.elevationMeters;
        if (s.elevationMeters > maxEle) maxEle = s.elevationMeters;
      }
      const lastDist = arr[arr.length - 1]?.distanceMeters ?? 0;
      if (lastDist > maxDist) maxDist = lastDist;
    };

    scan(samples);
    for (const c of comparisonSamples) scan(c.samples);

    const totalDist = Math.max(1, maxDist);
    const eleSpan = Math.max(12, maxEle - minEle);

    const mapPoints = (arr: ElevationSample[]) =>
      arr.map((s) => {
        const x = (s.distanceMeters / totalDist) * width;
        const y =
          padTop + (1 - (s.elevationMeters - minEle) / eleSpan) * (height - padTop - padBot);
        return { x, y, sample: s };
      });

    const points = mapPoints(samples);
    const linePath = points
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
      .join(' ');
    const lastX = points[points.length - 1]?.x ?? width;
    const areaPath = `${linePath} L ${lastX.toFixed(1)} ${height} L 0 ${height} Z`;

    const ghostPaths = comparisonSamples.map((c) => {
      const pts = mapPoints(c.samples);
      const path = pts
        .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
        .join(' ');
      return { id: c.id, color: c.color, path };
    });

    return { width, height, points, linePath, areaPath, ghostPaths, totalDist };
  }, [samples, comparisonSamples]);

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!svgData || !chartRef.current) return;
    const rect = chartRef.current.getBoundingClientRect();
    const relX = Math.max(0, Math.min(1, (e.clientX - rect.left - 14) / (rect.width - 28)));
    const targetDist = relX * svgData.totalDist;

    let best = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < samples.length; i++) {
      const diff = Math.abs(samples[i].distanceMeters - targetDist);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = i;
      }
    }
    setHoverIdx(best);
    onHoverPoint(samples[best]);
  };

  const handlePointerLeave = () => {
    setHoverIdx(null);
    onHoverPoint(null);
  };

  const hoveredPoint = hoverIdx !== null && svgData ? svgData.points[hoverIdx] : null;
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

          <div className="metric">
            <span className="metric-val">~{formatDuration(stats.estSec)}</span>
            <span className="metric-lbl">est</span>
          </div>

          <div className="metric hide-sm">
            <span className="metric-lbl">
              {waypointCount} {waypointCount === 1 ? 'point' : 'points'}
            </span>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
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
                {hoveredPoint && (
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

              {hoveredPoint && (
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
}
