import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, Download, X } from 'lucide-react';
import type { DistanceUnit, RouteSegment, Sport } from '../types/route';
import { useRoomDocument } from '../sync/RoomContext';
import { formatDistance } from '../lib/geo';
import { flattenSegmentCoords } from '../lib/routeProfile';
import { formatClockDuration, formatPace, formatPaceSummary } from '../lib/paceCalculator';
import {
  computePaceCard,
  formatDurationInput,
  layoutPaceCard,
  loadPaceInputs,
  paceModelLabel,
  savePaceInputs,
  type PaceCardInputs,
  type PaceCardLayout,
} from '../lib/paceCard';
import './proTools.css';

interface PaceCardModalProps {
  segments: RouteSegment[];
  sport: Sport;
  unit: DistanceUnit;
  title: string;
  onClose: () => void;
}

const CLOCK_LOCALE = 'en-GB';

function fontFor(size: number, weight: number, mono?: boolean): string {
  const family = mono
    ? "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace"
    : "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
  return `${weight} ${size}px ${family}`;
}

/** Replays a {@link PaceCardLayout} on a canvas (the layout itself is unit-tested). */
export function drawPaceCard(canvas: HTMLCanvasElement, layout: PaceCardLayout): void {
  canvas.width = layout.width;
  canvas.height = layout.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.fillStyle = layout.background;
  ctx.fillRect(0, 0, layout.width, layout.height);
  for (const it of layout.items) {
    if (it.kind === 'rect') {
      ctx.fillStyle = it.color;
      ctx.beginPath();
      ctx.roundRect(it.x, it.y, it.w, it.h, it.radius);
      ctx.fill();
    } else if (it.kind === 'line') {
      ctx.strokeStyle = it.color;
      ctx.lineWidth = it.width;
      ctx.beginPath();
      ctx.moveTo(it.x1, it.y1);
      ctx.lineTo(it.x2, it.y2);
      ctx.stroke();
    } else if (it.kind === 'area') {
      const first = it.points[0];
      const last = it.points[it.points.length - 1];
      if (!first || !last) continue;
      ctx.beginPath();
      ctx.moveTo(first[0], it.baseline);
      for (const [x, y] of it.points) ctx.lineTo(x, y);
      ctx.lineTo(last[0], it.baseline);
      ctx.closePath();
      ctx.fillStyle = it.fill;
      ctx.fill();
      ctx.beginPath();
      it.points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      ctx.strokeStyle = it.stroke;
      ctx.lineWidth = 3;
      ctx.lineJoin = 'round';
      ctx.stroke();
    } else {
      ctx.font = fontFor(it.size, it.weight, it.mono);
      ctx.fillStyle = it.color;
      ctx.textAlign = it.align ?? 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(it.text, it.x, it.y, it.maxWidth);
    }
  }
}

function signedGrade(v: number): string {
  if (Math.abs(v) < 0.05) return '0.0%';
  return `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}%`;
}

function safeFileName(title: string): string {
  const base = title.trim().replace(/[^\w\- ]+/g, '').replace(/\s+/g, '-').slice(0, 60);
  return `${base || 'wayline-route'}-pace-card.png`;
}

export function PaceCardModal({ segments, sport, unit, title, onClose }: PaceCardModalProps) {
  const { roomId, comments } = useRoomDocument();
  const [inputs, setInputs] = useState<PaceCardInputs>(() => loadPaceInputs(roomId));
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    savePaceInputs(roomId, inputs);
  }, [roomId, inputs]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 2400);
    return () => window.clearTimeout(t);
  }, [notice]);

  const coords = useMemo(() => flattenSegmentCoords(segments), [segments]);
  const elevationPending = segments.some((s) => s.elevationPending);
  const routeMeters = useMemo(() => segments.reduce((acc, s) => acc + s.distanceMeters, 0), [segments]);
  const result = useMemo(
    () => computePaceCard({ coords, sport, unit, inputs, comments, totalMeters: routeMeters }),
    [coords, sport, unit, inputs, comments, routeMeters]
  );

  const set = (patch: Partial<PaceCardInputs>) => setInputs((prev) => ({ ...prev, ...patch }));
  const invalid = !result.ok ? result.field : null;
  const isBike = sport === 'bike';
  const speedUnit = unit === 'mi' ? 'mph' : 'km/h';

  const summaryText = result.ok
    ? formatPaceSummary(result.plan, {
        title,
        stops: result.stops,
        locale: CLOCK_LOCALE,
      })
    : '';

  const handleCopy = async () => {
    if (!result.ok) return;
    try {
      await navigator.clipboard.writeText(summaryText);
      setNotice('Pace summary copied');
    } catch {
      setNotice('Your browser blocked clipboard access');
    }
  };

  const handleSavePng = () => {
    if (!result.ok) return;
    const layout = layoutPaceCard({ title, plan: result.plan, stops: result.stops, locale: CLOCK_LOCALE });
    const canvas = document.createElement('canvas');
    drawPaceCard(canvas, layout);
    canvas.toBlob((blob) => {
      if (!blob) {
        setNotice('Could not render the PNG');
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = safeFileName(title);
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      setNotice('Pace card saved');
    }, 'image/png');
  };

  const clock = (ms: number | null) =>
    ms === null ? '' : new Intl.DateTimeFormat(CLOCK_LOCALE, { hour: '2-digit', minute: '2-digit' }).format(ms);
  const hasClock = result.ok && result.plan.startTimeMs !== null;

  return createPortal(
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card pace-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Race-day pace card"
        id="pace-card-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2>Race-day pace card</h2>
          <button type="button" className="hud-btn icon-only" onClick={onClose} aria-label="Close pace card">
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <div className="field-group">
            <div className="field-label">Target</div>
            <div className="segmented" style={{ alignSelf: 'flex-start' }}>
              <button
                type="button"
                id="pace-mode-pace"
                className={`seg-item ${inputs.mode === 'pace' ? 'active' : ''}`}
                onClick={() => set({ mode: 'pace' })}
              >
                {isBike ? 'Flat speed' : 'Flat pace'}
              </button>
              <button
                type="button"
                id="pace-mode-finish"
                className={`seg-item ${inputs.mode === 'finish' ? 'active' : ''}`}
                onClick={() => set({ mode: 'finish' })}
              >
                Finish time
              </button>
            </div>
          </div>

          <div className="pace-inputs">
            {inputs.mode === 'pace' ? (
              isBike ? (
                <label className="field-group">
                  <span className="field-label">Speed on the flat</span>
                  <span className="pace-input-row">
                    <input
                      id="pace-speed-input"
                      className="text-input mono"
                      inputMode="decimal"
                      value={inputs.speedText}
                      aria-invalid={invalid === 'speed'}
                      onChange={(e) => set({ speedText: e.target.value })}
                    />
                    <span className="pace-unit-suffix">{speedUnit}</span>
                  </span>
                </label>
              ) : (
                <label className="field-group">
                  <span className="field-label">Pace on the flat</span>
                  <span className="pace-input-row">
                    <input
                      id="pace-pace-input"
                      className="text-input mono"
                      inputMode="numeric"
                      placeholder="5:30"
                      value={inputs.paceText}
                      aria-invalid={invalid === 'pace'}
                      onChange={(e) => set({ paceText: formatDurationInput(e.target.value) })}
                    />
                    <span className="pace-unit-suffix">/{unit}</span>
                  </span>
                </label>
              )
            ) : (
              <label className="field-group">
                <span className="field-label">Finish time</span>
                <span className="pace-input-row">
                  <input
                    id="pace-finish-input"
                    className="text-input mono"
                    inputMode="numeric"
                    placeholder="1:45:00"
                    value={inputs.finishText}
                    aria-invalid={invalid === 'finish'}
                    onChange={(e) => set({ finishText: formatDurationInput(e.target.value) })}
                  />
                </span>
              </label>
            )}
            <label className="field-group">
              <span className="field-label">Start time</span>
              <span className="pace-input-row">
                <input
                  id="pace-start-input"
                  className="text-input mono"
                  type="time"
                  value={inputs.startText}
                  onChange={(e) => set({ startText: e.target.value })}
                />
              </span>
              <span className="field-hint">Optional, adds clock times</span>
            </label>
          </div>

          {!result.ok ? (
            <div className="field-hint" style={{ color: result.field === 'route' ? undefined : 'var(--danger)' }}>
              {result.message}
            </div>
          ) : (
            <>
              <div className="pace-summary" id="pace-summary">
                <div className="pace-stat">
                  <span className="pace-stat-val" id="pace-total-time">{formatClockDuration(result.plan.totalSeconds)}</span>
                  <span className="pace-stat-lbl">finish time</span>
                </div>
                <div className="pace-stat">
                  <span className="pace-stat-val">{formatPace(result.plan.averagePaceSecondsPerKm, unit)}</span>
                  <span className="pace-stat-lbl">average pace</span>
                </div>
                <div className="pace-stat">
                  <span className="pace-stat-val">{formatDistance(result.plan.totalDistanceMeters, unit)}</span>
                  <span className="pace-stat-lbl">distance</span>
                </div>
                {hasClock && (
                  <div className="pace-stat">
                    <span className="pace-stat-val">{clock(result.plan.finishTimeMs)}</span>
                    <span className="pace-stat-lbl">finish clock</span>
                  </div>
                )}
              </div>
              <details className="pace-model-note">
                <summary>
                  {elevationPending ? 'Elevation still loading: climbs not counted yet' : 'Adjusted for hills'}
                  {inputs.mode === 'finish' &&
                    ` · flat-equivalent pace ${formatPace(result.plan.flatPaceSecondsPerKm, unit)}`}
                </summary>
                <div>{paceModelLabel(result.plan)}</div>
              </details>

              <div className="field-group">
                <div className="pace-section-title">
                  <span>Splits</span>
                  <span className="field-hint">per {unit}</span>
                </div>
                <div className="pace-table-wrap">
                  <table className="pace-table" id="pace-splits">
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>Split</th>
                        <th>Total</th>
                        <th>Grade</th>
                        {hasClock && <th>Clock</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {result.plan.splits.map((s) => (
                        <tr key={s.index}>
                          <td>{s.distanceMeters < (unit === 'mi' ? 1609 : 999) ? formatDistance(s.endMeters, unit) : s.index}</td>
                          <td>{formatClockDuration(s.splitSeconds)}</td>
                          <td>{formatClockDuration(s.cumulativeSeconds)}</td>
                          <td>{signedGrade(s.averageGradePercent)}</td>
                          {hasClock && <td>{clock(s.clockTimeMs)}</td>}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="field-group">
                <div className="pace-section-title">
                  <span>Stops</span>
                  <span className="field-hint">unresolved comment pins on the route</span>
                </div>
                {result.stops.length === 0 ? (
                  <div className="field-hint">
                    Drop comment pins on the route (water, regroup, coffee finish) to see arrival times here.
                  </div>
                ) : (
                  <div className="pace-table-wrap">
                    <table className="pace-table" id="pace-stops">
                      <tbody>
                        {result.stops.map((s) => (
                          <tr key={s.id}>
                            <td className="pace-stop-name" title={s.label}>{s.label}</td>
                            <td>{formatDistance(s.alongMeters, unit)}</td>
                            <td>{formatClockDuration(s.elapsedSeconds)}</td>
                            {hasClock && <td>{clock(s.clockTimeMs)}</td>}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        <div className="modal-footer">
          {notice && (
            <span className="field-hint" role="status" style={{ marginRight: 'auto' }}>
              {notice}
            </span>
          )}
          <button type="button" id="pace-copy-btn" className="hud-btn" disabled={!result.ok} onClick={handleCopy}>
            <Copy size={14} />
            <span>Copy pace summary</span>
          </button>
          <button
            type="button"
            id="pace-png-btn"
            className="hud-btn primary"
            disabled={!result.ok}
            onClick={handleSavePng}
          >
            <Download size={14} />
            <span>Save PNG pace card</span>
          </button>
        </div>
      </div>
    </div>,
    // Mount inside .app-shell like the other modals: on phones .modal-backdrop is
    // positioned against the shell to cover the Safari bleed areas.
    document.querySelector('.app-shell') ?? document.body
  );
}
