import { memo, useEffect, useState } from 'react';
import {
  Bike,
  ChevronRight,
  Download,
  Footprints,
  MessageSquarePlus,
  Minus,
  MousePointer2,
  Navigation,
  Sparkles,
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

interface TopHudProps {
  activeTool: ActiveTool;
  onChangeTool: (tool: ActiveTool) => void;
  followingId: string | number | null;
  onToggleFollow: (connectionId: string | number) => void;
  onCopyShareLink: () => void;
  /** Toast for share actions (link copied, room locked, …). */
  onNotify?: (message: string) => void;
  onOpenExport: () => void;
  /** Side menu: saved routes, settings, subscription. */
  menuOpen: boolean;
  onToggleMenu: () => void;
  isCloudSynced: boolean;
  hasWaypoints: boolean;
  isRouting: boolean;
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0];
  const second = parts[1];
  if (!first) return '?';
  if (!second) return first.slice(0, 2).toUpperCase();
  return `${first.charAt(0)}${second.charAt(0)}`.toUpperCase();
}

export const TopHud = memo(function TopHud({
  activeTool,
  onChangeTool,
  followingId,
  onToggleFollow,
  onCopyShareLink,
  onNotify,
  onOpenExport,
  menuOpen,
  onToggleMenu,
  isCloudSynced,
  hasWaypoints,
  isRouting,
}: TopHudProps) {
  const { meta, transportMode, connectionState, role } = useRoomDocument();
  // View-only: the title and sport are shown but not editable, and the drawing tools are replaced
  // by a "View only" marker. Share, export and following collaborators stay available.
  const canEdit = role === 'edit';
  const { setTitle, setSport, setDefaultMode } = useRoomActions();
  const collaborators = usePresence(selectSlowCollaborators, slowPeersEqual);

  const [draftTitle, setDraftTitle] = useState(meta.title);

  useEffect(() => {
    setDraftTitle(meta.title);
  }, [meta.title]);

  const commitTitle = () => {
    const trimmed = draftTitle.trim() || 'Untitled Course';
    setDraftTitle(trimmed);
    if (trimmed !== meta.title) setTitle(trimmed);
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
    : transportMode !== 'local' && connectionState === 'connected'
      ? 'connected'
      : 'connecting';

  const syncLabel = !isOnline
    ? 'Offline'
    : transportMode !== 'local'
      ? connectionState === 'connected'
        ? 'Connected'
        : 'Reconnecting…'
      : 'Local mode';

  return (
    <header className={`top-hud ${menuOpen ? 'menu-open' : ''}`}>
      {/* Left: menu (routes, settings), Course Name & Sport */}
      <div className="hud-pill hud-left">
        <button
          id="open-menu-btn"
          type="button"
          className="app-menu-btn"
          onClick={onToggleMenu}
          title={isCloudSynced ? 'Menu: my routes, settings · Cloud synced' : 'Menu: my routes, settings'}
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
            {isCloudSynced && <span className="brand-sync-pip" aria-hidden="true" />}
          </span>
          {/* Points right when closed; CSS turns it down while the menu is open. */}
          <ChevronRight size={14} strokeWidth={2.2} className="app-menu-btn-icon" />
        </button>

        <input
          id="course-title-input"
          className="title-input"
          value={draftTitle}
          onChange={(e) => setDraftTitle(e.target.value)}
          onBlur={commitTitle}
          readOnly={!canEdit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              commitTitle();
              (e.target as HTMLInputElement).blur();
            }
          }}
          aria-label="Course name"
          placeholder="Course name"
        />

        <div className="hud-divider hide-xs" />

        <div className="segmented hide-xs" role="group" aria-label="Sport">
          <button
            id="sport-run-btn"
            type="button"
            className={`seg-item ${meta.sport === 'run' ? 'active' : ''}`}
            onClick={() => setSport('run')}
            disabled={!canEdit}
            title="Running course"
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
            title="Cycling course"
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
                activeTool === 'draw' && meta.defaultMode === 'trail' ? 'active-accent' : ''
              }`}
              onClick={() => handleModeClick('trail')}
              title="Trail & Popular-Style: prioritizes trails, greenways & quiet streets"
            >
              <Sparkles size={13.5} />
              <span>Trail</span>
            </button>
            <button
              id="mode-direct-btn"
              type="button"
              className={`seg-item ${
                activeTool === 'draw' && meta.defaultMode === 'direct' ? 'active-accent' : ''
              }`}
              onClick={() => handleModeClick('direct')}
              title="Direct / Road: shortest path staying cleanly on roads & avoiding crosswalk zigzags"
            >
              <Navigation size={13.5} />
              <span>Direct</span>
            </button>
            <button
              id="mode-manual-btn"
              type="button"
              className={`seg-item ${
                activeTool === 'draw' && meta.defaultMode === 'manual' ? 'active-accent' : ''
              }`}
              onClick={() => handleModeClick('manual')}
              title="Manual: straight off-trail segments"
            >
              <Minus size={13.5} />
              <span>Manual</span>
            </button>
          </div>

          <div className="hud-divider" />

          <button
            id="tool-select-btn"
            type="button"
            className={`hud-btn icon-only ${activeTool === 'select' ? 'active' : ''}`}
            onClick={() => onChangeTool(activeTool === 'select' ? 'draw' : 'select')}
            title="Pan / Inspect mode (V)"
          >
            <MousePointer2 size={15} />
          </button>

          <button
            id="tool-comment-btn"
            type="button"
            className={`hud-btn ${activeTool === 'comment' ? 'active' : ''}`}
            onClick={() => onChangeTool(activeTool === 'comment' ? 'draw' : 'comment')}
            title="Drop a comment pin on the map (C)"
          >
            <MessageSquarePlus size={15} />
            <span className="hide-sm">Comment</span>
          </button>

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
        <div className="avatar-stack" title="Click a friend's avatar to follow their view">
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
                  {getInitials(c.name)}
                </span>
              ) : (
                <button
                  key={String(c.connectionId)}
                  type="button"
                  className={`avatar-chip ${isFollowing ? 'following' : ''}`}
                  style={{ backgroundColor: c.color }}
                  onClick={() => onToggleFollow(c.connectionId)}
                  title={isFollowing ? `Following ${c.name} — click to stop` : `Follow ${c.name}'s viewport`}
                >
                  {getInitials(c.name)}
                </button>
              )
            );
          })}
        </div>

        <div className="hud-divider hide-sm" />

        <span id="sync-status" className="hud-status" role="status" title={`Status: ${syncLabel}`}>
          <span className={`sync-dot ${dotClass}`} />
          <span className="hide-sm">{dotClass === 'connected' ? 'Live' : dotClass === 'offline' ? 'Offline' : 'Sync'}</span>
        </span>

        <ShareControl onCopyShareLink={onCopyShareLink} onNotify={onNotify} />

        <button
          id="export-gpx-btn"
          type="button"
          className="hud-btn primary"
          onClick={onOpenExport}
          disabled={!hasWaypoints}
          title="Export GPX for Garmin / Strava"
        >
          <Download size={14.5} />
          <span className="hide-xs">GPX</span>
        </button>
      </div>
    </header>
  );
});
