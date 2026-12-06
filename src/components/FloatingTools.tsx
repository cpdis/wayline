import {
  ArrowLeftRight,
  Compass,
  Layers,
  LocateFixed,
  Maximize2,
  Minus,
  Plus,
  Redo2,
  Repeat,
  RotateCcw,
  Trash2,
  Undo2,
} from 'lucide-react';
import type { ApiKeysConfig, BasemapId } from '../types/route';
import { getActiveMapProviderLabel } from '../lib/mapStyles';
import { useRoomSync } from '../sync/RoomContext';

interface FloatingToolsProps {
  basemap: BasemapId;
  onChangeBasemap: (id: BasemapId) => void;
  apiKeys: ApiKeysConfig;
  drawerExpanded: boolean;
  isLocating?: boolean;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onLocateMe: () => void;
  onResetNorth: () => void;
  onFitRoute: () => void;
}

export function FloatingTools({
  basemap,
  onChangeBasemap,
  apiKeys,
  drawerExpanded,
  isLocating = false,
  onZoomIn,
  onZoomOut,
  onLocateMe,
  onResetNorth,
  onFitRoute,
}: FloatingToolsProps) {
  const {
    waypoints,
    canUndo,
    canRedo,
    undo,
    redo,
    reverseRoute,
    makeOutAndBack,
    closeLoop,
    clearRoute,
  } = useRoomSync();

  const hasRoute = waypoints.length >= 2;
  const hasAny = waypoints.length >= 1;

  return (
    <>
      {/* Left vertical route action stack */}
      <aside className="left-tools" aria-label="Route actions">
        <div className="hud-stack">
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

          <div className="hud-h-divider" />

          <button
            id="action-reverse-btn"
            type="button"
            className="hud-btn icon-only"
            disabled={!hasRoute}
            onClick={reverseRoute}
            title="Reverse route direction"
          >
            <ArrowLeftRight size={15.5} />
          </button>
          <button
            id="action-outback-btn"
            type="button"
            className="hud-btn icon-only"
            disabled={!hasRoute}
            onClick={makeOutAndBack}
            title="Make Out & Back"
          >
            <Repeat size={15.5} />
          </button>
          <button
            id="action-loop-btn"
            type="button"
            className="hud-btn icon-only"
            disabled={!hasRoute}
            onClick={closeLoop}
            title="Close loop back to start"
          >
            <RotateCcw size={15.5} />
          </button>
          <button
            id="action-fit-btn"
            type="button"
            className="hud-btn icon-only"
            disabled={!hasAny}
            onClick={onFitRoute}
            title="Fit route in view"
          >
            <Maximize2 size={15} />
          </button>

          <div className="hud-h-divider" />

          <button
            id="action-clear-btn"
            type="button"
            className="hud-btn icon-only danger"
            disabled={!hasAny}
            onClick={clearRoute}
            title="Clear all waypoints"
          >
            <Trash2 size={15} />
          </button>
        </div>
      </aside>

      {/* Bottom-right map style & zoom controls */}
      <aside
        className={`right-map-controls ${drawerExpanded ? '' : 'drawer-collapsed'}`}
        aria-label="Map controls"
      >
        <div className="hud-stack">
          <button
            id="zoom-in-btn"
            type="button"
            className="hud-btn icon-only"
            onClick={onZoomIn}
            title="Zoom in"
          >
            <Plus size={15.5} />
          </button>
          <button
            id="zoom-out-btn"
            type="button"
            className="hud-btn icon-only"
            onClick={onZoomOut}
            title="Zoom out"
          >
            <Minus size={15.5} />
          </button>
          <div className="hud-h-divider" />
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
            className="hud-btn icon-only"
            onClick={onResetNorth}
            title="Reset north"
          >
            <Compass size={15.5} />
          </button>
        </div>

        <div
          className="hud-pill"
          title={`Basemap source: ${getActiveMapProviderLabel(basemap, apiKeys)}`}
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
        </div>
      </aside>
    </>
  );
}
