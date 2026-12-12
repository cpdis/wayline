import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Bike,
  ChevronRight,
  Cloud,
  CreditCard,
  FileUp,
  Flame,
  Footprints,
  LogOut,
  Plus,
  Search,
  Settings,
  Sparkles,
  Timer,
} from 'lucide-react';
import type { DistanceUnit } from '../types/route';
import { DEFAULT_LIBRARY_FILTER, filterSavedRoutes, type SavedRouteSummary } from '../lib/savedRoutes';
import { formatDistance, formatElevation } from '../lib/geo';
import { formatRelativeTime } from '../lib/relativeTime';
import { openUpgrade, useBilling } from '../lib/entitlements';
import { describePlan } from '../lib/planCopy';
import { AvatarFace } from './AvatarFace';
import { RouteRowMenu } from './RouteRowMenu';
import { DUPLICATE_IS_PRO } from './RoutesModal';
import { TRACK_FILE_ACCEPT } from './TrackFileDrop';
import { setHeatmapPanelOpen } from '../lib/heatmap/store';
import { OPEN_PACE_CARD_EVENT } from './PaceCardLauncher';

/** How many routes the sheet lists before "See all". */
const RECENT_LIMIT = 5;

/** DOM id of the panel, for the menu button's aria-controls. */
export const APP_MENU_SHEET_ID = 'app-menu-sheet';

interface AppMenuSheetProps {
  open: boolean;
  onClose: () => void;
  /** Id of the menu button. The panel hangs below its pill, and clicks on it are left to it. */
  anchorId: string;
  routes: SavedRouteSummary[];
  currentRoomId: string;
  unit: DistanceUnit;
  profileName: string;
  profileColor: string;
  profileAvatar?: string;
  /** Signed-in email, or null when signed out. */
  userEmail: string | null;
  isCloudEnabled: boolean;
  authLoading: boolean;
  onSelectRoom: (roomId: string) => void;
  /** Removes a route from the saved list (the row's ⋯ menu). */
  onRemoveRoute?: (roomId: string) => void;
  onNotify?: (message: string) => void;
  /** Duplicates the open route (shown on the current row's ⋯ menu). */
  onDuplicateCurrent?: () => void;
  onCreateNewRoom: () => void;
  /** Full route library dialog (filters, folders, import, sign-in). */
  onOpenRoutes: () => void;
  onOpenSettings: () => void;
  onSignOut: () => void;
  /** Omit to hide Import (view-only rooms, hosts without billing). */
  onImportFile?: (file: File) => void;
  /** Whether the open route has a line to build a pace card from. */
  hasRoute: boolean;
}

/**
 * Side menu that drops down from the logo button: recent routes with search, then the account
 * block (settings, subscription, sign out). The full library stays in RoutesModal. The top bar
 * stays visible above the scrim, so the button shows its open state and closes the menu again.
 */
export const AppMenuSheet = memo(function AppMenuSheet({
  open,
  onClose,
  anchorId,
  routes,
  currentRoomId,
  unit,
  profileName,
  profileColor,
  profileAvatar,
  userEmail,
  isCloudEnabled,
  authLoading,
  onSelectRoom,
  onRemoveRoute,
  onNotify,
  onDuplicateCurrent,
  onCreateNewRoom,
  onOpenRoutes,
  onOpenSettings,
  onSignOut,
  onImportFile,
  hasRoute,
}: AppMenuSheetProps) {
  const billing = useBilling();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState('');
  const sheetRef = useRef<HTMLElement | null>(null);
  const [anchor, setAnchor] = useState<{ top: number; left: number } | null>(null);

  // Hang the panel just below the menu button's pill, wherever the layout puts it.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const button = document.getElementById(anchorId);
      const pill = button?.closest('.hud-pill') ?? button;
      const frame = sheetRef.current?.offsetParent;
      if (!pill || !frame) return;
      const pillRect = pill.getBoundingClientRect();
      const frameRect = frame.getBoundingClientRect();
      setAnchor({ top: pillRect.bottom - frameRect.top + 8, left: pillRect.left - frameRect.left });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open, anchorId]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    const button = document.getElementById(anchorId);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      onClose();
      button?.focus();
    };
    // The top bar sits above the scrim, so a press there has to close the menu too. A press on
    // the menu button itself is left alone: its own click toggles the menu.
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target || sheetRef.current?.contains(target) || button?.contains(target)) return;
      // A route row's ⋯ menu is portalled to <body>, outside the sheet.
      if ((target as Element).closest?.('.route-row-menu')) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointerDown, true);
    // Focus the sheet, not the search box: on phones that would pop the keyboard.
    sheetRef.current?.focus();
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open, onClose, anchorId]);

  const matches = useMemo(() => {
    const filtered = filterSavedRoutes(routes, { ...DEFAULT_LIBRARY_FILTER, query }, unit);
    return [...filtered].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
  }, [routes, query, unit]);

  if (!open) return null;

  const visible = matches.slice(0, RECENT_LIMIT);
  const plan = billing.billingAvailable && !billing.loading ? describePlan(billing) : null;
  const PRO_PREFIX = 'Wayline Pro · ';
  const planLine = !plan
    ? null
    : plan.title.startsWith(PRO_PREFIX)
      ? `${plan.title.slice(PRO_PREFIX.length)}${plan.badge === 'Active' ? '' : ` (${plan.badge})`}`
      : 'Free plan';
  const showDuplicate =
    Boolean(onDuplicateCurrent) && (!DUPLICATE_IS_PRO || billing.isPro || billing.billingAvailable);
  const duplicateLocked = DUPLICATE_IS_PRO && !billing.isPro;
  const handleDuplicate = () => {
    if (!onDuplicateCurrent) return;
    onClose();
    if (duplicateLocked) openUpgrade('route-library');
    else onDuplicateCurrent();
  };

  const then = (fn: () => void) => () => {
    onClose();
    fn();
  };

  return (
    <>
      <div className="app-menu-backdrop" aria-hidden="true" />
      <aside
        ref={sheetRef}
        id={APP_MENU_SHEET_ID}
        className="app-menu-sheet"
        role="dialog"
        aria-label="Wayline menu"
        tabIndex={-1}
        style={
          anchor
            ? { top: anchor.top, left: anchor.left, maxWidth: `calc(100vw - ${anchor.left * 2}px)` }
            : undefined
        }
      >
        <div className="app-menu-section-head">
          {/* The heading opens the full library (folders, tags, filters, sync). */}
          <button
            id="menu-library-btn"
            type="button"
            className="app-menu-head-link"
            onClick={then(onOpenRoutes)}
            title="Open the full route library"
          >
            <span>My routes{routes.length > 0 ? ` · ${routes.length}` : ''}</span>
            <ChevronRight size={14} />
          </button>
          <span className="app-menu-head-actions">
          {onImportFile && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept={TRACK_FILE_ACCEPT}
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (!file) return;
                  onClose();
                  onImportFile(file);
                }}
              />
              <button
                id="menu-import-btn"
                type="button"
                className="hud-btn"
                style={{ height: 30, padding: '0 9px', fontSize: 12.5 }}
                onClick={() => fileInputRef.current?.click()}
                title="Import a GPX, TCX or FIT file (or drop it on the map)"
              >
                <FileUp size={14} />
                <span>Import</span>
                {!billing.isPro && <span className="pro-badge">Pro</span>}
              </button>
            </>
          )}
          <button
            id="menu-new-route-btn"
            type="button"
            className="hud-btn primary"
            style={{ height: 30, padding: '0 10px', fontSize: 12.5 }}
            onClick={then(onCreateNewRoom)}
          >
            <Plus size={13.5} />
            <span>New</span>
          </button>
          </span>
        </div>

        {routes.length > RECENT_LIMIT && (
          <div className="library-search">
            <Search size={14} />
            <input
              id="menu-routes-search"
              type="search"
              className="text-input"
              placeholder="Search routes, folders, #tags"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search saved routes"
            />
          </div>
        )}

        <div className="app-menu-routes" data-testid="menu-routes-list">
          {routes.length === 0 ? (
            <div className="field-hint" style={{ padding: '6px 4px' }}>
              Routes you plan are saved here automatically.
            </div>
          ) : visible.length === 0 ? (
            <div className="field-hint" style={{ padding: '6px 4px' }}>
              No routes match “{query}”.
            </div>
          ) : (
            visible.map((r) => {
              const isCurrent = r.roomId === currentRoomId;
              return (
                <div key={r.roomId} className={`app-menu-route-row ${onRemoveRoute ? 'has-more' : ''}`}>
                  <button
                    type="button"
                    className={`app-menu-route ${isCurrent ? 'current' : ''}`}
                    aria-current={isCurrent ? 'page' : undefined}
                    onClick={then(() => {
                      if (!isCurrent) onSelectRoom(r.roomId);
                    })}
                  >
                    <span className="app-menu-route-icon">
                      {r.sport === 'bike' ? <Bike size={15} /> : <Footprints size={15} />}
                    </span>
                    <span className="app-menu-route-text">
                      <span className="app-menu-route-title">
                        <span className="app-menu-route-title-text">{r.title}</span>
                        {isCurrent && <span className="app-menu-current-badge">Current</span>}
                      </span>
                      <span className="app-menu-route-meta mono">
                        {formatDistance(r.distanceMeters, unit)} · ↗ {formatElevation(r.ascentMeters, unit)}
                        {r.updatedAt ? ` · ${formatRelativeTime(r.updatedAt)}` : ''}
                      </span>
                    </span>
                  </button>
                  {onRemoveRoute && (
                    <RouteRowMenu
                      roomId={r.roomId}
                      title={r.title}
                      onRemove={onRemoveRoute}
                      onNotify={onNotify ?? (() => {})}
                      onDuplicate={isCurrent && showDuplicate ? handleDuplicate : undefined}
                      duplicateLocked={duplicateLocked}
                    />
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Only when the list above is cut short: with five or fewer, every route is already here. */}
        {routes.length > RECENT_LIMIT && (
          <button id="menu-all-routes-btn" type="button" className="app-menu-link" onClick={then(onOpenRoutes)}>
            <span>See all {routes.length} routes</span>
            <ChevronRight size={15} />
          </button>
        )}

        {billing.billingAvailable && (
          <div className="app-menu-tools" aria-label="Tools">
            <button
              id="menu-heatmap-btn"
              type="button"
              className="app-menu-item"
              onClick={then(() => setHeatmapPanelOpen(true))}
            >
              <Flame size={15} />
              <span>Heatmap of your runs</span>
            </button>
            <button
              id="menu-pace-card-btn"
              type="button"
              className="app-menu-item"
              disabled={billing.isPro && !hasRoute}
              title={billing.isPro && !hasRoute ? 'Draw a route first' : 'Splits and stop ETAs to print or save'}
              onClick={then(() => window.dispatchEvent(new Event(OPEN_PACE_CARD_EVENT)))}
            >
              <Timer size={15} />
              <span>Race-day pace card</span>
              {!billing.isPro && <span className="pro-badge">Pro</span>}
            </button>
          </div>
        )}

        <div className="app-menu-account">
          <div className="app-menu-profile">
            <span className="app-menu-avatar" style={{ backgroundColor: profileColor }} aria-hidden="true">
              <AvatarFace name={profileName} avatar={profileAvatar} />
            </span>
            <span style={{ minWidth: 0 }}>
              <span className="app-menu-profile-name">{profileName}</span>
              <span className="field-hint app-menu-profile-sub">
                {userEmail ?? 'Routes are saved in this browser'}
                {planLine && userEmail ? ` · ${planLine}` : ''}
              </span>
            </span>
          </div>

          {isCloudEnabled && !userEmail && !authLoading && (
            <button type="button" className="app-menu-item" onClick={then(onOpenRoutes)}>
              <Cloud size={15} />
              <span>Sign in to sync across devices</span>
            </button>
          )}
          <button id="menu-settings-btn" type="button" className="app-menu-item" onClick={then(onOpenSettings)}>
            <Settings size={15} />
            <span>Settings</span>
          </button>
          {plan && userEmail && (
            <button
              id="menu-subscription-btn"
              type="button"
              className="app-menu-item"
              onClick={then(() => openUpgrade())}
            >
              {plan.action === 'manage' ? <CreditCard size={15} /> : <Sparkles size={15} />}
              <span>{plan.action === 'manage' ? 'Manage subscription' : 'Upgrade to Pro'}</span>
            </button>
          )}
          {userEmail && (
            <button id="menu-sign-out-btn" type="button" className="app-menu-item" onClick={then(onSignOut)}>
              <LogOut size={15} />
              <span>Sign out</span>
            </button>
          )}
        </div>
      </aside>
    </>
  );
});
