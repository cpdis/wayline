import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { History, RotateCcw, X } from 'lucide-react';
import type * as maplibregl from 'maplibre-gl';
import type { RouteVersionInfo, RouteVersionResponse, RouteVersionSummary } from '../../shared/routeHistory';
import { snapshotTotals } from '../../shared/routeHistory';
import { formatDistance } from '../lib/geo';
import { initials } from '../lib/initials';
import { formatRelativeTime } from '../lib/relativeTime';
import { diffRoutes, type LngLat } from '../lib/routeDiff';
import {
  announceRestore,
  fetchRouteHistory,
  fetchRouteVersion,
  snapshotLines,
  type HistoryListResult,
} from '../lib/routeHistoryClient';
import {
  HISTORY_ADDED_COLOR,
  HISTORY_REMOVED_COLOR,
  HistoryPreviewLayer,
} from '../lib/historyPreviewLayer';
import type { DistanceUnit } from '../types/route';
import { useRoomActions } from '../sync/RoomContext';

interface HistoryPanelProps {
  roomId: string;
  unit: DistanceUnit;
  getMap: () => maplibregl.Map | null;
  /** The live Main route as map lines, and its routed length. */
  currentLines: LngLat[][];
  currentDistanceM: number;
  /** Editors on an unlocked route can restore; everyone else only looks. */
  canRestore: boolean;
  onClose: () => void;
  onNotify: (message: string) => void;
}

type ListState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; result: HistoryListResult };

function signedDistance(meters: number, unit: DistanceUnit): string {
  if (Math.abs(meters) < 5) return '';
  return `${meters > 0 ? '+' : '−'}${formatDistance(Math.abs(meters), unit)}`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** "+1.2 km · 3 moved · 2 added", or "Re-routed 87 legs, no points moved". */
export function describeSummary(s: RouteVersionSummary, unit: DistanceUnit): string {
  const parts: string[] = [];
  const delta = signedDistance(s.distanceDeltaM, unit);
  if (delta) parts.push(delta);
  const pointEdits = s.added + s.removed + s.moved;
  if (s.added) parts.push(`${s.added} added`);
  if (s.removed) parts.push(`${s.removed} removed`);
  if (s.moved) parts.push(`${s.moved} moved`);
  if (s.rerouted) {
    parts.push(
      pointEdits === 0 ? `Re-routed ${plural(s.rerouted, 'leg')}, no points moved` : `${s.rerouted} re-routed`
    );
  }
  if (s.prefsChanged) parts.push('Routing preferences changed');
  if (s.titleChanged) parts.push('Renamed');
  return parts.join(' · ') || 'No visible change';
}

function versionTitle(v: RouteVersionInfo): string {
  switch (v.kind) {
    case 'baseline':
      return 'Before the first recorded edit';
    case 'before-restore':
      return 'Before a restore';
    case 'restore':
      return v.restoredFrom ? `Restored an earlier version` : 'Restored a version';
    default:
      return v.authors.length > 0 ? v.authors.map((a) => a.name).join(', ') : 'Edited';
  }
}

function boundsOf(lines: LngLat[][]): [[number, number], [number, number]] | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const line of lines) {
    for (const [x, y] of line) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  return Number.isFinite(minX) ? [[minX, minY], [maxX, maxY]] : null;
}

export function HistoryPanel({
  roomId,
  unit,
  getMap,
  currentLines,
  currentDistanceM,
  canRestore,
  onClose,
  onNotify,
}: HistoryPanelProps) {
  const { restoreRouteVersion } = useRoomActions();
  const [list, setList] = useState<ListState>({ kind: 'loading' });
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [loaded, setLoaded] = useState<{
    id: number;
    found: RouteVersionResponse | null;
    error: string | null;
  } | null>(null);
  const [restoring, setRestoring] = useState(false);
  const layerRef = useRef<HistoryPreviewLayer | null>(null);

  const load = useCallback(
    (signal?: AbortSignal) => {
      fetchRouteHistory(roomId, signal)
        .then((result) => setList({ kind: 'ready', result }))
        .catch((err: unknown) => {
          if (signal?.aborted) return;
          setList({ kind: 'error', message: err instanceof Error ? err.message : 'Could not load the history.' });
        });
    },
    [roomId]
  );

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  // The preview layer lives exactly as long as the panel.
  useEffect(() => {
    const map = getMap();
    if (!map) return;
    const layer = new HistoryPreviewLayer(map);
    layerRef.current = layer;
    return () => {
      layer.destroy();
      layerRef.current = null;
    };
  }, [getMap]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    if (selectedId === null) return;
    const controller = new AbortController();
    fetchRouteVersion(roomId, selectedId, controller.signal)
      .then((found) => setLoaded({ id: selectedId, found, error: null }))
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const error = err instanceof Error ? err.message : 'Could not load that version.';
        setLoaded({ id: selectedId, found: null, error });
      });
    return () => controller.abort();
  }, [roomId, selectedId]);

  // Only what was loaded for the row that is selected now.
  const current = loaded && loaded.id === selectedId ? loaded : null;
  const selected = current?.found ?? null;
  const previewError = current?.error ?? null;

  const versionLines = useMemo(() => (selected ? snapshotLines(selected.snapshot) : []), [selected]);
  const diff = useMemo(
    () => (selected ? diffRoutes(currentLines, versionLines) : null),
    [selected, currentLines, versionLines]
  );
  const versionTotals = useMemo(() => (selected ? snapshotTotals(selected.snapshot) : null), [selected]);

  useEffect(() => {
    layerRef.current?.setData(
      selected && diff ? { version: versionLines, added: diff.added, removed: diff.removed } : null
    );
  }, [selected, diff, versionLines]);

  // Frame the changes (or the whole version when nothing differs) once per selected version.
  const framedRef = useRef<number | null>(null);
  useEffect(() => {
    if (!selected || !diff || framedRef.current === selected.version.id) return;
    framedRef.current = selected.version.id;
    const focus = diff.added.length + diff.removed.length > 0 ? [...diff.added, ...diff.removed] : versionLines;
    const bounds = boundsOf(focus);
    const map = getMap();
    if (bounds && map) map.fitBounds(bounds, { padding: 80, maxZoom: 16, duration: 450 });
  }, [selected, diff, versionLines, getMap]);

  const handleRestore = async () => {
    if (!selected || restoring) return;
    setRestoring(true);
    try {
      await announceRestore(roomId, selected.version.id);
      restoreRouteVersion(selected.snapshot);
      onNotify('Restored. The route before the restore is kept in History.');
      setSelectedId(null);
      setList({ kind: 'loading' });
      load();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not restore that version.');
    } finally {
      setRestoring(false);
    }
  };

  const versions = list.kind === 'ready' ? list.result.versions : [];

  return (
    <section className="loop-panel history-panel" role="dialog" aria-label="Route history" id="history-panel">
      <header className="loop-panel-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <History size={16} style={{ color: 'var(--accent)' }} />
          <h2>History</h2>
        </div>
        <button type="button" className="hud-btn icon-only" onClick={onClose} aria-label="Close history">
          <X size={16} />
        </button>
      </header>

      {selected && diff && versionTotals && (
        <div className="history-preview" data-testid="history-preview">
          <div className="history-preview-stats">
            <span>
              This version <strong className="mono">{formatDistance(versionTotals.distanceM, unit)}</strong>
            </span>
            <span>
              Now <strong className="mono">{formatDistance(currentDistanceM, unit)}</strong>
              {signedDistance(currentDistanceM - versionTotals.distanceM, unit) && (
                <span className="history-delta mono">
                  {' '}
                  ({signedDistance(currentDistanceM - versionTotals.distanceM, unit)})
                </span>
              )}
            </span>
          </div>
          <div className="history-legend">
            <span className="history-legend-item">
              <i style={{ background: HISTORY_ADDED_COLOR }} />
              Only in the current route · {formatDistance(diff.addedMeters, unit)}
            </span>
            <span className="history-legend-item">
              <i className="dashed" style={{ borderColor: HISTORY_REMOVED_COLOR }} />
              Only in this version · {formatDistance(diff.removedMeters, unit)}
            </span>
          </div>
          <div className="history-preview-actions">
            <button type="button" className="hud-btn" onClick={() => setSelectedId(null)}>
              Done
            </button>
            {canRestore && (
              <button
                type="button"
                id="history-restore-btn"
                className="hud-btn primary"
                disabled={restoring}
                onClick={() => void handleRestore()}
              >
                <RotateCcw size={14} />
                <span>{restoring ? 'Restoring…' : 'Restore this version'}</span>
              </button>
            )}
          </div>
        </div>
      )}
      {previewError && <div className="field-hint loop-error-text history-preview-error">{previewError}</div>}

      <div className="loop-panel-body history-list-body">
        {list.kind === 'loading' && <div className="field-hint">Loading history…</div>}
        {list.kind === 'error' && <div className="field-hint loop-error-text">{list.message}</div>}
        {list.kind === 'ready' && list.result.editing && (
          <div className="field-hint history-editing">Edits in progress are saved as a version after a 2-minute pause.</div>
        )}
        {list.kind === 'ready' && versions.length === 0 && (
          <div className="field-hint">
            No versions yet. From now on, each editing session on this route is kept here.
          </div>
        )}
        <ol className="history-list">
          {versions.map((v) => {
            const active = v.id === selectedId;
            return (
              <li key={v.id}>
                <button
                  type="button"
                  className={`history-row ${active ? 'active' : ''}`}
                  aria-pressed={active}
                  onClick={() => setSelectedId(active ? null : v.id)}
                >
                  <span className="history-avatars" aria-hidden="true">
                    {v.authors.length > 0 ? (
                      v.authors.slice(0, 3).map((a) => (
                        <span key={a.userId} className="history-avatar" style={{ background: a.color }}>
                          {initials(a.name)}
                        </span>
                      ))
                    ) : (
                      <span className="history-avatar neutral">
                        <History size={12} />
                      </span>
                    )}
                  </span>
                  <span className="history-row-text">
                    <span className="history-row-title">
                      <span className="history-row-name">{versionTitle(v)}</span>
                      <span className="history-row-time">{formatRelativeTime(new Date(v.createdAt).toISOString())}</span>
                    </span>
                    <span className="history-row-summary">
                      {v.kind === 'baseline'
                        ? `${formatDistance(v.summary.distanceM, unit)} · ${plural(v.summary.points, 'point')}`
                        : describeSummary(v.summary, unit)}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}
