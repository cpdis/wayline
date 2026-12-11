import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { pointVerb } from '../lib/pointer';
import type * as maplibregl from 'maplibre-gl';
import {
  AlertTriangle,
  Check,
  Crosshair,
  Loader2,
  Lock,
  MapPin,
  Orbit,
  Plus,
  X,
} from 'lucide-react';
import type { ApiKeysConfig, DistanceUnit } from '../types/route';
import { formatDistance, formatElevation } from '../lib/geo';
import { compassName } from '../lib/loopGenerator';
import {
  LOOP_DISTANCE_BOUNDS,
  LOOP_PREFERENCE_PLANS,
  LOOP_PREFERENCES,
  LoopPlanError,
  planLoops,
  type LoopFailure,
  type LoopPlanProgress,
  type LoopPlanResult,
  type LoopPreference,
  type PlannedLoop,
} from '../lib/loopPlanner';
import { LoopPreviewLayer } from '../lib/loopPreviewLayer';
import { routeLoopWaypoints } from '../lib/routing';
import { openUpgrade, useEntitlements } from '../lib/entitlements';
import { useRoomActions, useRoomDocument } from '../sync/RoomContext';

interface LoopGeneratorPanelProps {
  apiKeys: ApiKeysConfig;
  unit: DistanceUnit;
  getMap: () => maplibregl.Map | null;
  /** Segment keys the other variants are showing, so cache pruning keeps them. */
  getActiveSegmentKeys: () => string[];
  /** While true the map must not add waypoints on click (App switches it to Pan). */
  onPickingChange: (picking: boolean) => void;
  onClose: () => void;
  onNotify: (message: string) => void;
}

const PREVIEW_COLORS = ['#2563EB', '#16A34A', '#9333EA'];
const METERS_PER: Record<DistanceUnit, number> = { km: 1000, mi: 1609.344 };

/** At most this many generations a minute, so repeated taps stay well inside /api/route's 90/min. */
const MAX_RUNS_PER_MINUTE = 4;
const recentRuns: number[] = [];

function takeRunSlot(now: number): boolean {
  while (recentRuns.length > 0 && now - (recentRuns[0] as number) > 60_000) recentRuns.shift();
  if (recentRuns.length >= MAX_RUNS_PER_MINUTE) return false;
  recentRuns.push(now);
  return true;
}

type StartSource = 'route' | 'centre' | 'picked';

type RunState =
  | { kind: 'idle' }
  | { kind: 'running'; progress: LoopPlanProgress | null }
  | { kind: 'done'; result: LoopPlanResult }
  | { kind: 'error'; message: string; failures: LoopFailure[] };

function roundForInput(meters: number, unit: DistanceUnit): string {
  const v = meters / METERS_PER[unit];
  return String(Math.round(v * 10) / 10);
}

/** "+0.4 km vs 10 km": the actual difference, which reads better than a tolerance band. */
function distanceDelta(distance: number, target: number, unit: DistanceUnit): string {
  const diff = distance - target;
  const shown = Math.abs(diff) / METERS_PER[unit];
  if (shown < 0.05) return 'On target';
  return `${diff > 0 ? '+' : '−'}${shown.toFixed(1)} ${unit} vs ${roundForInput(target, unit)} ${unit}`;
}

export function LoopGeneratorPanel({
  apiKeys,
  unit,
  getMap,
  getActiveSegmentKeys,
  onPickingChange,
  onClose,
  onNotify,
}: LoopGeneratorPanelProps) {
  const { isPro } = useEntitlements();
  const { meta, waypoints } = useRoomDocument();
  const { cacheSegments, createVariant } = useRoomActions();
  const sport = meta.sport;
  const bounds = LOOP_DISTANCE_BOUNDS[sport];

  const [start, setStart] = useState<{ lng: number; lat: number; source: StartSource } | null>(() => {
    const first = waypoints[0];
    if (first) return { lng: first.lng, lat: first.lat, source: 'route' };
    const c = getMap()?.getCenter();
    return c ? { lng: c.lng, lat: c.lat, source: 'centre' } : null;
  });
  const [picking, setPicking] = useState(false);
  const [distanceText, setDistanceText] = useState(() => roundForInput(bounds.defaultMeters, unit));
  const [preference, setPreference] = useState<LoopPreference>('trails');
  const [run, setRun] = useState<RunState>({ kind: 'idle' });
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [added, setAdded] = useState<Set<string>>(() => new Set());
  const [upgradeAsked, setUpgradeAsked] = useState(false);
  /** With results on screen the form folds into one summary line, leaving room for the map. */
  const [editing, setEditing] = useState(true);

  const previewRef = useRef<LoopPreviewLayer | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const onPickingChangeRef = useRef(onPickingChange);
  useEffect(() => {
    onPickingChangeRef.current = onPickingChange;
  });

  // Distance defaults follow the sport and unit until the user types their own.
  const typedRef = useRef(false);
  useEffect(() => {
    if (!typedRef.current) setDistanceText(roundForInput(LOOP_DISTANCE_BOUNDS[sport].defaultMeters, unit));
  }, [sport, unit]);

  // Results are routed for one sport; switching sport would make them re-route on add, so drop them.
  const sportRef = useRef(sport);
  useEffect(() => {
    if (sportRef.current === sport) return;
    sportRef.current = sport;
    abortRef.current?.abort();
    abortRef.current = null;
    setRun({ kind: 'idle' });
    setEditing(true);
  }, [sport]);

  // Preview layer lives exactly as long as the panel.
  useEffect(() => {
    const map = getMap();
    if (!map) return;
    const layer = new LoopPreviewLayer(map);
    previewRef.current = layer;
    return () => {
      layer.destroy();
      previewRef.current = null;
    };
  }, [getMap]);

  useEffect(() => {
    previewRef.current?.setStart(start);
  }, [start]);

  // Abort any run and leave pick mode on close.
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      onPickingChangeRef.current(false);
    };
  }, []);

  // Tap-the-map pick mode.
  useEffect(() => {
    onPickingChangeRef.current(picking);
    if (!picking) return;
    const map = getMap();
    if (!map) return;
    const container = map.getContainer();
    container.classList.add('loop-picking');
    const onClick = (e: maplibregl.MapMouseEvent) => {
      setStart({ lng: e.lngLat.lng, lat: e.lngLat.lat, source: 'picked' });
      setPicking(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPicking(false);
    };
    map.on('click', onClick);
    window.addEventListener('keydown', onKey);
    return () => {
      container.classList.remove('loop-picking');
      map.off('click', onClick);
      window.removeEventListener('keydown', onKey);
    };
  }, [picking, getMap]);

  const result = run.kind === 'done' ? run.result : null;
  const loops = useMemo(() => result?.loops ?? [], [result]);
  const colorOf = useCallback((loop: PlannedLoop) => PREVIEW_COLORS[loops.indexOf(loop) % 3] as string, [loops]);

  // Preview lines: generated loops not yet added (added ones show as real variants).
  useEffect(() => {
    previewRef.current?.setLines(
      loops
        .filter((l) => !added.has(l.id))
        .map((l) => ({ id: l.id, color: colorOf(l), coords: l.coords }))
    );
  }, [loops, added, colorOf]);

  useEffect(() => {
    previewRef.current?.setHighlight(highlightId);
  }, [highlightId]);

  const distanceValue = Number.parseFloat(distanceText);
  const targetMeters = Number.isFinite(distanceValue) ? distanceValue * METERS_PER[unit] : NaN;
  const distanceError = !Number.isFinite(targetMeters)
    ? 'Enter a distance.'
    : targetMeters < bounds.min - 1 || targetMeters > bounds.max + 1
      ? `Between ${roundForInput(bounds.min, unit)} and ${roundForInput(bounds.max, unit)} ${unit} for ${sport === 'run' ? 'running' : 'cycling'}.`
      : null;

  const running = run.kind === 'running';
  const canGenerate = Boolean(start) && !distanceError && !running;

  const fitTo = (coords: [number, number][]) => {
    const map = getMap();
    const first = coords[0];
    if (!map || !first) return;
    let minX = first[0];
    let minY = first[1];
    let maxX = first[0];
    let maxY = first[1];
    for (const [x, y] of coords) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
    // Padding in map-container pixels: on phones the map bleeds past the viewport (Safari runway).
    const box = map.getContainer().getBoundingClientRect();
    const panel = document.getElementById('loop-generator-panel')?.getBoundingClientRect();
    const visibleTop = Math.max(0, -box.top);
    const visibleBottom = Math.max(0, box.bottom - window.innerHeight);
    const narrow = window.innerWidth <= 900;
    const padding = narrow
      ? {
          top: visibleTop + 110,
          bottom: Math.round(panel ? box.bottom - panel.top + 16 : visibleBottom + window.innerHeight * 0.45),
          left: 28,
          right: 28,
        }
      : {
          top: 130,
          bottom: 190,
          left: Math.round(panel ? panel.right - box.left + 30 : 420),
          right: 90,
        };
    map.fitBounds(
      [
        [minX, minY],
        [maxX, maxY],
      ],
      {
        padding,
        duration: 450,
        maxZoom: 15,
      }
    );
  };

  const handleGenerate = async () => {
    if (!canGenerate || !start) return;
    if (!isPro) {
      setUpgradeAsked(true);
      openUpgrade('loop-generator');
      return;
    }
    if (!takeRunSlot(Date.now())) {
      setRun({ kind: 'error', message: 'That was a lot of loops in a minute. Wait a moment, then try again.', failures: [] });
      return;
    }
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setPicking(false);
    setEditing(false);
    setAdded(new Set());
    setHighlightId(null);
    setRun({ kind: 'running', progress: null });
    try {
      const res = await planLoops({
        start: { lng: start.lng, lat: start.lat },
        targetDistanceMeters: targetMeters,
        preference,
        sport,
        unit,
        signal: ac.signal,
        router: async (wps, { prefs, signal }) =>
          (await routeLoopWaypoints(wps, sport, apiKeys, { signal, prefs })).segments,
        onProgress: (progress) => {
          if (!ac.signal.aborted) setRun({ kind: 'running', progress });
        },
      });
      if (ac.signal.aborted) return;
      setRun({ kind: 'done', result: res });
      // After the panel has folded its form, so the padding matches what covers the map.
      window.setTimeout(() => fitTo(res.loops.flatMap((l) => l.coords)), 60);
    } catch (err) {
      if (ac.signal.aborted) return;
      setRun({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Could not generate loops right now.',
        failures: err instanceof LoopPlanError ? err.failures : [],
      });
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
    }
  };

  const handleCancelRun = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setRun({ kind: 'idle' });
  };

  const allLoopKeys = useMemo(() => loops.flatMap((l) => l.segments.map((s) => s.key)), [loops]);

  /** Seeds the routed legs into the room cache first, so the new variant shows them without routing. */
  const addLoops = (toAdd: PlannedLoop[]) => {
    if (!result) return;
    const fresh = toAdd.filter((l) => !added.has(l.id));
    if (fresh.length === 0) return;
    const activeKeys = [...allLoopKeys, ...getActiveSegmentKeys()];
    for (const loop of fresh) {
      cacheSegments(loop.segments, activeKeys);
      createVariant(loop.waypoints, loop.name, { ...result.plan.prefs });
    }
    setAdded((prev) => {
      const next = new Set(prev);
      for (const l of fresh) next.add(l.id);
      return next;
    });
    onNotify(
      fresh.length === 1
        ? `Added "${fresh[0]!.name}" as a variant`
        : `Added ${fresh.length} loops as variants`
    );
  };

  const plan = LOOP_PREFERENCE_PLANS[preference];
  const startLabel = !start
    ? 'No start yet'
    : start.source === 'route'
      ? 'Route start'
      : start.source === 'centre'
        ? 'Map centre'
        : 'Picked on map';

  if (picking) {
    return (
      <div className="status-banner-wrap loop-pick-banner">
        <div className="status-banner" role="status">
          <Crosshair size={14} />
          <span>{pointVerb()} the map to set the loop start</span>
          <button type="button" id="loop-pick-cancel-btn" onClick={() => setPicking(false)}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  const remaining = loops.filter((l) => !added.has(l.id));

  return (
    <section className="loop-panel" role="dialog" aria-label="Loop generator" id="loop-generator-panel">
      <header className="loop-panel-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Orbit size={16} style={{ color: 'var(--accent)' }} />
          <h2>Loop generator</h2>
          {!isPro && <span className="pro-badge">Pro</span>}
        </div>
        <button type="button" className="hud-btn icon-only" onClick={onClose} aria-label="Close loop generator">
          <X size={16} />
        </button>
      </header>

      <div className="loop-panel-body">
        {(result || running) && !editing ? (
          <div className="loop-summary" data-testid="loop-summary">
            <span>
              {startLabel} · {distanceText} {unit} · {plan.label}
            </span>
            <button type="button" className="hud-btn" id="loop-edit-btn" onClick={() => setEditing(true)}>
              Edit
            </button>
          </div>
        ) : (
          <>
            <div className="loop-field">
              <div className="field-label">Start</div>
              <div className="segmented loop-start-seg" role="radiogroup" aria-label="Loop start">
                {waypoints[0] && (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={start?.source === 'route'}
                    className={`seg-item ${start?.source === 'route' ? 'active' : ''}`}
                    onClick={() => {
                      const first = waypoints[0];
                      if (first) setStart({ lng: first.lng, lat: first.lat, source: 'route' });
                    }}
                  >
                    <MapPin size={13} />
                    <span>Route start</span>
                  </button>
                )}
                <button
                  type="button"
                  role="radio"
                  aria-checked={start?.source === 'centre'}
                  className={`seg-item ${start?.source === 'centre' ? 'active' : ''}`}
                  onClick={() => {
                    const c = getMap()?.getCenter();
                    if (c) setStart({ lng: c.lng, lat: c.lat, source: 'centre' });
                  }}
                >
                  <span>Map centre</span>
                </button>
                <button
                  type="button"
                  id="loop-pick-start-btn"
                  role="radio"
                  aria-checked={start?.source === 'picked'}
                  className={`seg-item ${start?.source === 'picked' ? 'active' : ''}`}
                  onClick={() => setPicking(true)}
                >
                  <Crosshair size={13} />
                  <span>{start?.source === 'picked' ? 'Picked' : `${pointVerb()} map`}</span>
                </button>
              </div>
            </div>

            <label className="loop-field">
              <span className="field-label">
                Distance
                <span className="field-hint">
                  {roundForInput(bounds.min, unit)}–{roundForInput(bounds.max, unit)} {unit}
                </span>
              </span>
              <span className="loop-distance-row">
                <input
                  id="loop-distance-input"
                  className="text-input mono"
                  type="number"
                  inputMode="decimal"
                  min={roundForInput(bounds.min, unit)}
                  max={roundForInput(bounds.max, unit)}
                  step={0.5}
                  value={distanceText}
                  onChange={(e) => {
                    typedRef.current = true;
                    setDistanceText(e.target.value);
                  }}
                  aria-invalid={Boolean(distanceError)}
                />
                <span className="loop-unit">{unit}</span>
              </span>
              {distanceError && <span className="field-hint loop-error-text">{distanceError}</span>}
            </label>
            <div className="loop-presets" role="group" aria-label="Common distances">
              {(unit === 'mi' ? ['3', '5', '6.2', '10', '13.1'] : ['5', '10', '15', '21.1', '30']).map((v) => (
                <button
                  key={v}
                  type="button"
                  className={`loop-chip small ${distanceText === v ? 'selected' : ''}`}
                  onClick={() => {
                    typedRef.current = true;
                    setDistanceText(v);
                  }}
                >
                  {v}
                </button>
              ))}
            </div>

            <div className="loop-field">
              <div className="field-label">Prefer</div>
              <div className="loop-pref-groups" role="radiogroup" aria-label="Loop preference">
                {(
                  [
                    ['Surface', ['trails', 'roads', 'laneways']],
                    ['Terrain', ['hilly', 'flat']],
                  ] as const
                ).map(([label, prefs]) => (
                  <div key={label} className="loop-pref-group">
                    <span className="loop-pref-group-label">{label}</span>
                    <div className="loop-chips">
                      {prefs
                        .filter((p) => (LOOP_PREFERENCES as readonly string[]).includes(p))
                        .map((p) => (
                          <button
                            key={p}
                            type="button"
                            role="radio"
                            aria-checked={preference === p}
                            id={`loop-pref-${p}`}
                            className={`loop-chip ${preference === p ? 'selected' : ''}`}
                            onClick={() => setPreference(p)}
                          >
                            {LOOP_PREFERENCE_PLANS[p].label}
                          </button>
                        ))}
                    </div>
                  </div>
                ))}
              </div>
              <span className="field-hint">{plan.note}</span>
            </div>
          </>
        )}

        {!isPro && (
          <div className="info-box loop-upgrade-note" style={{ display: 'flex', gap: 8 }}>
            <Lock size={14} style={{ flexShrink: 0, marginTop: 2, color: 'var(--accent)' }} />
            <span>
              {upgradeAsked
                ? 'Generating loops is part of Wayline Pro. Upgrade, then generate again.'
                : 'Generating loops is part of Wayline Pro.'}
            </span>
          </div>
        )}

        {run.kind === 'running' && (
          <div className="loop-progress" role="status" data-testid="loop-progress">
            <Loader2 size={14} className="spin-icon" />
            <span>
              Routing loops
              {run.progress
                ? ` · ${run.progress.candidatesDone}/${run.progress.candidateCount} done`
                : '…'}
            </span>
            <button type="button" className="hud-btn" onClick={handleCancelRun}>
              Cancel
            </button>
          </div>
        )}

        {run.kind === 'error' && (
          <div className="info-box import-error" role="alert" data-testid="loop-error">
            <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{run.message}</span>
          </div>
        )}

        {result && (
          <div className="loop-results" data-testid="loop-results">
            {loops.map((loop) => {
              const isAdded = added.has(loop.id);
              return (
                <div
                  key={loop.id}
                  className={`loop-card ${highlightId === loop.id ? 'highlight' : ''} ${isAdded ? 'added' : ''}`}
                  data-testid="loop-card"
                  onMouseEnter={() => setHighlightId(loop.id)}
                  onMouseLeave={() => setHighlightId((h) => (h === loop.id ? null : h))}
                >
                  <button
                    type="button"
                    className="loop-card-main"
                    onClick={() => {
                      setHighlightId(loop.id);
                      fitTo(loop.coords);
                    }}
                    aria-label={`Preview ${loop.name}`}
                  >
                    <span className="loop-swatch" style={{ background: colorOf(loop) }} />
                    <span className="loop-card-text">
                      <strong className="loop-card-name" data-testid="loop-card-name">
                        {loop.name}
                      </strong>
                      <span className="loop-card-meta">
                        <span className="mono">{formatDistance(loop.distanceMeters, unit)}</span>
                        <span className="mono">↗ {formatElevation(loop.ascentMeters, unit)}</span>
                        <span
                          className={`status-pill ${loop.withinTolerance ? 'ok' : 'warn'}`}
                          data-testid="loop-tolerance"
                          title={`Target ${formatDistance(loop.targetDistanceMeters, unit)}`}
                        >
                          {distanceDelta(loop.distanceMeters, loop.targetDistanceMeters, unit)}
                        </span>
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="hud-btn loop-add-btn"
                    disabled={isAdded}
                    onClick={() => addLoops([loop])}
                    data-testid="loop-add-btn"
                  >
                    {isAdded ? <Check size={13.5} /> : <Plus size={13.5} />}
                    <span>
                      {isAdded ? (
                        'Added'
                      ) : (
                        <>
                          Add<span className="hide-narrow"> as alternative</span>
                        </>
                      )}
                    </span>
                  </button>
                </div>
              );
            })}
            {result.failures.length > 0 && (
              <div className="field-hint" data-testid="loop-failures">
                {result.failures.length === 1 ? 'One direction' : `${result.failures.length} directions`} could
                not be routed ({result.failures.map((f) => compassName(f.bearingDegrees)).join(', ')}).
              </div>
            )}
          </div>
        )}
      </div>

      <footer className="loop-panel-footer">
        {result && remaining.length > 1 && (
          <button type="button" id="loop-add-all-btn" className="hud-btn" onClick={() => addLoops(remaining)}>
            <Plus size={13.5} />
            <span>Add all as alternatives</span>
          </button>
        )}
        <button
          type="button"
          id="loop-generate-btn"
          className={`hud-btn ${result ? '' : 'primary'}`}
          disabled={!canGenerate}
          onClick={() => void handleGenerate()}
        >
          {!isPro && <Lock size={13.5} />}
          <span>
            {running ? 'Generating…' : !isPro ? 'Upgrade to generate' : result ? 'Generate again' : 'Generate loops'}
          </span>
        </button>
      </footer>
    </section>
  );
}
