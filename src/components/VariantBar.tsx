import { useEffect, useState } from 'react';
import { Check, GitBranch, Plus, Trash2, Zap } from 'lucide-react';
import type { DistanceUnit, RouteSegment } from '../types/route';
import { formatDistance, formatElevation } from '../lib/geo';
import { MAIN_ROUTE_COLOR, MAIN_VARIANT_ID, useRoomSync } from '../sync/RoomContext';

interface VariantBarProps {
  segmentsByVariantId: Record<string, RouteSegment[]>;
  unit: DistanceUnit;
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
    ascent += s.ascentMeters;
  }
  return { dist, ascent };
}

function formatDeltaDistance(deltaMeters: number, unit: DistanceUnit): string {
  const sign = deltaMeters >= 0 ? '+' : '−';
  return `${sign}${formatDistance(Math.abs(deltaMeters), unit)}`;
}

export function VariantBar({ segmentsByVariantId, unit, onNotify }: VariantBarProps) {
  const {
    meta,
    mainWaypoints,
    variants,
    activeVariantId,
    activeVariant,
    collaborators,
    setActiveVariantId,
    createVariant,
    renameVariant,
    deleteVariant,
    adoptVariantAsMain,
    setChaosMode,
  } = useRoomSync();

  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');

  useEffect(() => {
    if (editingId && editingId !== activeVariantId) {
      setEditingId(null);
    }
  }, [activeVariantId, editingId]);

  const mainStats = summarizeSegments(segmentsByVariantId[MAIN_VARIANT_ID]);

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
    collaborators.filter((c) => !c.isSelf && c.presence.activeVariantId === variantId);

  return (
    <div className="variant-bar-wrap">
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
                  style={{ backgroundColor: p.presence.color }}
                  title={`${p.presence.name} is on Main`}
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
                      style={{ backgroundColor: p.presence.color }}
                      title={`${p.presence.name} is viewing ${v.name}`}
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
    </div>
  );
}
