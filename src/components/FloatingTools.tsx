import { memo, useEffect, useState } from 'react';
import {
  ArrowLeftRight,
  ChevronRight,
  Compass,
  History,
  Layers,
  Locate,
  LocateFixed,
  Lock,
  LockOpen,
  Maximize2,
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
import type { BasemapId } from '../types/route';
import { useBilling } from '../lib/entitlements';
import { setHeatmapPanelOpen } from '../lib/heatmap/store';
import { useRoomActions, useRoomDocument } from '../sync/RoomContext';
import { MapDisplayOptions } from './MapDisplayOptions';

interface FloatingToolsProps {
  basemap: BasemapId;
  onChangeBasemap: (id: BasemapId) => void;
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
  /** Opens route history; hidden when omitted (no history on this transport). */
  onOpenHistory?: () => void;
  historyOpen?: boolean;
}

export const FloatingTools = memo(function FloatingTools({
  basemap,
  onChangeBasemap,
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

  const { billingAvailable } = useBilling();

  const [moreOpen, setMoreOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  useEffect(() => {
    if (!moreOpen) setConfirmClear(false);
  }, [moreOpen]);
  const [layersOpen, setLayersOpen] = useState(false);

  // Close the menus when pressing elsewhere on the page, or Escape
  useEffect(() => {
    if (!moreOpen && !layersOpen) return;
    const onPointerDown = () => {
      setMoreOpen(false);
      setLayersOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onPointerDown();
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [moreOpen, layersOpen]);

  const hasRoute = waypoints.length >= 2;
  const hasAny = waypoints.length >= 1;

  return (
    <>
      {/* Left vertical route action stack (compact bottom-left pill on mobile) */}
      <aside
        className="left-tools"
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

          <button
            id="action-more-btn"
            type="button"
            className={`hud-btn icon-only ${canEditRoute || onOpenHistory ? '' : 'show-mobile-stack'} ${moreOpen ? 'active' : ''}`}
            aria-label="More route actions"
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => {
              setLayersOpen(false);
              setMoreOpen((v) => !v);
            }}
            data-tip={moreOpen ? undefined : 'More'}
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
                <button
                  id="action-reverse-btn"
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
                  id="action-outback-btn"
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
                  id="action-loop-btn"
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
                    id="loop-generator-btn"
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
            <button
              type="button"
              className="hud-btn show-mobile-stack"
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
                id="history-btn"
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
              className="hud-btn show-mobile-stack"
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
                  id="action-clear-btn"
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
        className="right-map-controls"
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
                  ? 'Centre on my location'
                  : 'Hide my location'
            }
            title={
              liveLocationMode === 'off'
                ? 'Show my location'
                : liveLocationMode === 'free'
                  ? 'Centre on my location'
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
            title="Fit route in view"
            aria-label="Fit route in view"
          >
            <Maximize2 size={15} />
          </button>
          <div className="hud-h-divider hide-mobile-stack" />
          <button
            id="layers-btn"
            type="button"
            className={`hud-btn icon-only ${layersOpen ? 'active' : ''}`}
            aria-label="Layers"
            aria-haspopup="menu"
            aria-expanded={layersOpen}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => {
              setMoreOpen(false);
              setLayersOpen((v) => !v);
            }}
            title="Layers"
          >
            <Layers size={15} />
          </button>
          {/* Phone: the map's (i) credits button is moved in here by MapCanvas, so it does not
              need a row of its own under the summary. */}
          <span id="map-attrib-slot" className="map-attrib-slot show-mobile-stack" />
        </div>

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
                  id={`basemap-${id}-btn`}
                  type="button"
                  role="radio"
                  aria-checked={basemap === id}
                  className={`layer-radio-row ${basemap === id ? 'selected' : ''}`}
                  onClick={() => {
                    onChangeBasemap(id);
                  }}
                >
                  <span className="layer-radio-dot" aria-hidden="true" />
                  <span>{id === 'outdoors' ? 'Outdoors' : id === 'topo' ? 'Topo' : 'Satellite'}</span>
                </button>
              ))}
            </div>
            <div className="mobile-more-label">On the map</div>
            <button
              id="distance-markers-btn"
              type="button"
              role="switch"
              aria-checked={distanceMarkers}
              className={`spice-toggle-row ${distanceMarkers ? 'on' : ''}`}
              onClick={onToggleDistanceMarkers}
            >
              <div className="spice-toggle-copy">
                <div className="spice-toggle-title">
                  Distance markers
                </div>
              </div>
              <span className={`spice-switch ${distanceMarkers ? 'on' : ''}`} aria-hidden="true">
                <span className="spice-switch-thumb" />
              </span>
            </button>
            <MapDisplayOptions />
            {billingAvailable && (
              <button
                id="heatmap-open-btn"
                type="button"
                className="spice-toggle-row"
                onClick={() => {
                  setLayersOpen(false);
                  setHeatmapPanelOpen(true);
                }}
              >
                <span className="spice-toggle-title">Heatmap</span>
                <ChevronRight size={15} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
      </aside>
    </>
  );
});
