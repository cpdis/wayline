import { memo, useEffect, useState } from 'react';
import {
  ArrowLeftRight,
  Compass,
  History,
  Layers,
  Locate,
  LocateFixed,
  Lock,
  LockOpen,
  Maximize2,
  Milestone,
  Minus,
  MoreHorizontal,
  Orbit,
  Plus,
  Redo2,
  Repeat,
  RotateCcw,
  Trash2,
  Undo2,
} from 'lucide-react';
import type { ApiKeysConfig, BasemapId } from '../types/route';
import { getActiveMapProviderLabel } from '../lib/mapStyles';
import { useRoomActions, useRoomDocument } from '../sync/RoomContext';
import { MapDisplayOptions } from './MapDisplayOptions';

interface FloatingToolsProps {
  basemap: BasemapId;
  onChangeBasemap: (id: BasemapId) => void;
  apiKeys: ApiKeysConfig;
  isDark?: boolean;
  drawerExpanded: boolean;
  isLocating?: boolean;
  /** Live location: off, following the dot, or on but panned away. */
  liveLocationMode?: 'off' | 'follow' | 'free';
  onZoomIn: () => void;
  onZoomOut: () => void;
  onLocateMe: () => void;
  onResetNorth: () => void;
  onFitRoute: () => void;
  /** Numbered km / mi markers along the route (free, on by default). */
  distanceMarkers: boolean;
  onToggleDistanceMarkers: () => void;
  /** Opens the loop generator; the entry is hidden when omitted (view-only, or no billing). */
  onOpenLoopGenerator?: () => void;
  loopGeneratorOpen?: boolean;
  /** Opens route history; hidden when omitted (no history on this transport). */
  onOpenHistory?: () => void;
  historyOpen?: boolean;
}

export const FloatingTools = memo(function FloatingTools({
  basemap,
  onChangeBasemap,
  apiKeys,
  isDark = false,
  drawerExpanded,
  isLocating = false,
  liveLocationMode = 'off',
  onZoomIn,
  onZoomOut,
  onLocateMe,
  onResetNorth,
  onFitRoute,
  distanceMarkers,
  onToggleDistanceMarkers,
  onOpenLoopGenerator,
  loopGeneratorOpen = false,
  onOpenHistory,
  historyOpen = false,
}: FloatingToolsProps) {
  const { waypoints, canUndo, canRedo, role, meta } = useRoomDocument();
  // View-only: route-changing actions are hidden; fitting the route and map controls remain.
  const canEdit = role === 'edit';
  // Route lock hides the same actions for editors until someone unlocks it.
  const routeLocked = meta.routeLocked;
  const canEditRoute = canEdit && !routeLocked;
  const { undo, redo, reverseRoute, makeOutAndBack, closeLoop, clearRoute, setRouteLocked } =
    useRoomActions();

  const [moreOpen, setMoreOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  useEffect(() => {
    if (!moreOpen) setConfirmClear(false);
  }, [moreOpen]);
  const [layersOpen, setLayersOpen] = useState(false);

  // Close mobile popovers when tapping elsewhere on the page
  useEffect(() => {
    if (!moreOpen && !layersOpen) return;
    const onPointerDown = () => {
      setMoreOpen(false);
      setLayersOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [moreOpen, layersOpen]);

  const hasRoute = waypoints.length >= 2;
  const hasAny = waypoints.length >= 1;

  return (
    <>
      {/* Left vertical route action stack (compact bottom-left pill on mobile) */}
      <aside
        className={`left-tools ${drawerExpanded ? '' : 'drawer-collapsed'}`}
        aria-label="Route actions"
      >
        <div className="hud-stack">
          {canEdit && (hasAny || routeLocked) && (
            <>
              <button
                id="route-lock-btn"
                type="button"
                className={`hud-btn route-lock-btn ${routeLocked ? 'locked' : 'icon-only'}`}
                onClick={(e) => {
                  setRouteLocked(!routeLocked);
                  e.currentTarget.blur();
                }}
                aria-pressed={routeLocked}
                aria-label={routeLocked ? 'Unlock route' : 'Lock route'}
                data-tip={routeLocked ? 'Locked for everyone. Tap to unlock' : 'Lock route for everyone'}
              >
                {routeLocked ? <Lock size={15} /> : <LockOpen size={15.5} />}
                {routeLocked && <span className="route-lock-label">Locked</span>}
              </button>
              {!routeLocked && <div className="hud-h-divider hide-mobile-stack" />}
            </>
          )}
          {canEditRoute && (
            <>
              <button
                id="action-undo-btn"
                type="button"
                className="hud-btn icon-only"
                disabled={!canUndo}
                onClick={undo}
                aria-label="Undo" data-tip="Undo  ⌘Z"
              >
                <Undo2 size={15.5} />
              </button>
              <button
                id="action-redo-btn"
                type="button"
                className="hud-btn icon-only"
                disabled={!canRedo}
                onClick={redo}
                aria-label="Redo" data-tip="Redo  ⇧⌘Z"
              >
                <Redo2 size={15.5} />
              </button>

              <div className="hud-h-divider hide-mobile-stack" />
            </>
          )}

          {canEditRoute && (
            <>
              {/* Desktop: show all secondary route actions inline */}
              <button
                id="action-reverse-btn"
                type="button"
                className="hud-btn icon-only hide-mobile-stack"
                disabled={!hasRoute}
                onClick={reverseRoute}
                aria-label="Reverse direction" data-tip="Reverse direction"
              >
                <ArrowLeftRight size={15.5} />
              </button>
              <button
                id="action-outback-btn"
                type="button"
                className="hud-btn icon-only hide-mobile-stack"
                disabled={!hasRoute}
                onClick={makeOutAndBack}
                aria-label="Make out and back" data-tip="Make out and back"
              >
                <Repeat size={15.5} />
              </button>
              <button
                id="action-loop-btn"
                type="button"
                className="hud-btn icon-only hide-mobile-stack"
                disabled={!hasRoute}
                onClick={closeLoop}
                aria-label="Close the loop" data-tip="Close the loop"
              >
                <RotateCcw size={15.5} />
              </button>
              {onOpenLoopGenerator && (
                <button
                  id="loop-generator-btn"
                  type="button"
                  className={`hud-btn icon-only hide-mobile-stack ${loopGeneratorOpen ? 'pressed' : ''}`}
                  onClick={onOpenLoopGenerator}
                  aria-pressed={loopGeneratorOpen}
                  aria-label="Generate loops" data-tip="Generate loops"
                >
                  <Orbit size={15.5} />
                </button>
              )}
            </>
          )}

          <button
            id="action-fit-btn"
            type="button"
            className="hud-btn icon-only hide-mobile-stack"
            disabled={!hasAny}
            onClick={(e) => {
              onFitRoute();
              // One-shot action: drop focus so it doesn't look switched on afterwards.
              e.currentTarget.blur();
            }}
            aria-label="Fit route in view"
            data-tip="Fit route in view"
          >
            <Maximize2 size={15} />
          </button>
          {onOpenHistory && (
            <button
              id="history-btn"
              type="button"
              className={`hud-btn icon-only hide-mobile-stack ${historyOpen ? 'pressed' : ''}`}
              disabled={!hasAny && !historyOpen}
              onClick={(e) => {
                onOpenHistory();
                e.currentTarget.blur();
              }}
              aria-pressed={historyOpen}
              aria-label="Route history"
              data-tip="Route history"
            >
              <History size={15.5} />
            </button>
          )}

          {canEditRoute && (
            <>
              <div className="hud-h-divider hide-mobile-stack" />

              <button
                id="action-clear-btn"
                type="button"
                className="hud-btn icon-only danger hide-mobile-stack"
                disabled={!hasAny}
                onClick={clearRoute}
                aria-label="Clear route" data-tip="Clear route"
              >
                <Trash2 size={15} />
              </button>
            </>
          )}

          {/* Mobile: compact More menu containing Fit / Reverse / Out & Back / Loop / North / Clear */}
          <button
            id="action-more-mobile-btn"
            type="button"
            className={`hud-btn icon-only show-mobile-stack ${moreOpen ? 'active' : ''}`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => {
              setLayersOpen(false);
              setMoreOpen((v) => !v);
            }}
            title="More route actions"
          >
            <MoreHorizontal size={16} />
          </button>
        </div>

        {moreOpen && (
          <div
            className="mobile-tool-popover mobile-tool-popover-left mobile-more-menu"
            onPointerDown={(e) => e.stopPropagation()}
          >
            {canEditRoute && (
              <>
                <div className="mobile-more-label">Edit route</div>
                <button
                  type="button"
                  className="hud-btn"
                  disabled={!hasRoute}
                  onClick={() => {
                    reverseRoute();
                    setMoreOpen(false);
                  }}
                >
                  <ArrowLeftRight size={14.5} />
                  <span>Reverse direction</span>
                </button>
                <button
                  type="button"
                  className="hud-btn"
                  disabled={!hasRoute}
                  onClick={() => {
                    makeOutAndBack();
                    setMoreOpen(false);
                  }}
                >
                  <Repeat size={14.5} />
                  <span>Make out and back</span>
                </button>
                <button
                  type="button"
                  className="hud-btn"
                  disabled={!hasRoute}
                  onClick={() => {
                    closeLoop();
                    setMoreOpen(false);
                  }}
                >
                  <RotateCcw size={14.5} />
                  <span>Close the loop</span>
                </button>
                {onOpenLoopGenerator && (
                  <button
                    id="loop-generator-mobile-btn"
                    type="button"
                    className="hud-btn"
                    onClick={() => {
                      onOpenLoopGenerator();
                      setMoreOpen(false);
                    }}
                  >
                    <Orbit size={14.5} />
                    <span>Generate loops</span>
                  </button>
                )}
              </>
            )}
            <div className="mobile-more-label">Map view</div>
            <button
              type="button"
              className="hud-btn"
              disabled={!hasAny}
              onClick={() => {
                onFitRoute();
                setMoreOpen(false);
              }}
            >
              <Maximize2 size={14.5} />
              <span>Fit route</span>
            </button>
            {onOpenHistory && (
              <button
                id="history-mobile-btn"
                type="button"
                className="hud-btn"
                disabled={!hasAny && !historyOpen}
                onClick={() => {
                  onOpenHistory();
                  setMoreOpen(false);
                }}
              >
                <History size={14.5} />
                <span>Route history</span>
              </button>
            )}
            <button
              type="button"
              className="hud-btn"
              onClick={() => {
                onResetNorth();
                setMoreOpen(false);
              }}
            >
              <Compass size={14.5} />
              <span>Reset north</span>
            </button>
            {canEditRoute && (
              <>
                <div className="hud-h-divider" style={{ width: '100%', margin: '4px 0' }} />
                <button
                  id="clear-route-mobile-btn"
                  type="button"
                  className="hud-btn menu-danger"
                  disabled={!hasAny}
                  onClick={() => {
                    // Two taps: clearing wipes every point for everyone in the room.
                    if (!confirmClear) {
                      setConfirmClear(true);
                      return;
                    }
                    clearRoute();
                    setConfirmClear(false);
                    setMoreOpen(false);
                  }}
                >
                  <Trash2 size={14.5} />
                  <span>{confirmClear ? 'Tap again to clear' : 'Clear route'}</span>
                </button>
              </>
            )}
          </div>
        )}
      </aside>

      {/* Bottom-right map style & zoom controls (compact Locate + Layers pill on mobile) */}
      <aside
        className={`right-map-controls ${drawerExpanded ? '' : 'drawer-collapsed'}`}
        aria-label="Map controls"
      >
        <div className="hud-stack">
          <button
            id="zoom-in-btn"
            type="button"
            className="hud-btn icon-only hide-mobile-stack"
            onClick={onZoomIn}
            title="Zoom in"
          >
            <Plus size={15.5} />
          </button>
          <button
            id="zoom-out-btn"
            type="button"
            className="hud-btn icon-only hide-mobile-stack"
            onClick={onZoomOut}
            title="Zoom out"
          >
            <Minus size={15.5} />
          </button>
          <div className="hud-h-divider hide-mobile-stack" />
          <button
            id="locate-me-btn"
            type="button"
            className={`hud-btn icon-only live-loc-btn ${liveLocationMode} ${isLocating ? 'locating' : ''}`}
            onClick={(e) => {
              onLocateMe();
              e.currentTarget.blur();
            }}
            aria-pressed={liveLocationMode !== 'off'}
            aria-label={
              liveLocationMode === 'off'
                ? 'Show my location'
                : liveLocationMode === 'free'
                  ? 'Center on my location'
                  : 'Hide my location'
            }
            title={
              liveLocationMode === 'off'
                ? 'Show my location'
                : liveLocationMode === 'free'
                  ? 'Center on my location'
                  : 'Hide my location'
            }
          >
            {liveLocationMode === 'follow' ? <LocateFixed size={15.5} /> : <Locate size={15.5} />}
          </button>
          <button
            id="reset-north-btn"
            type="button"
            className="hud-btn icon-only hide-mobile-stack"
            onClick={onResetNorth}
            title="Reset north"
          >
            <Compass size={15.5} />
          </button>
          {/* Mobile: compact Layers button inside the bottom-right pill */}
          <button
            id="basemap-mobile-btn"
            type="button"
            className={`hud-btn icon-only show-mobile-stack ${layersOpen ? 'active' : ''}`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => {
              setMoreOpen(false);
              setLayersOpen((v) => !v);
            }}
            title={`Basemap: ${getActiveMapProviderLabel(basemap, apiKeys, isDark)}`}
          >
            <Layers size={15} />
          </button>
          {/* Phone: the map's (i) credits button is moved in here by MapCanvas, so it does not
              need a row of its own under the summary. */}
          <span id="map-attrib-slot" className="map-attrib-slot show-mobile-stack" />
        </div>

        {/* Mobile basemap popover */}
        {layersOpen && (
          <div
            className="mobile-tool-popover mobile-tool-popover-right"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="mobile-more-label">Map style</div>
            <div role="radiogroup" aria-label="Map style" className="layer-radio-group">
              {(['outdoors', 'topo', 'satellite'] as BasemapId[]).map((id) => (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={basemap === id}
                  className={`layer-radio-row ${basemap === id ? 'selected' : ''}`}
                  onClick={() => {
                    onChangeBasemap(id);
                    setLayersOpen(false);
                  }}
                >
                  <span className="layer-radio-dot" aria-hidden="true" />
                  <span>{id === 'outdoors' ? 'Outdoors' : id === 'topo' ? 'Topo' : 'Satellite'}</span>
                </button>
              ))}
            </div>
            <div className="mobile-more-label">On the map</div>
            <button
              id="distance-markers-mobile-btn"
              type="button"
              role="switch"
              aria-checked={distanceMarkers}
              className={`spice-toggle-row ${distanceMarkers ? 'on' : ''}`}
              onClick={onToggleDistanceMarkers}
            >
              <div className="spice-toggle-copy">
                <div className="spice-toggle-title">
                  <Milestone size={12.5} style={{ verticalAlign: '-2px', marginRight: 5 }} />
                  Distance markers
                </div>
                <div className="spice-toggle-sub">Numbered every km or mile</div>
              </div>
              <span className={`spice-switch ${distanceMarkers ? 'on' : ''}`} aria-hidden="true">
                <span className="spice-switch-thumb" />
              </span>
            </button>
            <MapDisplayOptions layout="inline" />
          </div>
        )}

        {/* Desktop: inline basemap pill */}
        <div
          className="hud-pill basemap-pill hide-mobile-stack"
          title={`Basemap source: ${getActiveMapProviderLabel(basemap, apiKeys, isDark)}`}
        >
          <Layers size={13.5} style={{ marginLeft: 6, color: 'var(--ink-500)' }} />
          <div className="segmented">
            {(['outdoors', 'topo', 'satellite'] as BasemapId[]).map((id) => (
              <button
                key={id}
                id={`basemap-${id}-btn`}
                type="button"
                className={`seg-item ${basemap === id ? 'active' : ''}`}
                onClick={() => onChangeBasemap(id)}
              >
                {id === 'outdoors' ? 'Outdoors' : id === 'topo' ? 'Topo' : 'Sat'}
              </button>
            ))}
          </div>
          <button
            id="distance-markers-btn"
            type="button"
            role="switch"
            aria-checked={distanceMarkers}
            className={`hud-btn icon-only ${distanceMarkers ? 'active-accent' : ''}`}
            style={{ width: 28, height: 28, marginRight: 2 }}
            onClick={onToggleDistanceMarkers}
            title={distanceMarkers ? 'Hide distance markers' : 'Show distance markers'}
          >
            <Milestone size={14} />
          </button>
          <MapDisplayOptions layout="pill" />
        </div>
      </aside>
    </>
  );
});
