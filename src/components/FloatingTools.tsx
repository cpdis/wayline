import { memo, useEffect, useState } from 'react';
import {
  ArrowLeftRight,
  Compass,
  Layers,
  LocateFixed,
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
}

export const FloatingTools = memo(function FloatingTools({
  basemap,
  onChangeBasemap,
  apiKeys,
  isDark = false,
  drawerExpanded,
  isLocating = false,
  onZoomIn,
  onZoomOut,
  onLocateMe,
  onResetNorth,
  onFitRoute,
  distanceMarkers,
  onToggleDistanceMarkers,
  onOpenLoopGenerator,
  loopGeneratorOpen = false,
}: FloatingToolsProps) {
  const { waypoints, canUndo, canRedo, role } = useRoomDocument();
  // View-only: route-changing actions are hidden; fitting the route and map controls remain.
  const canEdit = role === 'edit';
  const { undo, redo, reverseRoute, makeOutAndBack, closeLoop, clearRoute } = useRoomActions();

  const [moreOpen, setMoreOpen] = useState(false);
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
          {canEdit && (
            <>
              <button
                id="action-undo-btn"
                type="button"
                className="hud-btn icon-only"
                disabled={!canUndo}
                onClick={undo}
                title="Undo (Cmd/Ctrl+Z)"
              >
                <Undo2 size={15.5} />
              </button>
              <button
                id="action-redo-btn"
                type="button"
                className="hud-btn icon-only"
                disabled={!canRedo}
                onClick={redo}
                title="Redo (Cmd/Ctrl+Shift+Z)"
              >
                <Redo2 size={15.5} />
              </button>

              <div className="hud-h-divider hide-mobile-stack" />
            </>
          )}

          {canEdit && (
            <>
              {/* Desktop: show all secondary route actions inline */}
              <button
                id="action-reverse-btn"
                type="button"
                className="hud-btn icon-only hide-mobile-stack"
                disabled={!hasRoute}
                onClick={reverseRoute}
                title="Reverse route direction"
              >
                <ArrowLeftRight size={15.5} />
              </button>
              <button
                id="action-outback-btn"
                type="button"
                className="hud-btn icon-only hide-mobile-stack"
                disabled={!hasRoute}
                onClick={makeOutAndBack}
                title="Make Out & Back"
              >
                <Repeat size={15.5} />
              </button>
              <button
                id="action-loop-btn"
                type="button"
                className="hud-btn icon-only hide-mobile-stack"
                disabled={!hasRoute}
                onClick={closeLoop}
                title="Close loop back to start"
              >
                <RotateCcw size={15.5} />
              </button>
              {onOpenLoopGenerator && (
                <button
                  id="loop-generator-btn"
                  type="button"
                  className={`hud-btn icon-only hide-mobile-stack ${loopGeneratorOpen ? 'active' : ''}`}
                  onClick={onOpenLoopGenerator}
                  aria-pressed={loopGeneratorOpen}
                  title="Generate loops (Pro)"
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
            onClick={onFitRoute}
            title="Fit route in view"
          >
            <Maximize2 size={15} />
          </button>

          {canEdit && (
            <>
              <div className="hud-h-divider hide-mobile-stack" />

              <button
                id="action-clear-btn"
                type="button"
                className="hud-btn icon-only danger hide-mobile-stack"
                disabled={!hasAny}
                onClick={clearRoute}
                title="Clear all waypoints"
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
            className="mobile-tool-popover mobile-tool-popover-left"
            onPointerDown={(e) => e.stopPropagation()}
          >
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
              <span>Fit Route</span>
            </button>
            {canEdit && (
              <>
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
                  <span>Reverse</span>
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
                  <span>Out &amp; Back</span>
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
                  <span>Close Loop</span>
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
                    <span>Generate Loops</span>
                  </button>
                )}
              </>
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
              <span>Reset North</span>
            </button>
            {canEdit && (
              <>
                <div className="hud-h-divider" style={{ width: '100%', margin: '2px 0' }} />
                <button
                  type="button"
                  className="hud-btn danger"
                  disabled={!hasAny}
                  onClick={() => {
                    clearRoute();
                    setMoreOpen(false);
                  }}
                >
                  <Trash2 size={14.5} />
                  <span>Clear Route</span>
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
            className={`hud-btn icon-only ${isLocating ? 'locating' : ''}`}
            onClick={onLocateMe}
            title="Zoom to my current location"
          >
            <LocateFixed size={15.5} />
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
        </div>

        {/* Mobile basemap popover */}
        {layersOpen && (
          <div
            className="mobile-tool-popover mobile-tool-popover-right"
            onPointerDown={(e) => e.stopPropagation()}
          >
            {(['outdoors', 'topo', 'satellite'] as BasemapId[]).map((id) => (
              <button
                key={id}
                type="button"
                className={`hud-btn ${basemap === id ? 'active' : ''}`}
                onClick={() => {
                  onChangeBasemap(id);
                  setLayersOpen(false);
                }}
              >
                <span>{id === 'outdoors' ? 'Outdoors' : id === 'topo' ? 'Topo' : 'Satellite'}</span>
              </button>
            ))}
            <div className="hud-h-divider" style={{ width: '100%', margin: '2px 0' }} />
            <button
              id="distance-markers-mobile-btn"
              type="button"
              role="switch"
              aria-checked={distanceMarkers}
              className={`hud-btn ${distanceMarkers ? 'active' : ''}`}
              onClick={onToggleDistanceMarkers}
            >
              <Milestone size={14.5} />
              <span>Distance markers</span>
            </button>
            <MapDisplayOptions layout="inline" />
          </div>
        )}

        {/* Desktop: inline basemap pill */}
        <div
          className="hud-pill hide-mobile-stack"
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
