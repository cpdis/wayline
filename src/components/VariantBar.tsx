import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { useVotingAvailable, VotingControls } from './VotingControls';
import {
  Bike,
  Check,
  ChevronDown,
  Pencil,
  Compass,
  Footprints,
  GitBranch,
  Loader2,
  MessageSquarePlus,
  Minus,
  Mountain,
  MousePointer2,
  Navigation,
  Plus,
  Sparkles,
  Trash2,
  Trees,
  ThumbsUp,
  Wand2,
  Zap,
} from 'lucide-react';
import type {
  ActiveTool,
  ApiKeysConfig,
  DistanceUnit,
  RouteSegment,
  RoutingMode,
} from '../types/route';
import { formatDistance } from '../lib/geo';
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
import { ViewOnlyBadge } from './SharePopover';
import { VotePill } from './VotePill';

interface VariantBarProps {
  segmentsByVariantId: Record<string, RouteSegment[]>;
  unit: DistanceUnit;
  apiKeys: ApiKeysConfig;
  activeTool: ActiveTool;
  onChangeTool: (tool: ActiveTool) => void;
  isRouting: boolean;
  onNotify: (message: string) => void;
  /**
   * View-first on touch (lib/viewFirst.ts): an Edit button while only looking, Done while editing.
   * Null when the room didn't open view-first.
   */
  viewFirst?: {
    viewing: boolean;
    /** A blocked tap just happened: draw the eye to Edit. */
    nudge: boolean;
    onEdit: () => void;
    onDone: () => void;
  } | null;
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
  activeTool,
  onChangeTool,
  isRouting,
  onNotify,
  viewFirst = null,
}: VariantBarProps) {
  const { meta, waypoints, mainWaypoints, variants, activeVariantId, activeVariant, role, voting } =
    useRoomDocument();
  // View-only: variants can still be selected to compare them; creating, renaming, adopting,
  // deleting and the routing tools are hidden.
  const canEdit = role === 'edit';
  const {
    setSport,
    setDefaultMode,
    setActiveVariantId,
    createVariant,
    renameVariant,
    deleteVariant,
    adoptVariantAsMain,
    setChaosMode,
    setPreferLaneways,
    setPreferRoads,
    castVote,
  } = useRoomActions();
  const others = usePresence(selectSlowOthers, slowPeersEqual);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const [openMenu, setOpenMenu] = useState<'none' | 'spice' | 'mode' | 'vote'>('none');
  const [spicingMode, setSpicingMode] = useState<SpiceMode | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const spiceAbortRef = useRef<AbortController | null>(null);

  // Desktop: centre the Spice / Vote popover under the button that opened it (clamped to
  // the screen). Phones centre it on the screen in CSS instead.
  const [popX, setPopX] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (openMenu !== 'spice' && openMenu !== 'vote') return;
    const wrap = wrapRef.current;
    const btn = document.getElementById(openMenu === 'spice' ? 'spice-menu-btn' : 'vote-menu-btn');
    if (!wrap || !btn) return;
    const w = wrap.getBoundingClientRect();
    const b = btn.getBoundingClientRect();
    const half = 150;
    const centre = Math.min(
      Math.max(b.left + b.width / 2, half + 12),
      window.innerWidth - half - 12,
    );
    setPopX(Math.round(centre - w.left));
  }, [openMenu]);
  const popStyle =
    popX === null ? undefined : ({ '--pop-x': `${popX}px` } as CSSProperties);

  const spiceOpen = openMenu === 'spice';
  const modeOpen = openMenu === 'mode';
  const voteOpen = openMenu === 'vote';
  const votingAvailable = useVotingAvailable();

  useEffect(() => {
    if (editingId && editingId !== activeVariantId) {
      setEditingId(null);
    }
  }, [activeVariantId, editingId]);

  useEffect(() => {
    if (openMenu === 'none') return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpenMenu('none');
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenu('none');
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [openMenu]);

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
  const hasRoutingTuning = meta.preferLaneways || meta.preferRoads;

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

  const handleTogglePreferRoads = () => {
    const next = !meta.preferRoads;
    setPreferRoads(next);
    onNotify(
      next
        ? 'Stick to Roads ON — routes stay on road centerlines & avoid crosswalk zigzags'
        : 'Stick to Roads OFF — standard street & trail routing'
    );
  };

  const handleSelectMode = (mode: RoutingMode) => {
    setDefaultMode(mode);
    if (activeTool !== 'draw') {
      onChangeTool('draw');
    }
    setOpenMenu('none');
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
      setOpenMenu('none');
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

  // Voting needs something to choose between: Main plus at least one alternate. Everyone in the
  // room may vote, view-only guests included (the server records votes, not the document).
  const showVotes = voting.supported && voting.enabled && variants.length >= 1;
  const tallyOf = (variantId: string) => voting.tallies[variantId] ?? 0;
  let topTally = 0;
  let topCount = 0;
  if (showVotes) {
    for (const id of [MAIN_VARIANT_ID, ...variants.map((v) => v.id)]) {
      const tally = tallyOf(id);
      if (tally > topTally) {
        topTally = tally;
        topCount = 1;
      } else if (tally === topTally) {
        topCount += 1;
      }
    }
  }
  // A tie has no leader.
  const isLeading = (variantId: string) => topTally > 0 && topCount === 1 && tallyOf(variantId) === topTally;

  const handleVote = (variantId: string, on: boolean) => {
    // Shown at once; the server confirms or the pill falls back, and only a refusal is announced.
    void castVote(variantId, on).then((outcome) => {
      if (!outcome.ok) onNotify(outcome.message);
    });
  };

  const peersOn = (variantId: string) =>
    others.filter((p) => p.activeVariantId === variantId);

  const mobileModeLabel =
    activeTool === 'comment'
      ? 'Note'
      : activeTool === 'select'
        ? 'Pan'
        : meta.preferRoads
          ? 'Roads'
          : meta.defaultMode === 'trail'
            ? 'Trail'
            : meta.defaultMode === 'direct'
              ? 'Direct'
              : 'Manual';

  const isMainActive = activeVariantId === MAIN_VARIANT_ID;

  return (
    <div className="variant-bar-wrap" ref={wrapRef}>
      <div className="hud-pill variant-bar" role="tablist" aria-label="Route tools and variants">
        {canEdit && viewFirst && (
          <>
            {viewFirst.viewing ? (
              <button
                id="view-edit-btn"
                type="button"
                className={`hud-btn view-first-chip edit ${viewFirst.nudge ? 'nudge' : ''}`}
                onClick={viewFirst.onEdit}
                title="Edit the route: add, move or remove points"
              >
                <Pencil size={13} />
                <span>Edit</span>
              </button>
            ) : (
              <button
                id="view-done-btn"
                type="button"
                className="hud-btn view-first-chip done"
                onClick={viewFirst.onDone}
                title="Done editing: taps on the map no longer change the route"
              >
                <Check size={13} />
                <span>Done</span>
              </button>
            )}
            {viewFirst.viewing && <div className="hud-divider" />}
          </>
        )}

        {canEdit && !viewFirst?.viewing && (
          <>
            {/* Mobile-only unified mode & tool chip (replaces stacked Row 2 toolbar on phones) */}
            <button
              id="mobile-mode-menu-btn"
              type="button"
              className={`hud-btn mobile-mode-chip show-mobile-stack ${modeOpen ? 'open' : ''}`}
              aria-expanded={modeOpen}
              aria-haspopup="menu"
              onClick={() => setOpenMenu((m) => (m === 'mode' ? 'none' : 'mode'))}
              title="Routing mode, sport & map tools"
            >
              {isRouting ? (
                <Loader2 size={13} className="spin-icon" />
              ) : activeTool === 'comment' ? (
                <MessageSquarePlus size={13} />
              ) : activeTool === 'select' ? (
                <MousePointer2 size={13} />
              ) : meta.defaultMode === 'manual' ? (
                <Minus size={13} />
              ) : meta.defaultMode === 'direct' || meta.preferRoads ? (
                <Navigation size={13} />
              ) : (
                <Sparkles size={13} />
              )}
              <span>{mobileModeLabel}</span>
              <ChevronDown size={11.5} style={{ opacity: 0.7 }} />
            </button>

            <div className="hud-divider show-mobile-stack" />
          </>
        )}

        {/* Main route pill — distance lives in bottom summary bar to avoid duplication */}
        <button
          id="variant-main-btn"
          type="button"
          role="tab"
          aria-selected={isMainActive}
          className={`variant-chip ${isMainActive ? 'active' : ''}`}
          onClick={() => setActiveVariantId(MAIN_VARIANT_ID)}
          title="Main shared route"
        >
          <span className="variant-dot" style={{ backgroundColor: MAIN_ROUTE_COLOR }} />
          <span className="variant-name">Main</span>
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
        {showVotes && (
          <VotePill
            variantId={MAIN_VARIANT_ID}
            label="Main"
            count={tallyOf(MAIN_VARIANT_ID)}
            mine={voting.mine.includes(MAIN_VARIANT_ID)}
            leading={isLeading(MAIN_VARIANT_ID)}
            onToggle={handleVote}
          />
        )}

        {/* Alternate variant pills */}
        {variants.map((v) => {
          const isActive = activeVariantId === v.id;
          const stats = summarizeSegments(segmentsByVariantId[v.id]);
          const delta = mainStats.dist > 0 && stats.dist > 0 ? stats.dist - mainStats.dist : null;
          const peers = peersOn(v.id);

          return (
            <Fragment key={v.id}>
            <div
              role="tab"
              aria-selected={isActive}
              className={`variant-chip ${isActive ? 'active' : ''} ${meta.chaosMode ? 'dimmed' : ''}`}
              onClick={() => {
                if (meta.chaosMode) setChaosMode(false);
                setActiveVariantId(v.id);
              }}
              onDoubleClick={canEdit ? () => startRename(v.id, v.name) : undefined}
              title={canEdit ? `${v.name} by ${v.authorName} · Double-click to rename` : `${v.name} by ${v.authorName}`}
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

              {/* Desktop-only delta badge when inactive branch differs meaningfully from Main */}
              {!isActive && delta !== null && Math.abs(delta) >= 50 && (
                <span className="variant-meta mono hide-xs">
                  {formatDeltaDistance(delta, unit)}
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
            {showVotes && (
              <VotePill
                variantId={v.id}
                label={v.name}
                count={tallyOf(v.id)}
                mine={voting.mine.includes(v.id)}
                leading={isLeading(v.id)}
                onToggle={handleVote}
              />
            )}
            </Fragment>
          );
        })}

        {/* Active alternate actions: Adopt / Delete */}
        {canEdit && activeVariant && (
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

        {canEdit && (
          <>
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
              <span className="hide-xs">Branch</span>
            </button>

            {/* Voting on the options lives with the options (it used to be in Share). */}
            {votingAvailable && variants.length > 0 && (
              <button
                id="vote-menu-btn"
                type="button"
                className={`hud-btn variant-action-btn ${voteOpen || voting.enabled ? 'open' : ''}`}
                aria-expanded={voteOpen}
                aria-haspopup="menu"
                onClick={() => setOpenMenu((m) => (m === 'vote' ? 'none' : 'vote'))}
                title="Let everyone in the room vote on the route options"
              >
                <ThumbsUp size={13.5} />
                <span className="hide-xs">Vote</span>
              </button>
            )}

            {/* Serendipity, Road Tuning & Route Spicers popover trigger */}
            <button
              id="spice-menu-btn"
              type="button"
              className={`hud-btn spice-btn ${spiceOpen ? 'open' : ''} ${hasRoutingTuning ? 'has-active' : ''}`}
              aria-expanded={spiceOpen}
              aria-haspopup="menu"
              onClick={() => setOpenMenu((m) => (m === 'spice' ? 'none' : 'spice'))}
              title="Tune road/laneway routing, or auto-branch + Trails / + Hills"
            >
              {spicingMode ? (
                <Loader2 size={13.5} className="spin-icon" />
              ) : (
                <Wand2 size={13.5} />
              )}
              <span>Spice</span>
              {hasRoutingTuning && <span className="spice-active-dot" aria-hidden="true" />}
            </button>

            {/* Chaos Mode toggle (desktop inline; also accessible inside Mobile Mode menu) */}
            <button
              id="chaos-mode-btn"
              type="button"
              className={`hud-btn chaos-btn hide-xs ${meta.chaosMode ? 'active' : ''}`}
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
          </>
        )}
        {/* Phones have no centre toolbar, so the marker lives here instead */}
        {!canEdit && <ViewOnlyBadge className="show-mobile-stack" />}
      </div>

      {/* Mobile unified Mode / Sport / Tool popover */}
      {modeOpen && (
        <div className="spice-popover mobile-mode-popover" role="menu" aria-label="Routing mode and tools">
          <div className="mobile-mode-group">
            <div className="spice-section-head">
              <span>Routing mode</span>
            </div>
            <div className="segmented mobile-mode-seg" role="group" aria-label="Routing mode">
              <button
                type="button"
                className={`seg-item ${activeTool === 'draw' && meta.defaultMode === 'trail' ? 'active-accent' : ''}`}
                onClick={() => handleSelectMode('trail')}
              >
                <Sparkles size={13} />
                <span>Trail</span>
              </button>
              <button
                type="button"
                className={`seg-item ${activeTool === 'draw' && meta.defaultMode === 'direct' ? 'active-accent' : ''}`}
                onClick={() => handleSelectMode('direct')}
              >
                <Navigation size={13} />
                <span>Direct</span>
              </button>
              <button
                type="button"
                className={`seg-item ${activeTool === 'draw' && meta.defaultMode === 'manual' ? 'active-accent' : ''}`}
                onClick={() => handleSelectMode('manual')}
              >
                <Minus size={13} />
                <span>Manual</span>
              </button>
            </div>
          </div>

          <div className="mobile-mode-row">
            <div className="segmented" role="group" aria-label="Sport">
              <button
                type="button"
                className={`seg-item ${meta.sport === 'run' ? 'active' : ''}`}
                onClick={() => setSport('run')}
              >
                <Footprints size={13.5} />
                <span>Run</span>
              </button>
              <button
                type="button"
                className={`seg-item ${meta.sport === 'bike' ? 'active' : ''}`}
                onClick={() => setSport('bike')}
              >
                <Bike size={13.5} />
                <span>Bike</span>
              </button>
            </div>

            <div className="segmented" role="group" aria-label="Map tools">
              <button
                type="button"
                className={`seg-item ${activeTool === 'select' ? 'active' : ''}`}
                onClick={() => {
                  onChangeTool(activeTool === 'select' ? 'draw' : 'select');
                  setOpenMenu('none');
                }}
              >
                <MousePointer2 size={13.5} />
                <span>Pan</span>
              </button>
              <button
                type="button"
                className={`seg-item ${activeTool === 'comment' ? 'active' : ''}`}
                onClick={() => {
                  onChangeTool(activeTool === 'comment' ? 'draw' : 'comment');
                  setOpenMenu('none');
                }}
              >
                <MessageSquarePlus size={13.5} />
                <span>Note</span>
              </button>
            </div>
          </div>

          <div className="spice-divider" />

          <button
            type="button"
            role="switch"
            aria-checked={meta.chaosMode}
            className={`spice-toggle-row ${meta.chaosMode ? 'on' : ''}`}
            onClick={handleToggleChaos}
          >
            <div className="spice-toggle-copy">
              <div className="spice-toggle-title">Chaos mode</div>
              <div className="spice-toggle-sub">Draw live together on Main with tethers</div>
            </div>
            <span className={`spice-switch ${meta.chaosMode ? 'on' : ''}`} aria-hidden="true">
              <span className="spice-switch-thumb" />
            </span>
          </button>
        </div>
      )}

      {voteOpen && (
        <div
          className="spice-popover vote-popover anchored"
          style={popStyle}
          role="menu"
          aria-label="Voting on route options"
        >
          <VotingControls onNotify={onNotify} />
        </div>
      )}

      {spiceOpen && (
        <div
          className="spice-popover anchored"
          style={popStyle}
          role="menu"
          aria-label="Routing preferences and route ideas"
        >
          <div className="spice-section-head">
            <span>Routing preferences</span>
            <span className="spice-section-hint">Apply as you draw</span>
          </div>
          <button
            id="prefer-roads-toggle"
            type="button"
            role="switch"
            aria-checked={meta.preferRoads}
            className={`spice-toggle-row ${meta.preferRoads ? 'on' : ''}`}
            onClick={handleTogglePreferRoads}
          >
            <div className="spice-toggle-copy">
              <div className="spice-toggle-title">Stick to roads</div>
              <div className="spice-toggle-sub">
                Follow the road, not zigzags across crossings
              </div>
            </div>
            <span className={`spice-switch ${meta.preferRoads ? 'on' : ''}`} aria-hidden="true">
              <span className="spice-switch-thumb" />
            </span>
          </button>

          <button
            id="prefer-laneways-toggle"
            type="button"
            role="switch"
            aria-checked={meta.preferLaneways}
            className={`spice-toggle-row ${meta.preferLaneways ? 'on' : ''}`}
            onClick={handleTogglePreferLaneways}
          >
            <div className="spice-toggle-copy">
              <div className="spice-toggle-title">Prefer laneways and cut-throughs</div>
              <div className="spice-toggle-sub">
                Favor alleys and footpaths between streets
              </div>
            </div>
            <span className={`spice-switch ${meta.preferLaneways ? 'on' : ''}`} aria-hidden="true">
              <span className="spice-switch-thumb" />
            </span>
          </button>

          <div className="spice-divider spice-divider-strong" />

          <div className="spice-section-head">
            <span>Make an alternative</span>
            <span className="spice-section-hint">
              {canSpiceRoute ? 'Adds a new variant' : 'Add 2 points first'}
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
                <span className="spice-option-title">Add laneways</span>
                <span className="spice-option-sub">Weave through nearby alleys and footpaths</span>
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
                <span className="spice-option-title">Add trails</span>
                <span className="spice-option-sub">Pull in nearby dirt paths and park trails</span>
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
                <span className="spice-option-title">Add hills</span>
                <span className="spice-option-sub">Detour over nearby climbs for extra gain</span>
              </span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
});

