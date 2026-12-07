import { memo, useEffect, useRef, useState } from 'react';
import {
  Check,
  Compass,
  GitBranch,
  Loader2,
  Mountain,
  Plus,
  Trash2,
  Trees,
  Wand2,
  Zap,
} from 'lucide-react';
import type { ApiKeysConfig, DistanceUnit, RouteSegment } from '../types/route';
import { formatDistance, formatElevation } from '../lib/geo';
import { enhanceRouteWaypoints, type SpiceMode } from '../lib/routeEnhancer';
import {
  MAIN_ROUTE_COLOR,
  MAIN_VARIANT_ID,
  selectSlowOthers,
  slowPeersEqual,
  usePresence,
  useRoomActions,
  useRoomDocument,
} from '../sync/RoomContext';

interface VariantBarProps {
  segmentsByVariantId: Record<string, RouteSegment[]>;
  unit: DistanceUnit;
  apiKeys: ApiKeysConfig;
  onNotify: (message: string) => void;
}

function summarizeSegments(segments: RouteSegment[] | undefined): {
  dist: number;
  ascent: number;
} {
  if (!segments || segments.length === 0) return { dist: 0, ascent: 0 };
  let dist = 0;
  let ascent = 0;
  for (const s of segments) {
    dist += s.distanceMeters;
    if (!s.elevationPending) {
      ascent += s.ascentMeters;
    }
  }
  return { dist, ascent };
}

function formatDeltaDistance(deltaMeters: number, unit: DistanceUnit): string {
  const sign = deltaMeters >= 0 ? '+' : '−';
  return `${sign}${formatDistance(Math.abs(deltaMeters), unit)}`;
}

export const VariantBar = memo(function VariantBar({
  segmentsByVariantId,
  unit,
  apiKeys,
  onNotify,
}: VariantBarProps) {
  const { meta, waypoints, mainWaypoints, variants, activeVariantId, activeVariant } =
    useRoomDocument();
  const {
    setActiveVariantId,
    createVariant,
    renameVariant,
    deleteVariant,
    adoptVariantAsMain,
    setChaosMode,
    setPreferLaneways,
  } = useRoomActions();
  const others = usePresence(selectSlowOthers, slowPeersEqual);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const [spiceOpen, setSpiceOpen] = useState(false);
  const [spicingMode, setSpicingMode] = useState<SpiceMode | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const spiceAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (editingId && editingId !== activeVariantId) {
      setEditingId(null);
    }
  }, [activeVariantId, editingId]);

  useEffect(() => {
    if (!spiceOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setSpiceOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSpiceOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [spiceOpen]);

  useEffect(() => {
    if (spiceAbortRef.current) {
      spiceAbortRef.current.abort();
      spiceAbortRef.current = null;
      setSpicingMode(null);
    }
  }, [activeVariantId]);

  useEffect(() => {
    return () => {
      spiceAbortRef.current?.abort();
    };
  }, []);

  const mainStats = summarizeSegments(segmentsByVariantId[MAIN_VARIANT_ID]);
  const activeSegments = segmentsByVariantId[activeVariantId] ?? [];
  const canSpiceRoute = waypoints.length >= 2;

  const startRename = (id: string, currentName: string) => {
    setEditingId(id);
    setDraftName(currentName);
  };

  const commitRename = (id: string) => {
    const trimmed = draftName.trim();
    if (trimmed) renameVariant(id, trimmed);
    setEditingId(null);
  };

  const handleBranch = () => {
    const sourceLabel = activeVariant ? activeVariant.name : 'Main';
    createVariant();
    onNotify(`Branched new option from ${sourceLabel}`);
  };

  const handleBlankBranch = () => {
    createVariant([]);
    onNotify('Started blank alternate option');
  };

  const handleToggleChaos = () => {
    const next = !meta.chaosMode;
    setChaosMode(next);
    onNotify(
      next
        ? 'Chaos Mode ON — everyone draws live on Main with colored tethers!'
        : 'Chaos Mode OFF — waypoint soft-locks & branching restored'
    );
  };

  const handleTogglePreferLaneways = () => {
    const next = !meta.preferLaneways;
    setPreferLaneways(next);
    onNotify(
      next
        ? 'Prefer Laneways ON — routing now favors alleys & cut-throughs'
        : 'Prefer Laneways OFF — standard street & trail routing'
    );
  };

  const handleSpice = async (mode: SpiceMode) => {
    if (!canSpiceRoute || spicingMode) return;
    spiceAbortRef.current?.abort();
    const controller = new AbortController();
    spiceAbortRef.current = controller;
    setSpicingMode(mode);

    try {
      const result = await enhanceRouteWaypoints(
        mode,
        waypoints,
        activeSegments,
        apiKeys,
        controller.signal
      );
      if (controller.signal.aborted) return;
      createVariant(result.waypoints, result.name, result.prefs);
      setSpiceOpen(false);
      onNotify(result.summary);
    } catch (err) {
      if (controller.signal.aborted) return;
      const message =
        err instanceof Error ? err.message : 'Could not generate spiced route right now.';
      onNotify(message);
    } finally {
      if (spiceAbortRef.current === controller) {
        spiceAbortRef.current = null;
        setSpicingMode(null);
      }
    }
  };

  const handleAdopt = () => {
    if (!activeVariant) return;
    const name = activeVariant.name;
    adoptVariantAsMain(activeVariant.id);
    onNotify(`Adopted "${name}" as Main route`);
  };

  const handleDelete = () => {
    if (!activeVariant) return;
    const name = activeVariant.name;
    deleteVariant(activeVariant.id);
    onNotify(`Deleted option "${name}"`);
  };

  const peersOn = (variantId: string) =>
    others.filter((p) => p.activeVariantId === variantId);

  return (
    <div className="variant-bar-wrap" ref={wrapRef}>
      <div className="hud-pill variant-bar" role="tablist" aria-label="Route variants">
        {/* Main route pill */}
        <button
          id="variant-main-btn"
          type="button"
          role="tab"
          aria-selected={activeVariantId === MAIN_VARIANT_ID}
          className={`variant-chip ${activeVariantId === MAIN_VARIANT_ID ? 'active' : ''}`}
          onClick={() => setActiveVariantId(MAIN_VARIANT_ID)}
          title="Main shared route"
        >
          <span className="variant-dot" style={{ backgroundColor: MAIN_ROUTE_COLOR }} />
          <span className="variant-name">Main</span>
          {mainStats.dist > 0 && (
            <span className="variant-meta mono">
              {formatDistance(mainStats.dist, unit)}
              <span className="hide-sm"> · {formatElevation(mainStats.ascent, unit)}</span>
            </span>
          )}
          {peersOn(MAIN_VARIANT_ID).length > 0 && (
            <span className="variant-peers">
              {peersOn(MAIN_VARIANT_ID).map((p) => (
                <span
                  key={String(p.connectionId)}
                  className="variant-peer-dot"
                  style={{ backgroundColor: p.color }}
                  title={`${p.name} is on Main`}
                />
              ))}
            </span>
          )}
        </button>

        {/* Alternate variant pills */}
        {variants.map((v) => {
          const isActive = activeVariantId === v.id;
          const stats = summarizeSegments(segmentsByVariantId[v.id]);
          const delta = mainStats.dist > 0 && stats.dist > 0 ? stats.dist - mainStats.dist : null;
          const peers = peersOn(v.id);

          return (
            <div
              key={v.id}
              role="tab"
              aria-selected={isActive}
              className={`variant-chip ${isActive ? 'active' : ''} ${meta.chaosMode ? 'dimmed' : ''}`}
              onClick={() => {
                if (meta.chaosMode) setChaosMode(false);
                setActiveVariantId(v.id);
              }}
              onDoubleClick={() => startRename(v.id, v.name)}
              title={`${v.name} by ${v.authorName} · Double-click to rename`}
            >
              <span className="variant-dot" style={{ backgroundColor: v.color }} />
              {editingId === v.id ? (
                <input
                  className="variant-rename-input"
                  value={draftName}
                  autoFocus
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => setDraftName(e.target.value)}
                  onBlur={() => commitRename(v.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitRename(v.id);
                    else if (e.key === 'Escape') setEditingId(null);
                  }}
                />
              ) : (
                <span className="variant-name">{v.name}</span>
              )}

              {stats.dist > 0 && (
                <span className="variant-meta mono">
                  {formatDistance(stats.dist, unit)}
                  {delta !== null && Math.abs(delta) >= 50 && (
                    <span className="variant-delta"> ({formatDeltaDistance(delta, unit)})</span>
                  )}
                </span>
              )}

              {peers.length > 0 && (
                <span className="variant-peers">
                  {peers.map((p) => (
                    <span
                      key={String(p.connectionId)}
                      className="variant-peer-dot"
                      style={{ backgroundColor: p.color }}
                      title={`${p.name} is viewing ${v.name}`}
                    />
                  ))}
                </span>
              )}
            </div>
          );
        })}

        {/* Active alternate actions: Adopt / Delete */}
        {activeVariant && (
          <>
            <div className="hud-divider" />
            <button
              id="adopt-variant-btn"
              type="button"
              className="hud-btn variant-adopt-btn"
              onClick={handleAdopt}
              disabled={activeVariant.waypoints.length < 2}
              title="Replace Main route with this option"
            >
              <Check size={13.5} />
              <span>Adopt</span>
            </button>
            <button
              id="delete-variant-btn"
              type="button"
              className="hud-btn icon-only danger"
              style={{ height: 28, width: 28 }}
              onClick={handleDelete}
              title={`Delete ${activeVariant.name}`}
            >
              <Trash2 size={13.5} />
            </button>
          </>
        )}

        <div className="hud-divider" />

        {/* Create branch from current route (or blank when Main is empty) */}
        <button
          id="branch-variant-btn"
          type="button"
          className="hud-btn variant-action-btn"
          onClick={mainWaypoints.length > 0 || activeVariant ? handleBranch : handleBlankBranch}
          title={
            mainWaypoints.length > 0 || activeVariant
              ? 'Duplicate current route into an alternate option'
              : 'Create a new alternate route option'
          }
        >
          {mainWaypoints.length > 0 || activeVariant ? (
            <GitBranch size={13.5} />
          ) : (
            <Plus size={13.5} />
          )}
          <span>Branch</span>
        </button>

        {/* Serendipity & Route Spicers popover trigger */}
        <button
          id="spice-menu-btn"
          type="button"
          className={`hud-btn spice-btn ${spiceOpen ? 'open' : ''} ${meta.preferLaneways ? 'has-active' : ''}`}
          aria-expanded={spiceOpen}
          aria-haspopup="menu"
          onClick={() => setSpiceOpen((v) => !v)}
          title="Prefer laneways & cut-throughs, or auto-branch + Trails / + Hills"
        >
          {spicingMode ? (
            <Loader2 size={13.5} className="spin-icon" />
          ) : (
            <Wand2 size={13.5} />
          )}
          <span>Spice</span>
          {meta.preferLaneways && <span className="spice-active-dot" aria-hidden="true" />}
        </button>

        {/* Chaos Mode toggle */}
        <button
          id="chaos-mode-btn"
          type="button"
          className={`hud-btn chaos-btn ${meta.chaosMode ? 'active' : ''}`}
          onClick={handleToggleChaos}
          title={
            meta.chaosMode
              ? 'Chaos Mode ON: zero pin locks, everyone draws on Main with live tethers! Click to exit.'
              : 'Enable Chaos Mode: everyone draws live onto Main simultaneously with colored tethers & zero locks'
          }
        >
          <Zap size={13.5} />
          <span>Chaos</span>
        </button>
      </div>

      {spiceOpen && (
        <div className="spice-popover" role="menu" aria-label="Route serendipity and spicers">
          <button
            id="prefer-laneways-toggle"
            type="button"
            role="switch"
            aria-checked={meta.preferLaneways}
            className={`spice-toggle-row ${meta.preferLaneways ? 'on' : ''}`}
            onClick={handleTogglePreferLaneways}
          >
            <div className="spice-toggle-copy">
              <div className="spice-toggle-title">Prefer Laneways &amp; Cut-Throughs</div>
              <div className="spice-toggle-sub">
                Favor alleys, PAWs &amp; footpaths between streets
              </div>
            </div>
            <span className={`spice-switch ${meta.preferLaneways ? 'on' : ''}`} aria-hidden="true">
              <span className="spice-switch-thumb" />
            </span>
          </button>

          <div className="spice-divider" />

          <div className="spice-section-head">
            <span>Spice Current Route</span>
            <span className="spice-section-hint">
              {canSpiceRoute ? 'Creates alternate' : 'Plot 2+ pts first'}
            </span>
          </div>

          <div className="spice-actions">
            <button
              id="spice-laneways-btn"
              type="button"
              className="spice-option-btn"
              disabled={!canSpiceRoute || spicingMode !== null}
              onClick={() => handleSpice('laneways')}
            >
              <span className="spice-option-icon laneways">
                {spicingMode === 'laneways' ? (
                  <Loader2 size={14} className="spin-icon" />
                ) : (
                  <Compass size={14} />
                )}
              </span>
              <span className="spice-option-copy">
                <span className="spice-option-title">+ Laneways</span>
                <span className="spice-option-sub">Weave through nearby alleys &amp; PAWs</span>
              </span>
            </button>

            <button
              id="spice-trails-btn"
              type="button"
              className="spice-option-btn"
              disabled={!canSpiceRoute || spicingMode !== null}
              onClick={() => handleSpice('trails')}
            >
              <span className="spice-option-icon trails">
                {spicingMode === 'trails' ? (
                  <Loader2 size={14} className="spin-icon" />
                ) : (
                  <Trees size={14} />
                )}
              </span>
              <span className="spice-option-copy">
                <span className="spice-option-title">+ Trails</span>
                <span className="spice-option-sub">Pull in nearby dirt paths &amp; park trails</span>
              </span>
            </button>

            <button
              id="spice-hills-btn"
              type="button"
              className="spice-option-btn"
              disabled={!canSpiceRoute || spicingMode !== null}
              onClick={() => handleSpice('hills')}
            >
              <span className="spice-option-icon hills">
                {spicingMode === 'hills' ? (
                  <Loader2 size={14} className="spin-icon" />
                ) : (
                  <Mountain size={14} />
                )}
              </span>
              <span className="spice-option-copy">
                <span className="spice-option-title">+ Hills</span>
                <span className="spice-option-sub">Detour over nearby climbs for extra gain</span>
              </span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
});

