import { memo, useEffect, useState } from 'react';
import {
  Bike,
  ChevronRight,
  Download,
  Footprints,
  MessageSquarePlus,
  MousePointer2,
} from 'lucide-react';
import type { ActiveTool, RoutingMode } from '../types/route';
import {
  selectSlowCollaborators,
  slowPeersEqual,
  usePresence,
  useRoomActions,
  useRoomDocument,
} from '../sync/RoomContext';
import { ShareControl, ViewOnlyBadge } from './SharePopover';
import { APP_MENU_SHEET_ID } from './AppMenuSheet';
import { displayTitle, storedTitle } from '../lib/routeTitle';
import { AvatarFace } from './AvatarFace';

interface TopHudProps {
  activeTool: ActiveTool;
  onChangeTool: (tool: ActiveTool) => void;
  followingId: string | number | null;
  onToggleFollow: (connectionId: string | number) => void;
  onCopyShareLink: () => void;
  /** Called once any share link has been copied. */
  onShared?: () => void;
  /** Toast for share actions (link copied, room locked, …). */
  onNotify?: (message: string) => void;
  onOpenExport: () => void;
  /** Side menu: saved routes, settings, subscription. */
  menuOpen: boolean;
  onToggleMenu: () => void;
  hasWaypoints: boolean;
  /** Receives the element where VariantBar puts Alternative and Spice. */
  toolsSlotRef: (el: HTMLElement | null) => void;
  isRouting: boolean;
}

export const TopHud = memo(function TopHud({
  activeTool,
  onChangeTool,
  followingId,
  onToggleFollow,
  onCopyShareLink,
  onShared,
  onNotify,
  onOpenExport,
  menuOpen,
  onToggleMenu,
  hasWaypoints,
  toolsSlotRef,
  isRouting,
}: TopHudProps) {
  const { meta, transportMode, connectionState, role } = useRoomDocument();
  // View-only: the title and sport are shown but not editable, and the drawing tools are replaced
  // by a "View only" marker. Share, export and following collaborators stay available.
  const canEdit = role === 'edit';
  const { setTitle, setSport, setDefaultMode } = useRoomActions();
  const collaborators = usePresence(selectSlowCollaborators, slowPeersEqual);

  const [draftTitle, setDraftTitle] = useState(() => displayTitle(meta.title));

  useEffect(() => {
    setDraftTitle(displayTitle(meta.title));
  }, [meta.title]);

  const commitTitle = () => {
    const next = storedTitle(draftTitle);
    setDraftTitle(displayTitle(next));
    if (next !== meta.title) setTitle(next);
  };

  const handleModeClick = (mode: RoutingMode) => {
    setDefaultMode(mode);
    if (activeTool === 'comment') {
      onChangeTool('draw');
    }
  };

  const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine;
  const dotClass = !isOnline
    ? 'offline'
    : transportMode === 'local'
      ? 'local'
      : connectionState === 'connected'
        ? 'connected'
        : 'connecting';

  const syncLabel = !isOnline
    ? 'Offline'
    : transportMode !== 'local'
      ? connectionState === 'connected'
        ? 'Connected'
        : 'Reconnecting…'
      : 'On this device only';

  return (
    <header className={`top-hud ${menuOpen ? 'menu-open' : ''}`}>
      {/* Left: menu (routes, settings), Course Name & Sport */}
      <div className="hud-pill hud-left">
        <button
          id="open-menu-btn"
          type="button"
          className="app-menu-btn"
          onClick={onToggleMenu}
          title={dotClass === 'connected' || dotClass === 'local' ? 'Menu' : `Menu (${syncLabel})`}
          aria-label="Menu: my routes and settings"
          aria-haspopup="dialog"
          aria-expanded={menuOpen}
          aria-controls={APP_MENU_SHEET_ID}
        >
          <span className="brand-mark">
            <img
              src="/favicon.svg"
              alt=""
              width={30}
              height={30}
              className="brand-mark-img"
              aria-hidden="true"
            />
            {/* Connection problems only: amber while reconnecting, red when offline. */}
            {dotClass !== 'local' && dotClass !== 'connected' && (
              <span className={`brand-sync-pip sync-dot ${dotClass}`} aria-hidden="true" />
            )}
          </span>
          {/* Points right when closed; CSS turns it down while the menu is open. */}
          <ChevronRight size={14} strokeWidth={2.2} className="app-menu-btn-icon" />
        </button>

        <input
          id="course-title-input"
          className="title-input"
          value={draftTitle}
          title={draftTitle}
          onChange={(e) => setDraftTitle(e.target.value)}
          onBlur={commitTitle}
          readOnly={!canEdit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              commitTitle();
              (e.target as HTMLInputElement).blur();
            }
          }}
          aria-label="Route name"
          placeholder="Route name"
        />

        <div className="hud-divider hide-xs" />

        <div className="segmented hide-xs" role="group" aria-label="Sport">
          <button
            id="sport-run-btn"
            type="button"
            className={`seg-item ${meta.sport === 'run' ? 'active' : ''}`}
            onClick={() => setSport('run')}
            disabled={!canEdit}
            title="Running route"
          >
            <Footprints size={14} />
            <span className="hide-sm">Run</span>
          </button>
          <button
            id="sport-bike-btn"
            type="button"
            className={`seg-item ${meta.sport === 'bike' ? 'active' : ''}`}
            onClick={() => setSport('bike')}
            disabled={!canEdit}
            title="Cycling route"
          >
            <Bike size={14} />
            <span className="hide-sm">Bike</span>
          </button>
        </div>
      </div>

      {/* Center: Routing Modes + Interaction Tools (desktop/tablet; consolidated on mobile) */}
      {canEdit ? (
        <nav className="hud-pill hud-center hide-xs" aria-label="Route tools">
          <div className="segmented" role="group" aria-label="Routing mode">
            <button
              id="mode-trail-btn"
              type="button"
              className={`seg-item ${
                activeTool === 'draw' && meta.defaultMode === 'trail' ? 'active' : ''
              }`}
              onClick={() => handleModeClick('trail')}
              title="Follows trails, paths and quiet streets"
            >
              <span>Trail</span>
            </button>
            <button
              id="mode-direct-btn"
              type="button"
              className={`seg-item ${
                activeTool === 'draw' && meta.defaultMode === 'direct' ? 'active' : ''
              }`}
              onClick={() => handleModeClick('direct')}
              title="Shortest way along roads"
            >
              <span>Direct</span>
            </button>
            <button
              id="mode-manual-btn"
              type="button"
              className={`seg-item ${
                activeTool === 'draw' && meta.defaultMode === 'manual' ? 'active' : ''
              }`}
              onClick={() => handleModeClick('manual')}
              title="Straight lines between points"
            >
              <span>Manual</span>
            </button>
          </div>

          <div className="hud-divider" />

          <button
            id="tool-select-btn"
            type="button"
            className={`hud-btn icon-only ${activeTool === 'select' ? 'active' : ''}`}
            onClick={() => onChangeTool(activeTool === 'select' ? 'draw' : 'select')}
            title="Move the map without adding points (V)"
          >
            <MousePointer2 size={15} />
          </button>

          <button
            id="tool-comment-btn"
            type="button"
            className={`hud-btn ${activeTool === 'comment' ? 'active' : ''}`}
            onClick={() => onChangeTool(activeTool === 'comment' ? 'draw' : 'comment')}
            title="Add a comment to the map (C)"
            aria-label="Comment"
          >
            <MessageSquarePlus size={15} />
            <span className="hide-tight">Comment</span>
          </button>

          <span ref={toolsSlotRef} className="route-tools-slot" />

          {isRouting && (
            <div
              style={{
                width: 16,
                height: 16,
                margin: '0 6px 0 2px',
                borderWidth: 2,
              }}
              className="spinner"
              title="Calculating route…"
            />
          )}
        </nav>
      ) : (
        <div className="hud-pill hud-center hide-xs" id="view-only-indicator">
          <ViewOnlyBadge />
        </div>
      )}

      {/* Right: Collaborators, Share, Export, Settings */}
      <div className="hud-pill hud-right">
        <div className="avatar-stack" title="People on this route">
          {collaborators.map((c) => {
            const isFollowing = !c.isSelf && followingId === c.connectionId;
            return (
              c.isSelf ? (
                <span
                  key={String(c.connectionId)}
                  className="avatar-chip self"
                  style={{ backgroundColor: c.color }}
                  title={`${c.name} (you)`}
                >
                  <AvatarFace name={c.name} avatar={c.avatar} />
                </span>
              ) : (
                <button
                  key={String(c.connectionId)}
                  type="button"
                  className={`avatar-chip ${isFollowing ? 'following' : ''}`}
                  style={{ backgroundColor: c.color }}
                  onClick={() => onToggleFollow(c.connectionId)}
                  title={isFollowing ? `Stop following ${c.name}` : `Follow ${c.name}`}
                >
                  <AvatarFace name={c.name} avatar={c.avatar} />
                </button>
              )
            );
          })}
        </div>

        <span id="sync-status" className="visually-hidden" role="status">
          {syncLabel}
        </span>

        <ShareControl onCopyShareLink={onCopyShareLink} onNotify={onNotify} onShared={onShared} />

        <button
          id="export-gpx-btn"
          type="button"
          className="hud-btn primary"
          onClick={onOpenExport}
          disabled={!hasWaypoints}
          title="Export route"
        >
          <Download size={14.5} />
          <span className="hide-xs">Export</span>
        </button>
      </div>
    </header>
  );
});
