import {
  Component,
  Suspense,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useViewLinkAliases } from './lib/useViewLinkAliases';
import { dismissOpenRoute, isDismissedOpenRoute, routeFingerprint } from './lib/dismissedOpenRoute';
import { hasPendingDuplicate, queueDuplicateOnOpen, takePendingDuplicate } from './lib/pendingDuplicate';
import { AlertTriangle, Eye, Pencil, Route, Watch, X } from 'lucide-react';
import { RoomLoadingScreen } from './components/RoomLoadingScreen';
import type {
  ActiveTool,
  ApiKeysConfig,
  BasemapId,
  DistanceUnit,
  FlatSpeeds,
  RouteSegment,
  UserProfile,
} from './types/route';
import {
  generateRoomId,
  hasStoredUserProfile,
  loadApiKeys,
  loadDistanceMarkersEnabled,
  loadDistanceUnit,
  loadFlatSpeeds,
  loadOnboardingState,
  loadUserProfile,
  type OnboardingState,
  resolveRoomIdFromUrl,
  saveDistanceMarkersEnabled,
  saveDistanceUnit,
  saveFlatSpeeds,
  saveOnboardingState,
  saveUserProfile,
} from './lib/config';
import { RouteEngine, type RoutingFailure, type VariantInput } from './lib/routeEngine';
import { getBasemapChromeColor } from './lib/mapStyles';
import { setBrowserChromeColor, useTheme } from './lib/theme';
import {
  getLastOpenedRoomId,
  isSavedOnThisDevice,
  setLastOpenedRoomId,
  useSavedRoutes,
} from './lib/savedRoutes';
import { queueRoomSeed } from './lib/roomSeed';
import { RoomSeedApplier } from './components/RoomSeedApplier';
import { TrackDropOverlay, useTrackFileDrop } from './components/TrackFileDrop';
import { useAvatarService, withAccountAvatar } from './lib/avatar';
import { applyAccountProfile, fetchAccountProfile, saveAccountProfile } from './lib/accountProfile';
import { useBilling } from './lib/entitlements';
import type { ImportDoneInfo } from './components/ImportRouteDialog';
import {
  buildRoutePreviewPayload,
  fingerprintPreviewPayload,
  publishRoutePreview,
} from './lib/routePreview';
import {
  consumeReopenModal,
  isChunkLoadError,
  lazyWithReload,
} from './lib/lazyWithReload';
import {
  MAIN_ROUTE_COLOR,
  MAIN_VARIANT_ID,
  selectSlowOthers,
  slowPeersEqual,
  usePresence,
  useRoomActions,
  useRoomDocument,
} from './sync/RoomContext';
import { ROUTE_LOCKED_EVENT } from './sync/routeLock';
import { loadRoomAccess } from './sync/cloudflare/roomAccess';
import {
  VIEW_FIRST_BLOCKED_EVENT,
  hasEditedThisLoad,
  setEditedThisLoad,
  shouldOpenViewFirst,
} from './lib/viewFirst';
import { type Arrival, countFirstRoute, countSecondPerson, countVisit } from './lib/visitCounter';
import { loadVisits, ownerKeyFromUrl } from './lib/ownerVisits';
import type { VisitCounts } from '../shared/visits';
import { LocalRoomShell } from './sync/LocalAdapter';
import { TopHud } from './components/TopHud';
import { AppMenuSheet } from './components/AppMenuSheet';
import { VariantBar } from './components/VariantBar';
import { FloatingTools } from './components/FloatingTools';
import { routeShapeFromSegments } from './lib/routeShape';
import { ElevationDrawer, type ComparisonVariantSeries } from './components/ElevationDrawer';
import { BillingHost } from './components/BillingHost';
import { HeatmapHost } from './components/HeatmapHost';
import { CoachmarkPopover } from './components/CoachmarkPopover';
import { whenNoMenu } from './lib/openMenu';
import { displayTitle, UNTITLED_STORED } from './lib/routeTitle';
import { useLiveLocation } from './lib/useLiveLocation';
import {
  MapCanvas,
  type BackgroundVariantOverlay,
  type MapCanvasHandle,
} from './components/MapCanvas';

// Code-split modals and secondary pages with stale-deploy auto-recovery
const SetupModal = lazyWithReload(
  () => import('./components/SetupModal').then((m) => ({ default: m.SetupModal })),
  'setup'
);
const ExportModal = lazyWithReload(
  () => import('./components/ExportModal').then((m) => ({ default: m.ExportModal })),
  'export'
);
const RoutesModal = lazyWithReload(
  () => import('./components/RoutesModal').then((m) => ({ default: m.RoutesModal })),
  'routes'
);
const ImportRouteDialog = lazyWithReload(() =>
  import('./components/ImportRouteDialog').then((m) => ({ default: m.ImportRouteDialog }))
);
const HistoryPanel = lazyWithReload(() =>
  import('./components/HistoryPanel').then((m) => ({ default: m.HistoryPanel }))
);
const LoopGeneratorPanel = lazyWithReload(() =>
  import('./components/LoopGeneratorPanel').then((m) => ({ default: m.LoopGeneratorPanel }))
);
const PrivacyPage = lazyWithReload(() =>
  import('./components/PrivacyPage').then((m) => ({ default: m.PrivacyPage }))
);
const TermsPage = lazyWithReload(() =>
  import('./components/TermsPage').then((m) => ({ default: m.TermsPage }))
);

// Realtime transport is chosen at build time: Cloudflare builds set VITE_SYNC_TRANSPORT=cloudflare,
// every other build (Vercel) keeps Liveblocks. The comparison is inlined in each ternary so the
// bundler drops the unused adapter (and its Liveblocks / Yjs dependency) from the build entirely.
const CloudflareRoomShell =
  import.meta.env.VITE_SYNC_TRANSPORT === 'cloudflare'
    ? lazyWithReload(() =>
        import('./sync/CloudflareAdapter').then((m) => ({ default: m.CloudflareRoomShell }))
      )
    : null;
const LiveblocksRoomShell =
  import.meta.env.VITE_SYNC_TRANSPORT === 'cloudflare'
    ? null
    : lazyWithReload(() =>
        import('./sync/LiveblocksAdapter').then((m) => ({ default: m.LiveblocksRoomShell }))
      );

const VisitsPage = lazyWithReload(() =>
  import('./components/VisitsPage').then((m) => ({ default: m.VisitsPage }))
);

const EMPTY_SEGMENTS: RouteSegment[] = [];

interface ErrorBoundaryState {
  error: Error | null;
}

class SyncErrorBoundary extends Component<
  { onResetToLocal: () => void; children: ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  render() {
    if (this.state.error) {
      const chunkErr = isChunkLoadError(this.state.error);
      return (
        <div className="loading-screen">
          <div className="loading-card" style={{ flexDirection: 'column', alignItems: 'flex-start', maxWidth: 420 }}>
            <div className="loading-title">
              {chunkErr ? 'Wayline was just updated' : 'Could not connect to this route'}
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--ink-600)', lineHeight: 1.5 }}>
              {chunkErr
                ? 'A newer version of Wayline is live. Reload to continue with your route intact.'
                : this.state.error.message || 'Please try again in a moment.'}
            </div>
            <button
              type="button"
              className="hud-btn primary"
              onClick={() => {
                if (chunkErr) {
                  window.location.reload();
                  return;
                }
                this.setState({ error: null });
                this.props.onResetToLocal();
              }}
            >
              {chunkErr ? 'Reload page' : 'Continue on this device only'}
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

class ModalErrorBoundary extends Component<
  { onRecover: (message: string) => void; children: ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error) {
    this.setState({ error: null });
    this.props.onRecover(
      isChunkLoadError(error)
        ? 'Wayline was updated or is offline. Reload the page to open this.'
        : 'Could not open that. Please try again.'
    );
  }

  render() {
    if (this.state.error) return null;
    return this.props.children;
  }
}

function RouteStudioWorkspace({
  roomId,
  profile,
  apiKeys,
  onSaveProfile,
  onboarding,
  onUpdateOnboarding,
  theme,
  savedRoutes,
  onSelectRoom,
  onCreateNewRoom,
}: {
  roomId: string;
  profile: UserProfile;
  apiKeys: ApiKeysConfig;
  onSaveProfile: (profile: UserProfile) => void;
  onboarding: OnboardingState;
  onUpdateOnboarding: (patch: Partial<OnboardingState>) => void;
  theme: ReturnType<typeof useTheme>;
  savedRoutes: ReturnType<typeof useSavedRoutes>;
  onSelectRoom: (nextRoomId: string) => void;
  onCreateNewRoom: () => void;
}) {
  const {
    meta,
    waypoints,
    mainWaypoints,
    variants,
    activeVariantId,
    activeVariant,
    comments,
    sharedSegments,
    transportMode,
    role,
    isOwner,
  } = useRoomDocument();
  const { updatePresence, cacheSegments, undo, redo, keepRouteSection } = useRoomActions();
  // VIEW-ONLY HOOK: when the room context gains `role: 'edit' | 'view'`, set this to
  // `role === 'edit'`. It hides Import + Duplicate in My Routes and disables file drop.
  const canEditRoom = role === 'edit';
  // Import is Pro: where this host has no billing it could never be used, so it is not offered.
  const { billingAvailable } = useBilling();
  const canImport = canEditRoom && billingAvailable;
  const slowOthers = usePresence(selectSlowOthers, slowPeersEqual);

  const mapRef = useRef<MapCanvasHandle | null>(null);

  const [activeTool, setActiveTool] = useState<ActiveTool>('draw');
  // View-first on touch (see lib/viewFirst.ts): decided once, when the synced room first renders.
  const [viewFirstApplies] = useState(() =>
    shouldOpenViewFirst({
      coarsePointer:
        typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches),
      canEdit: canEditRoom,
      routeLocked: meta.routeLocked,
      hasRoute:
        mainWaypoints.length > 0 || variants.some((v) => v.waypoints.length > 0),
      createdHere: Boolean(roomId && loadRoomAccess(roomId).creatorSecret),
      isOwner,
      editedThisLoad: Boolean(roomId && hasEditedThisLoad(roomId)),
    })
  );
  // The visit counter (lib/visitCounter.ts): how this route looked when it opened here.
  const [openedAs] = useState(() => ({
    empty: mainWaypoints.length < 2 && variants.length === 0,
    joined:
      mainWaypoints.length > 0 &&
      !isOwner &&
      !loadRoomAccess(roomId).creatorSecret &&
      !savedRoutes.routes.some((r) => r.roomId === roomId),
  }));
  useEffect(() => {
    if (openedAs.joined) countSecondPerson(roomId);
  }, [openedAs, roomId]);
  const hasDrawnRoute = mainWaypoints.length >= 2;
  useEffect(() => {
    // Only in a route this browser started: a friend's points are the friend's.
    if (openedAs.empty && hasDrawnRoute && loadRoomAccess(roomId).creatorSecret) countFirstRoute();
  }, [openedAs, hasDrawnRoute, roomId]);
  const [viewing, setViewing] = useState(viewFirstApplies);
  const [editNudge, setEditNudge] = useState(false);
  // Only someone who can edit has anything to unlock; a view-only role keeps its own badge.
  const viewFirstActive = viewing && canEditRoom;
  const [basemap, setBasemap] = useState<BasemapId>('outdoors');
  const [toolsSlot, setToolsSlot] = useState<HTMLElement | null>(null);
  const [unit, setUnit] = useState<DistanceUnit>(() => loadDistanceUnit());
  const [flatSpeeds, setFlatSpeeds] = useState<FlatSpeeds>(() => loadFlatSpeeds());
  const [distanceMarkers, setDistanceMarkers] = useState(() => loadDistanceMarkersEnabled());
  const handleToggleDistanceMarkers = useCallback(() => {
    setDistanceMarkers((prev) => {
      saveDistanceMarkersEnabled(!prev);
      return !prev;
    });
  }, []);
  const [drawerExpanded, setDrawerExpanded] = useState(
    () => (typeof window !== 'undefined' ? window.innerWidth > 600 : true)
  );
  const [followingId, setFollowingId] = useState<string | number | null>(null);
  const [initialGarminReturn] = useState(() => {
    if (typeof window === 'undefined') {
      return { hasParam: false, openExport: false, toast: null as string | null };
    }
    const url = new URL(window.location.href);
    const garminParam = url.searchParams.get('garmin');
    if (!garminParam) {
      return { hasParam: false, openExport: false, toast: null as string | null };
    }
    const reason = url.searchParams.get('garmin_reason');
    if (garminParam === 'connected') {
      return {
        hasParam: true,
        openExport: true,
        toast: 'Garmin connected.',
      };
    }
    if (garminParam === 'no_permission') {
      return {
        hasParam: true,
        openExport: true,
        toast: 'Garmin connected, but the Course Import permission is off.',
      };
    }
    if (garminParam === 'denied') {
      return {
        hasParam: true,
        openExport: false,
        toast: 'Garmin was not connected.',
      };
    }
    const detail =
      reason === 'invalid_state'
        ? 'That took too long. Connect Garmin again.'
        : reason === 'not_configured'
          ? 'Garmin is not available here.'
          : 'Could not connect Garmin. Please try again.';
    return { hasParam: true, openExport: false, toast: detail };
  });

  const [reopenModal] = useState(() => consumeReopenModal());
  const [setupOpen, setSetupOpen] = useState(() => reopenModal === 'setup');
  /** Settings cut down to name and colour, asked the first time someone shares or comments. */
  const [setupNameOnly, setSetupNameOnly] = useState(false);
  const [exportOpen, setExportOpen] = useState(
    () => initialGarminReturn.openExport || reopenModal === 'export'
  );
  const [routesOpen, setRoutesOpen] = useState(() => reopenModal === 'routes');
  const [menuOpen, setMenuOpen] = useState(false);
  const [activeHint, setActiveHint] = useState<'edit' | 'routes' | 'export' | null>(null);
  const [toast, setToast] = useState<string | null>(() => initialGarminReturn.toast);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importGhost, setImportGhost] = useState<{
    coords: [number, number][];
    label: string | null;
  } | null>(null);

  const [segmentsByVariantId, setSegmentsByVariantId] = useState<Record<string, RouteSegment[]>>(
    {}
  );
  const routingByVariantRef = useRef<Record<string, boolean>>({});
  const routingFailureByVariantRef = useRef<Record<string, RoutingFailure>>({});
  const [routingFailure, setRoutingFailure] = useState<RoutingFailure>(null);
  const [isRouting, setIsRouting] = useState(false);

  const showToast = useCallback((message: string) => {
    setToast(message);
  }, []);

  // Strip ?garmin= OAuth callback query params from the URL once processed
  useEffect(() => {
    if (!initialGarminReturn.hasParam || typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (!url.searchParams.has('garmin') && !url.searchParams.has('garmin_reason')) return;
    url.searchParams.delete('garmin');
    url.searchParams.delete('garmin_reason');
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
  }, [initialGarminReturn.hasParam]);

  // Automatically keep the active route saved in local & cloud "My Routes" once edited
  const mainSegments = segmentsByVariantId[MAIN_VARIANT_ID] ?? EMPTY_SEGMENTS;
  const mainDistanceMeters = useMemo(
    () => mainSegments.reduce((acc, s) => acc + s.distanceMeters, 0),
    [mainSegments]
  );
  const mainAscentMeters = useMemo(
    () => mainSegments.reduce((acc, s) => acc + (s.elevationPending ? 0 : s.ascentMeters), 0),
    [mainSegments]
  );
  const mainShape = useMemo(() => routeShapeFromSegments(mainSegments), [mainSegments]);
  const upsertSavedRoute = savedRoutes.upsertRoute;
  const savedRouteScope = savedRoutes.user?.id ?? null;

  // A view link whose editable room is already listed shows once, as that room.
  const viewAliasMap = useViewLinkAliases(
    savedRoutes.routes,
    roomId,
    meta.title,
    import.meta.env.VITE_SYNC_TRANSPORT === 'cloudflare'
  );
  const listedRoomId = viewAliasMap.get(roomId) ?? roomId;
  const removeSavedRoute = savedRoutes.removeRoute;
  const listedRoutes = useMemo(
    () => savedRoutes.routes.filter((r) => !viewAliasMap.has(r.roomId)),
    [savedRoutes.routes, viewAliasMap]
  );
  // Drop the redundant view-link rows for good (other devices then don't show them either).
  useEffect(() => {
    for (const r of savedRoutes.routes) if (viewAliasMap.has(r.roomId)) removeSavedRoute(r.roomId);
  }, [savedRoutes.routes, viewAliasMap, removeSavedRoute]);

  const currentFingerprint = routeFingerprint({
    title: meta.title,
    sport: meta.sport,
    waypointCount: mainWaypoints.length,
    distanceMeters: mainDistanceMeters,
  });
  const handleRemoveRoute = useCallback(
    (target: string) => {
      // Removing the open route (or the room its view link opens) keeps it out of the list until edited.
      if (target === roomId || target === listedRoomId) dismissOpenRoute(roomId, currentFingerprint);
      removeSavedRoute(target);
    },
    [roomId, listedRoomId, currentFingerprint, removeSavedRoute]
  );

  useEffect(() => {
    if (!roomId) return;
    if (viewAliasMap.has(roomId)) return;
    const hasCustomTitle =
      meta.title.trim().length > 0 && meta.title.trim() !== UNTITLED_STORED;
    if (mainWaypoints.length === 0 && !hasCustomTitle) return;

    const timer = window.setTimeout(() => {
      if (
        isDismissedOpenRoute(
          roomId,
          routeFingerprint({
            title: meta.title,
            sport: meta.sport,
            waypointCount: mainWaypoints.length,
            distanceMeters: mainDistanceMeters,
          })
        )
      ) {
        return;
      }
      upsertSavedRoute({
        roomId,
        title: meta.title,
        sport: meta.sport,
        distanceMeters: mainDistanceMeters,
        ascentMeters: mainAscentMeters,
        waypointCount: mainWaypoints.length,
        // Keep the stored line while segments are still loading; clear it once the route is emptied.
        shape: mainWaypoints.length < 2 ? null : (mainShape ?? undefined),
      });
    }, 650);

    return () => window.clearTimeout(timer);
  }, [
    roomId,
    meta.title,
    meta.sport,
    mainDistanceMeters,
    mainAscentMeters,
    mainWaypoints.length,
    mainShape,
    upsertSavedRoute,
    viewAliasMap,
    // Signing in switches to the account's list, which may not hold this room yet (or may have
    // dropped it), so the open route is saved again into whichever list is now showing.
    // oxlint-disable-next-line react/exhaustive-effect-dependencies
    savedRouteScope,
  ]);

  // Enable edge-to-edge full-bleed map mode on mobile Safari (status bar + bottom Liquid Glass bar)
  useEffect(() => {
    const html = document.documentElement;
    html.classList.add('map-mode');

    // On phones the page is scrolled down by --safari-scroll-offset so the map runs under the
    // status bar. Anything that scrolls the page back (iOS scrolling a focused field into view,
    // a zoom reset, back/forward cache) left the top bar 64px low and a plain strip under the
    // status bar, so the offset is put back whenever it drifts.
    const isTextField = (el: Element | null) =>
      !!el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
    const syncSafariRunway = () => {
      if (!window.matchMedia('(max-width: 900px)').matches) return;
      if (isTextField(document.activeElement)) return;
      const offset =
        Number.parseFloat(getComputedStyle(html).getPropertyValue('--safari-scroll-offset')) || 0;
      if (offset > 0 && Math.abs(window.scrollY - offset) > 1) {
        window.scrollTo({ top: offset, left: 0, behavior: 'instant' });
      }
    };
    let pending = 0;
    const scheduleSync = () => {
      if (pending) return;
      pending = window.requestAnimationFrame(() => {
        pending = 0;
        syncSafariRunway();
      });
    };
    let blurTimer = 0;
    const onFocusOut = () => {
      window.clearTimeout(blurTimer);
      blurTimer = window.setTimeout(scheduleSync, 350);
    };

    const rafId = window.requestAnimationFrame(() => {
      window.dispatchEvent(new Event('resize'));
      syncSafariRunway();
    });
    const vv = window.visualViewport;
    window.addEventListener('orientationchange', scheduleSync);
    window.addEventListener('scroll', scheduleSync, { passive: true });
    window.addEventListener('pageshow', scheduleSync);
    document.addEventListener('focusout', onFocusOut);
    vv?.addEventListener('resize', scheduleSync);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.cancelAnimationFrame(pending);
      window.clearTimeout(blurTimer);
      window.removeEventListener('orientationchange', scheduleSync);
      window.removeEventListener('scroll', scheduleSync);
      window.removeEventListener('pageshow', scheduleSync);
      document.removeEventListener('focusout', onFocusOut);
      vv?.removeEventListener('resize', scheduleSync);
      html.classList.remove('map-mode');
    };
  }, []);

  // Let the mobile status bar and browser chrome inherit the active basemap's color
  useEffect(() => {
    setBrowserChromeColor(getBasemapChromeColor(basemap, theme.isDark));
  }, [basemap, theme.isDark]);

  // Keep desktop bottom-left (i) attribution neatly next to the Liveblocks badge,
  // and slide it smoothly into the corner if the user closes the badge (or in Local mode).
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    let badgeObserver: MutationObserver | null = null;
    let observedBadge: HTMLElement | null = null;

    const syncBadgeOffset = () => {
      const badge = document.getElementById('liveblocks-badge');
      if (badge && badge !== observedBadge) {
        badgeObserver?.disconnect();
        observedBadge = badge;
        badgeObserver = new MutationObserver(syncBadgeOffset);
        badgeObserver.observe(badge, { attributes: true, attributeFilter: ['style', 'class'] });
      }
      if (!badge) {
        root.style.setProperty('--liveblocks-badge-offset', '0px');
        return;
      }
      const cs = window.getComputedStyle(badge);
      const rect = badge.getBoundingClientRect();
      const visible = cs.display !== 'none' && cs.visibility !== 'hidden' && rect.width > 0;
      root.style.setProperty(
        '--liveblocks-badge-offset',
        visible ? `${Math.ceil(rect.width) + 8}px` : '0px'
      );
    };

    syncBadgeOffset();
    const rafId = window.requestAnimationFrame(syncBadgeOffset);
    const bodyObserver = new MutationObserver(syncBadgeOffset);
    bodyObserver.observe(document.body, { childList: true });
    window.addEventListener('resize', syncBadgeOffset);

    return () => {
      window.cancelAnimationFrame(rafId);
      bodyObserver.disconnect();
      badgeObserver?.disconnect();
      window.removeEventListener('resize', syncBadgeOffset);
      root.style.removeProperty('--liveblocks-badge-offset');
    };
  }, []);

  // Route lock: explain refused edits, and announce a lock or unlock (yours or someone else's).
  useEffect(() => {
    const onBlocked = () => showToast('This route is locked. Tap the lock to edit.');
    window.addEventListener(ROUTE_LOCKED_EVENT, onBlocked);
    return () => window.removeEventListener(ROUTE_LOCKED_EVENT, onBlocked);
  }, [showToast]);
  const prevRouteLockedRef = useRef(meta.routeLocked);
  useEffect(() => {
    if (prevRouteLockedRef.current === meta.routeLocked) return;
    prevRouteLockedRef.current = meta.routeLocked;
    showToast(meta.routeLocked ? 'Route locked for everyone' : 'Route unlocked');
  }, [meta.routeLocked, showToast]);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(t);
  }, [toast]);

  // Keep active tool synced in presence
  const handleToolChange = useCallback(
    (tool: ActiveTool) => {
      setActiveTool(tool);
      updatePresence({ activeTool: tool });
    },
    [updatePresence]
  );

  // View-first: Edit unlocks the route on this device until the page reloads; Done looks again.
  const handleStartEditing = useCallback(
    (tool: ActiveTool = 'draw') => {
      setViewing(false);
      setEditNudge(false);
      if (roomId) setEditedThisLoad(roomId, true);
      setActiveHint((prev) => (prev === 'edit' ? null : prev));
      if (!onboarding.viewFirstHintDismissed) onUpdateOnboarding({ viewFirstHintDismissed: true });
      handleToolChange(tool);
    },
    [roomId, onboarding.viewFirstHintDismissed, onUpdateOnboarding, handleToolChange]
  );
  const handleStopEditing = useCallback(() => {
    setViewing(true);
    if (roomId) setEditedThisLoad(roomId, false);
    handleToolChange('draw');
  }, [roomId, handleToolChange]);
  // Picking a tool or routing mode in the toolbars is a clear wish to edit: it ends view-first.
  const handleToolbarToolChange = useCallback(
    (tool: ActiveTool) => {
      if (viewFirstActive && tool !== 'select') handleStartEditing(tool);
      else handleToolChange(tool);
    },
    [viewFirstActive, handleStartEditing, handleToolChange]
  );
  const viewFirstBar = useMemo(
    () =>
      viewFirstApplies && canEditRoom
        ? {
            viewing: viewFirstActive,
            nudge: editNudge,
            onEdit: () => handleStartEditing(),
            onDone: handleStopEditing,
          }
        : null,
    [viewFirstApplies, canEditRoom, viewFirstActive, editNudge, handleStartEditing, handleStopEditing]
  );
  useEffect(() => {
    let nudgeTimer = 0;
    const onBlocked = () => {
      showToast('Tap Edit to change the route.');
      setEditNudge(true);
      window.clearTimeout(nudgeTimer);
      nudgeTimer = window.setTimeout(() => setEditNudge(false), 1600);
    };
    window.addEventListener(VIEW_FIRST_BLOCKED_EVENT, onBlocked);
    return () => {
      window.removeEventListener(VIEW_FIRST_BLOCKED_EVENT, onBlocked);
      window.clearTimeout(nudgeTimer);
    };
  }, [showToast]);

  // Keyboard shortcuts (Figma & Strava inspired)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }

      if (e.key.toLowerCase() === 'c') {
        e.preventDefault();
        handleToolChange(activeTool === 'comment' ? 'draw' : 'comment');
      } else if (e.key.toLowerCase() === 'v') {
        e.preventDefault();
        handleToolChange('select');
      } else if (e.key.toLowerCase() === 'p' || e.key === 'Escape') {
        handleToolChange('draw');
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTool, handleToolChange, undo, redo]);

  // Derive active follow target without cascading setState-in-effect when a followed peer disconnects
  const followedPeer = useMemo(
    () => (followingId !== null ? slowOthers.find((o) => o.connectionId === followingId) ?? null : null),
    [slowOthers, followingId]
  );
  const activeFollowingId = followedPeer ? followedPeer.connectionId : null;

  // RouteEngine orchestrator (Phase 1e): decoupled per-variant routing with debounce, smart abort & stale display
  const engineRef = useRef<RouteEngine | null>(null);
  const cacheSegmentsRef = useRef(cacheSegments);
  const apiKeysRef = useRef(apiKeys);
  const metaTitleRef = useRef(meta.title);
  const transportModeRef = useRef(transportMode);

  useEffect(() => {
    cacheSegmentsRef.current = cacheSegments;
    apiKeysRef.current = apiKeys;
    metaTitleRef.current = meta.title;
    transportModeRef.current = transportMode;
  });

  useEffect(() => {
    const routingFlags = routingByVariantRef.current;
    const engine = new RouteEngine({
      keys: apiKeysRef.current,
      onSegments: (variantId, nextSegments, routing, failure = null) => {
        routingFlags[variantId] = routing;
        const anyRouting = Object.values(routingFlags).some(Boolean);
        setIsRouting((prev) => (prev === anyRouting ? prev : anyRouting));
        const failures = routingFailureByVariantRef.current;
        failures[variantId] = failure;
        const all = Object.values(failures);
        const worst: RoutingFailure = all.includes('service')
          ? 'service'
          : all.includes('unroutable')
            ? 'unroutable'
            : null;
        setRoutingFailure((prev) => (prev === worst ? prev : worst));
        setSegmentsByVariantId((prev) => {
          if (prev[variantId] === nextSegments) return prev;
          return { ...prev, [variantId]: nextSegments };
        });
      },
      onComputed: (computedSegments, activeKeys) => {
        cacheSegmentsRef.current(computedSegments, activeKeys);
      },
    });
    engineRef.current = engine;
    return () => {
      engine.dispose();
      engineRef.current = null;
      routingByVariantRef.current = {};
      routingFailureByVariantRef.current = {};
    };
  }, []);

  useEffect(() => {
    engineRef.current?.setApiKeys(apiKeys);
  }, [apiKeys]);

  const variantInputs: VariantInput[] = useMemo(
    () => [
      {
        id: MAIN_VARIANT_ID,
        waypoints: mainWaypoints,
        prefs: { preferLaneways: meta.preferLaneways, preferRoads: meta.preferRoads },
      },
      ...variants.map((v) => ({
        id: v.id,
        waypoints: v.waypoints,
        prefs: {
          preferLaneways: v.preferLaneways ?? meta.preferLaneways,
          preferRoads: v.preferRoads ?? meta.preferRoads,
          preferHills: v.preferHills,
        },
      })),
    ],
    [mainWaypoints, variants, meta.preferLaneways, meta.preferRoads]
  );

  useEffect(() => {
    engineRef.current?.setInputs(meta.sport, variantInputs, sharedSegments);
  }, [meta.sport, variantInputs, sharedSegments]);

  const activeSegments = segmentsByVariantId[activeVariantId] ?? EMPTY_SEGMENTS;
  const drawerOpen = drawerExpanded && waypoints.length >= 2;
  const coarsePointer =
    typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches);
  const tapVerb = coarsePointer ? 'Tap' : 'Click';
  // Legs the router could not snap (no path found) come back as straight lines. Spot them by
  // comparing each leg with the mode its end waypoint asked for, so the user is told.
  const hasStraightFallback = useMemo(() => {
    const byId = new Map(waypoints.map((w) => [w.id, w]));
    return activeSegments.some(
      (s) =>
        s.provider === 'manual' &&
        !s.elevationPending &&
        !s.key.startsWith('pending:') &&
        (byId.get(s.toId)?.modeFromPrev ?? 'manual') !== 'manual'
    );
  }, [activeSegments, waypoints]);
  const shownRoutingFailure: RoutingFailure = routingFailure ?? (hasStraightFallback ? 'unroutable' : null);
  const activeColor = activeVariant ? activeVariant.color : MAIN_ROUTE_COLOR;

  // Build background route overlays for inactive variants (hidden when Chaos Mode focuses Main)
  const inactiveVariants: BackgroundVariantOverlay[] = useMemo(() => {
    if (meta.chaosMode) return [];
    const list: BackgroundVariantOverlay[] = [];
    if (activeVariantId !== MAIN_VARIANT_ID && mainWaypoints.length >= 2) {
      list.push({
        id: MAIN_VARIANT_ID,
        name: 'Main',
        color: MAIN_ROUTE_COLOR,
        segments: segmentsByVariantId[MAIN_VARIANT_ID] ?? EMPTY_SEGMENTS,
        waypoints: mainWaypoints,
      });
    }
    for (const v of variants) {
      if (v.id === activeVariantId) continue;
      if (v.waypoints.length < 2) continue;
      list.push({
        id: v.id,
        name: v.name,
        color: v.color,
        segments: segmentsByVariantId[v.id] ?? EMPTY_SEGMENTS,
        waypoints: v.waypoints,
      });
    }
    return list;
  }, [meta.chaosMode, activeVariantId, mainWaypoints, variants, segmentsByVariantId]);

  const comparisonSeries: ComparisonVariantSeries[] = useMemo(
    () =>
      inactiveVariants
        .filter((v) => v.segments.length > 0)
        .map((v) => ({
          id: v.id,
          name: v.name,
          color: v.color,
          segments: v.segments,
        })),
    [inactiveVariants]
  );

  const exportMeta = useMemo(
    () =>
      activeVariant
        ? { ...meta, title: `${displayTitle(meta.title)}, ${activeVariant.name}` }
        : { ...meta, title: displayTitle(meta.title) },
    [meta, activeVariant]
  );

  // Per-route dynamic OG preview snapshot (debounced after edits settle, flushed immediately on Share)
  const previewPayload = useMemo(
    () =>
      buildRoutePreviewPayload({
        roomId,
        title: meta.title,
        sport: meta.sport,
        color: activeColor,
        waypointCount: waypoints.length,
        variantCount: 1 + variants.length,
        activeSegments,
        inactiveVariants,
      }),
    [
      roomId,
      meta.title,
      meta.sport,
      activeColor,
      waypoints.length,
      variants.length,
      activeSegments,
      inactiveVariants,
    ]
  );
  const previewPayloadRef = useRef(previewPayload);
  const lastPublishedPreviewFpRef = useRef<string | null>(null);
  const hasPendingEle = useMemo(
    () => activeSegments.some((s) => Boolean(s.elevationPending)),
    [activeSegments]
  );

  useEffect(() => {
    previewPayloadRef.current = previewPayload;
  }, [previewPayload]);

  useEffect(() => {
    if (!previewPayload || isRouting || hasPendingEle) return;
    const fp = fingerprintPreviewPayload(previewPayload);
    if (fp === lastPublishedPreviewFpRef.current) return;

    const timer = window.setTimeout(() => {
      void publishRoutePreview(previewPayload).then((ok) => {
        if (ok) lastPublishedPreviewFpRef.current = fp;
      });
    }, 2200);

    return () => window.clearTimeout(timer);
  }, [previewPayload, isRouting, hasPendingEle]);

  const handleCopyShareLink = useCallback(async () => {
    const latestPreview = previewPayloadRef.current;
    if (latestPreview) {
      const fp = fingerprintPreviewPayload(latestPreview);
      if (fp !== lastPublishedPreviewFpRef.current) {
        void publishRoutePreview(latestPreview, true).then((ok) => {
          if (ok) lastPublishedPreviewFpRef.current = fp;
        });
      }
    }

    const shareUrl = window.location.href;
    const isCoarsePointer =
      typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
    if (isCoarsePointer && typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: displayTitle(metaTitleRef.current),
          text: `Plan "${displayTitle(metaTitleRef.current)}" with me on Wayline`,
          url: shareUrl,
        });
        return;
      } catch (err) {
        if ((err as DOMException)?.name === 'AbortError') return;
      }
    }

    try {
      await navigator.clipboard.writeText(shareUrl);
      showToast(
        transportModeRef.current !== 'local'
          ? 'Link copied'
          : 'Link copied. It opens on this device only.'
      );
    } catch {
      showToast('Could not copy. Copy the address of this page instead.');
    }
  }, [showToast]);

  const handleChangeUnit = useCallback((next: DistanceUnit) => {
    setUnit(next);
    saveDistanceUnit(next);
  }, []);

  const handleChangeFlatSpeeds = useCallback((next: FlatSpeeds) => {
    setFlatSpeeds(next);
    saveFlatSpeeds(next);
  }, []);

  const handleToggleDrawer = useCallback(() => {
    setDrawerExpanded((v) => !v);
  }, []);

  const handleToggleFollow = useCallback((id: string | number) => {
    setFollowingId((prev) => (prev === id ? null : id));
  }, []);

  const handleStopFollowing = useCallback(() => {
    setFollowingId(null);
  }, []);

  const handleToolUsed = useCallback(() => {
    handleToolChange('draw');
  }, [handleToolChange]);

  const handleOpenExport = useCallback(() => {
    setActiveHint((prev) => (prev === 'export' ? null : prev));
    if (!onboarding.exportHintDismissed) {
      onUpdateOnboarding({ exportHintDismissed: true });
    }
    setExportOpen(true);
  }, [onboarding.exportHintDismissed, onUpdateOnboarding]);
  const handleCloseExport = useCallback(() => setExportOpen(false), []);

  /** True when it opened the name dialog; the dialog is offered once, saved or closed. */
  const askForName = useCallback(() => {
    if (onboarding.profileCompleted) return false;
    setSetupNameOnly(true);
    setSetupOpen(true);
    return true;
  }, [onboarding.profileCompleted]);
  const handleShareLink = useCallback(async () => {
    await handleCopyShareLink();
    askForName();
  }, [handleCopyShareLink, askForName]);

  const handleOpenSetup = useCallback(() => {
    setSetupNameOnly(false);
    setSetupOpen(true);
  }, []);
  const handleCloseSetup = useCallback(() => {
    setSetupOpen(false);
    setSetupNameOnly(false);
    if (!onboarding.profileCompleted) {
      onUpdateOnboarding({ profileCompleted: true });
    }
  }, [onboarding.profileCompleted, onUpdateOnboarding]);

  const handleOpenRoutes = useCallback(() => {
    setActiveHint((prev) => (prev === 'routes' ? null : prev));
    if (!onboarding.routesHintDismissed) {
      onUpdateOnboarding({ routesHintDismissed: true });
    }
    setRoutesOpen(true);
  }, [onboarding.routesHintDismissed, onUpdateOnboarding]);
  const handleCloseRoutes = useCallback(() => setRoutesOpen(false), []);

  const handleOpenMenu = useCallback(() => {
    setActiveHint((prev) => (prev === 'routes' ? null : prev));
    if (!onboarding.routesHintDismissed) {
      onUpdateOnboarding({ routesHintDismissed: true });
    }
    setMenuOpen(true);
  }, [onboarding.routesHintDismissed, onUpdateOnboarding]);
  const handleCloseMenu = useCallback(() => setMenuOpen(false), []);
  const handleToggleMenu = useCallback(() => {
    if (menuOpen) setMenuOpen(false);
    else handleOpenMenu();
  }, [menuOpen, handleOpenMenu]);
  const { signOut } = savedRoutes;
  const handleMenuSignOut = useCallback(() => {
    void signOut();
    showToast('Signed out. Your routes stay on this device.');
  }, [signOut, showToast]);

  const handleModalRecover = useCallback(
    (message: string) => {
      setSetupOpen(false);
      setSetupNameOnly(false);
      setExportOpen(false);
      setRoutesOpen(false);
      setImportFile(null);
      setImportGhost(null);
      showToast(message);
    },
    [showToast]
  );

  const handleDismissHint = useCallback(() => {
    if (activeHint === 'edit') {
      onUpdateOnboarding({ viewFirstHintDismissed: true });
    } else if (activeHint === 'routes') {
      onUpdateOnboarding({ routesHintDismissed: true });
    } else if (activeHint === 'export') {
      onUpdateOnboarding({ exportHintDismissed: true });
    }
    setActiveHint(null);
  }, [activeHint, onUpdateOnboarding]);

  const anyModalOpen = setupOpen || exportOpen || routesOpen || menuOpen || importFile !== null;

  // Route import (GPX/TCX/FIT): file picker in My Routes, or drop a file anywhere on the map
  const fileDragActive = useTrackFileDrop(canImport && !anyModalOpen, setImportFile);
  const segmentsByVariantIdRef = useRef(segmentsByVariantId);
  useEffect(() => {
    segmentsByVariantIdRef.current = segmentsByVariantId;
  }, [segmentsByVariantId]);
  const getActiveSegmentKeys = useCallback(
    () => Object.values(segmentsByVariantIdRef.current).flatMap((segs) => segs.map((s) => s.key)),
    []
  );
  const handleImportPreview = useCallback((coords: [number, number][] | null) => {
    setImportGhost(coords ? { coords, label: null } : null);
    if (coords) mapRef.current?.fitCoords(coords);
  }, []);
  const handleImported = useCallback((info: ImportDoneInfo) => {
    setImportFile(null);
    // Remix keeps the original as a dismissible ghost for comparison; Exact Trace is the original.
    setImportGhost(info.mode === 'remix' ? { coords: info.ghost, label: info.name } : null);
  }, []);
  const handleCloseImport = useCallback(() => setImportFile(null), []);
  /** The import dialog has stepped aside for a tap that sets the route's start. */
  const [importPicking, setImportPicking] = useState(false);

  // Smart loop generator (Pro): hidden where billing is absent and in view-only rooms.
  const [loopOpenRequested, setLoopOpenRequested] = useState(false);
  // Route history (Cloudflare rooms only: the history lives in the room's Durable Object).
  const historyAvailable = transportMode === 'cloudflare';
  const [historyOpenRequested, setHistoryOpenRequested] = useState(false);
  const historyOpen = historyOpenRequested && historyAvailable;
  const handleToggleHistory = useCallback(() => {
    setHistoryOpenRequested((v) => !v);
    setLoopOpenRequested(false);
  }, []);
  const handleCloseHistory = useCallback(() => setHistoryOpenRequested(false), []);
  const [loopPicking, setLoopPicking] = useState(false);
  const showLoopGenerator = billingAvailable && canEditRoom;
  const loopOpen = loopOpenRequested && showLoopGenerator;
  const getLoopMap = useCallback(() => mapRef.current?.getMap() ?? null, []);
  const handleToggleLoopGenerator = useCallback(() => {
    setLoopOpenRequested((v) => !v);
    setHistoryOpenRequested(false);
  }, []);
  const handleCloseLoopGenerator = useCallback(() => setLoopOpenRequested(false), []);

  const historyCurrentLines = useMemo(() => {
    const coords: [number, number][] = [];
    for (const seg of mainSegments) {
      for (const [lng, lat] of seg.coords) {
        const last = coords[coords.length - 1];
        if (!last || last[0] !== lng || last[1] !== lat) coords.push([lng, lat]);
      }
    }
    return coords.length >= 2 ? [coords] : [];
  }, [mainSegments]);


  // "Duplicate route": snapshot this room, open a fresh room id, replay it there (RoomSeedApplier)
  const handleDuplicateRoom = useCallback(() => {
    const freshId = generateRoomId();
    queueRoomSeed(freshId, {
      sourceRoomId: roomId,
      byUserId: profile.userId,
      meta,
      mainWaypoints,
      variants,
      comments,
      segments: Object.values(sharedSegments),
    });
    onSelectRoom(freshId);
  }, [roomId, profile.userId, meta, mainWaypoints, variants, comments, sharedSegments, onSelectRoom]);

  // Duplicate from a route's ⋯: the open route is copied now; another route is opened first and
  // copied once its document is showing (pendingDuplicate.ts).
  const handleDuplicateRoute = useCallback(
    (target: string) => {
      if (target === roomId || target === listedRoomId) {
        if (canEditRoom) handleDuplicateRoom();
        else showToast('Only routes you can edit can be duplicated.');
        return;
      }
      queueDuplicateOnOpen(target);
      onSelectRoom(target);
    },
    [roomId, listedRoomId, canEditRoom, handleDuplicateRoom, showToast, onSelectRoom]
  );
  const duplicateRoomRef = useRef(handleDuplicateRoom);
  useEffect(() => {
    duplicateRoomRef.current = handleDuplicateRoom;
  }, [handleDuplicateRoom]);
  useEffect(() => {
    if (!roomId || !hasPendingDuplicate(roomId)) return;
    // Waits for the document to settle: on the local build the room id changes a render before
    // its waypoints arrive.
    const timer = window.setTimeout(() => {
      if (!takePendingDuplicate(roomId)) return;
      if (canEditRoom) duplicateRoomRef.current();
      else showToast('Only routes you can edit can be duplicated.');
    }, 400);
    return () => window.clearTimeout(timer);
  }, [
    roomId,
    canEditRoom,
    showToast,
    // The timer restarts while the opened room's document is still arriving.
    // oxlint-disable-next-line react/exhaustive-effect-dependencies
    mainWaypoints,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies
    meta,
  ]);

  // View-first: explain the Edit button (once per browser).
  useEffect(() => {
    if (!viewFirstActive || onboarding.viewFirstHintDismissed) return;
    if (anyModalOpen || activeHint !== null) return;
    return whenNoMenu(600, () => setActiveHint('edit'));
  }, [viewFirstActive, onboarding.viewFirstHintDismissed, anyModalOpen, activeHint]);

  // Sequentially surface contextual tips for My Routes (top-left) and Garmin/GPX export (top-right)
  useEffect(() => {
    // An Edit tip left over after view-first ended (say, the role became view-only) is not showing.
    const hintShowing = activeHint !== null && !(activeHint === 'edit' && !viewFirstActive);
    if (anyModalOpen || hintShowing) return;
    // The view-first tip goes first; the others wait until it has been seen.
    if (viewFirstActive && !onboarding.viewFirstHintDismissed) return;

    if (!onboarding.routesHintDismissed) {
      const delayMs = waypoints.length >= 1 ? 2200 : 5000;
      return whenNoMenu(delayMs, () => setActiveHint('routes'));
    }

    if (!onboarding.exportHintDismissed) {
      const delayMs = waypoints.length >= 2 ? 2000 : 10000;
      return whenNoMenu(delayMs, () => setActiveHint('export'));
    }
  }, [
    anyModalOpen,
    activeHint,
    onboarding.routesHintDismissed,
    onboarding.exportHintDismissed,
    onboarding.viewFirstHintDismissed,
    viewFirstActive,
    waypoints.length,
  ]);

  const handleZoomIn = useCallback(() => mapRef.current?.zoomIn(), []);
  const handleZoomOut = useCallback(() => mapRef.current?.zoomOut(), []);
  const handleResetNorth = useCallback(() => mapRef.current?.resetNorth(), []);
  const handleFitRoute = useCallback(() => mapRef.current?.fitRoute(), []);

  // Zero-render imperative hover dot callback (Phase 2c)
  const handleHoverPoint = useCallback((lngLat: [number, number] | null) => {
    mapRef.current?.setHoverPoint(lngLat);
  }, []);

  const getMapInstance = useCallback(() => mapRef.current?.getMap() ?? null, []);
  const centerMapOn = useCallback(
    (lng: number, lat: number, opts: { zoom?: number; duration: number }) =>
      mapRef.current?.centerOn(lng, lat, opts),
    []
  );
  const liveLocation = useLiveLocation({
    getMap: getMapInstance,
    centerOn: centerMapOn,
    showToast,
  });
  const toggleLiveLocation = liveLocation.toggle;
  const handleLocateMe = useCallback(() => {
    // The live dot replaces the one-shot "you are here" dot from page load.
    mapRef.current?.clearUserLocation();
    toggleLiveLocation();
  }, [toggleLiveLocation]);

  const handleSaveProfileWithToast = useCallback(
    (p: UserProfile) => {
      onSaveProfile(p);
      showToast('Saved');
    },
    [onSaveProfile, showToast]
  );

  return (
    <main className="app-shell">
      <h1
        style={{
          position: 'absolute',
          width: 1,
          height: 1,
          overflow: 'hidden',
          clipPath: 'inset(50%)',
        }}
      >
        Wayline Multiplayer Running and Cycling Route Studio
      </h1>

      <MapCanvas
        ref={mapRef}
        roomId={roomId}
        activeTool={(loopOpen && loopPicking) || importPicking ? 'select' : activeTool}
        basemap={basemap}
        isDark={theme.isDark}
        apiKeys={apiKeys}
        segments={activeSegments}
        activeColor={activeColor}
        inactiveVariants={inactiveVariants}
        followingId={activeFollowingId}
        onStopFollowing={handleStopFollowing}
        onToolUsed={handleToolUsed}
        importGhost={importGhost?.coords ?? null}
        distanceMarkerUnit={distanceMarkers ? unit : null}
        unit={unit}
        viewFirst={viewFirstActive}
        onBeforeComment={askForName}
      />

      <RoomSeedApplier onNotify={showToast} />

      <TopHud
        activeTool={viewFirstActive ? 'select' : activeTool}
        onChangeTool={handleToolbarToolChange}
        followingId={activeFollowingId}
        onToggleFollow={handleToggleFollow}
        onCopyShareLink={handleShareLink}
        onShared={askForName}
        onNotify={showToast}
        onOpenExport={handleOpenExport}
        menuOpen={menuOpen}
        onToggleMenu={handleToggleMenu}
        hasWaypoints={waypoints.length >= 2}
        toolsSlotRef={setToolsSlot}
        isRouting={isRouting}
      />

      <VariantBar
        toolsSlot={toolsSlot}
        segmentsByVariantId={segmentsByVariantId}
        unit={unit}
        apiKeys={apiKeys}
        activeTool={activeTool}
        onChangeTool={handleToolbarToolChange}
        isRouting={isRouting}
        onNotify={showToast}
        viewFirst={viewFirstBar}
      />

      {/* Remix ghost: the imported original, kept for comparison until dismissed */}
      {importGhost?.label && !followedPeer && (
        <div className="status-banner-wrap">
          <div className="status-banner">
            <span>Dashed line: original “{importGhost.label}”</span>
            <button type="button" onClick={() => setImportGhost(null)} aria-label="Hide original track">
              <X size={11} style={{ verticalAlign: '-1px' }} /> Hide
            </button>
          </div>
        </div>
      )}

      {/* Routing gave up on some legs: say so, and offer a retry, instead of quietly
          drawing straight lines. */}
      {shownRoutingFailure && !followedPeer && (
        <div className="status-banner-wrap routing-failure-wrap">
          <div className="status-banner routing-failure-banner" role="alert">
            <AlertTriangle size={14} style={{ color: '#fbbf24', flexShrink: 0 }} />
            <span>
              {shownRoutingFailure === 'unroutable'
                ? "No path found between some points, so they're joined with straight lines. Move those points onto a road or trail to fix it."
                : "Couldn't reach the routing service, so part of the route is straight lines."}{' '}
              Distance and climb are estimates.
            </span>
            {routingFailure && (
              <button
                type="button"
                id="routing-retry-btn"
                onClick={() => engineRef.current?.retryFailed()}
              >
                Retry
              </button>
            )}
          </div>
        </div>
      )}

      {/* Follow Mode Banner */}
      {followedPeer && (
        <div className="status-banner-wrap">
          <div className="status-banner">
            <Eye size={14} style={{ color: followedPeer.color }} />
            <span>Following {followedPeer.name}&apos;s view</span>
            <button type="button" onClick={handleStopFollowing}>
              Stop
            </button>
          </div>
        </div>
      )}

      {/* Helpful floating empty hint before first points are placed */}
      {waypoints.length === 0 && role === 'edit' && !meta.routeLocked && !loopOpen && (
        <div className="empty-hint">
          <span>
            {activeVariant
              ? `${tapVerb} the map to draw "${activeVariant.name}"`
              : canImport && !coarsePointer
                ? `${tapVerb} the map to start a route, or drop a GPX, TCX or FIT file`
                : `${tapVerb} the map to start a route`}
          </span>
        </div>
      )}

      <FloatingTools
        basemap={basemap}
        onChangeBasemap={setBasemap}
        isLocating={liveLocation.locating}
        liveLocationMode={liveLocation.mode}
        onZoomIn={handleZoomIn}
        onZoomOut={handleZoomOut}
        onLocateMe={handleLocateMe}
        onResetNorth={handleResetNorth}
        onFitRoute={handleFitRoute}
        distanceMarkers={distanceMarkers}
        onToggleDistanceMarkers={handleToggleDistanceMarkers}
        onOpenLoopGenerator={showLoopGenerator ? handleToggleLoopGenerator : undefined}
        onOpenHistory={historyAvailable ? handleToggleHistory : undefined}
        historyOpen={historyOpen}
      />

      <HeatmapHost onRequestSignIn={handleOpenRoutes} />

      <AppMenuSheet
        open={menuOpen}
        onClose={handleCloseMenu}
        anchorId="open-menu-btn"
        routes={listedRoutes}
        currentRoomId={listedRoomId}
        unit={unit}
        profileName={profile.name}
        profileColor={profile.color}
        profileAvatar={profile.avatar}
        userEmail={savedRoutes.user?.email ?? null}
        isCloudEnabled={savedRoutes.isCloudEnabled}
        authLoading={savedRoutes.authLoading}
        onSelectRoom={onSelectRoom}
        onRemoveRoute={handleRemoveRoute}
        onNotify={showToast}
        onDuplicateRoute={handleDuplicateRoute}
        onCreateNewRoom={onCreateNewRoom}
        onOpenRoutes={handleOpenRoutes}
        onOpenSettings={handleOpenSetup}
        onSignOut={handleMenuSignOut}
        onImportFile={canImport ? setImportFile : undefined}
        hasRoute={waypoints.length >= 2}
      />

      {/* Nothing to measure before the second point. */}
      {waypoints.length >= 2 && (
        <ElevationDrawer
          segments={activeSegments}
          comparisonSeries={comparisonSeries}
          accentColor={activeColor}
          activeLabel={variants.length > 0 ? (activeVariant ? activeVariant.name : 'Main') : undefined}
          sport={meta.sport}
          unit={unit}
          flatSpeeds={flatSpeeds}
          expanded={drawerOpen}
          onToggleExpanded={handleToggleDrawer}
          onHoverPoint={handleHoverPoint}
          onKeepSection={canEditRoom && !meta.routeLocked ? keepRouteSection : undefined}
          trimPoints={waypoints}
        />
      )}

      {/* Contextual onboarding coachmarks: view-first Edit, top-left Routes, top-right GPX/Garmin */}
      {!anyModalOpen && activeHint === 'edit' && viewFirstActive && (
        <CoachmarkPopover
          targetId="view-edit-btn"
          align="left"
          icon={<Pencil size={15} strokeWidth={2.2} />}
          title="You're viewing this route"
          description="Tap Edit to add or move points."
          actionLabel="Edit route"
          onAction={() => handleStartEditing()}
          onDismiss={handleDismissHint}
        />
      )}

      {!anyModalOpen && activeHint === 'routes' && (
        <CoachmarkPopover
          targetId="open-menu-btn"
          align="left"
          icon={<Route size={15} strokeWidth={2.2} />}
          title="Your routes and settings"
          description={
            savedRoutes.user ? 'Your routes are saved here.' : 'Your routes are saved here. Sign in to sync them.'
          }
          actionLabel="Open menu"
          onAction={handleOpenMenu}
          onDismiss={handleDismissHint}
        />
      )}

      {!anyModalOpen && activeHint === 'export' && (
        <CoachmarkPopover
          targetId="export-gpx-btn"
          align="right"
          icon={<Watch size={15} strokeWidth={2.2} />}
          title="Send to Garmin"
          description="Connect Garmin to send the route to your watch, or download a GPX file."
          actionLabel={waypoints.length >= 2 ? 'Open export' : undefined}
          onAction={waypoints.length >= 2 ? handleOpenExport : undefined}
          onDismiss={handleDismissHint}
        />
      )}

      {/* Mount modals only while open (Phase 3d) */}
      <ModalErrorBoundary onRecover={handleModalRecover}>
        <Suspense fallback={null}>
          {setupOpen && (
            <SetupModal
              open={setupOpen}
              onClose={handleCloseSetup}
              profile={profile}
              themePreference={theme.preference}
              systemTheme={theme.systemTheme}
              onChangeTheme={theme.setPreference}
              unit={unit}
              onChangeUnit={handleChangeUnit}
              flatSpeeds={flatSpeeds}
              onChangeFlatSpeeds={handleChangeFlatSpeeds}
              onSaveProfile={handleSaveProfileWithToast}
              nameOnly={setupNameOnly}
              userEmail={savedRoutes.user?.email ?? null}
              isCloudEnabled={savedRoutes.isCloudEnabled}
              onSendMagicLink={savedRoutes.sendMagicLink}
              onVerifyEmailCode={savedRoutes.verifyEmailCode}
              onSignOut={handleMenuSignOut}
              onNotify={showToast}
            />
          )}

          {exportOpen && (
            <ExportModal
              open={exportOpen}
              onClose={handleCloseExport}
              meta={exportMeta}
              segments={activeSegments}
              comments={comments}
              onExported={showToast}
            />
          )}

          {routesOpen && (
            <RoutesModal
              open={routesOpen}
              onClose={handleCloseRoutes}
              currentRoomId={listedRoomId}
              routes={listedRoutes}
              unit={unit}
              user={savedRoutes.user}
              authLoading={savedRoutes.authLoading}
              syncing={savedRoutes.syncing}
              isCloudEnabled={savedRoutes.isCloudEnabled}
              onSelectRoom={onSelectRoom}
              onCreateNewRoom={onCreateNewRoom}
              onTogglePin={savedRoutes.togglePin}
              onRemoveRoute={handleRemoveRoute}
              onSetRouteLibrary={savedRoutes.setRouteLibrary}
              libraryColumns={savedRoutes.libraryColumns}
              onImportFile={canImport ? setImportFile : undefined}
              onDuplicateRoute={handleDuplicateRoute}
              onSendMagicLink={savedRoutes.sendMagicLink}
              onVerifyEmailCode={savedRoutes.verifyEmailCode}
              onRefreshCloud={savedRoutes.refreshCloud}
              onNotify={showToast}
            />
          )}

          {/* Wayline Pro prompt + return from checkout; renders nothing where billing is absent */}
          <BillingHost onNotify={showToast} onRequestSignIn={handleOpenRoutes} />
          {importFile && (
            <ImportRouteDialog
              key={`${importFile.name}:${importFile.lastModified}:${importFile.size}`}
              file={importFile}
              apiKeys={apiKeys}
              unit={unit}
              getActiveSegmentKeys={getActiveSegmentKeys}
              routeSegments={activeSegments}
              getMap={getLoopMap}
              onPickingChange={setImportPicking}
              onPreview={handleImportPreview}
              onImported={handleImported}
              onClose={handleCloseImport}
              onNotify={showToast}
            />
          )}
          {historyOpen && (
            <HistoryPanel
              roomId={roomId}
              unit={unit}
              getMap={getLoopMap}
              currentLines={historyCurrentLines}
              currentDistanceM={mainDistanceMeters}
              canRestore={canEditRoom && !meta.routeLocked}
              onClose={handleCloseHistory}
              onNotify={showToast}
            />
          )}
          {loopOpen && (
            <LoopGeneratorPanel
              apiKeys={apiKeys}
              unit={unit}
              getMap={getLoopMap}
              getActiveSegmentKeys={getActiveSegmentKeys}
              onPickingChange={setLoopPicking}
              onClose={handleCloseLoopGenerator}
              onNotify={showToast}
            />
          )}
        </Suspense>
      </ModalErrorBoundary>

      {fileDragActive && <TrackDropOverlay />}

      {toast && (
        <div className="toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </main>
  );
}

function arrivalFromUrl(): Arrival {
  const { pathname, searchParams } = new URL(window.location.href);
  const linked = /^\/r\/([a-zA-Z0-9_-]{6,40})$/.exec(pathname)?.[1] ?? searchParams.get('room');
  const known = (id: string) =>
    getLastOpenedRoomId() === id || Boolean(loadRoomAccess(id).creatorSecret) || isSavedOnThisDevice(id);
  return { sharedRoute: Boolean(linked) && !known(linked!), signInReturn: searchParams.has('code') };
}

/**
 * An address made of one long key may be the owner's page; only the server knows (worker/visits).
 * For everyone else such an address opens the app, like any other unknown one.
 */
export default function App() {
  const [ownerKey, setOwnerKey] = useState(() => ownerKeyFromUrl());
  const leave = useCallback(() => setOwnerKey(null), []);
  return ownerKey ? <OwnerGate ownerKey={ownerKey} onLeave={leave} /> : <WaylineApp />;
}

function OwnerGate({ ownerKey, onLeave }: { ownerKey: string; onLeave: () => void }) {
  useTheme();
  const [first, setFirst] = useState<VisitCounts | 'failed' | null>(null);
  useEffect(() => {
    let live = true;
    void loadVisits(ownerKey, 30).then((result) => {
      if (!live) return;
      if (result === 'missing' || result === 'offline') onLeave();
      else setFirst(result);
    });
    return () => {
      live = false;
    };
  }, [ownerKey, onLeave]);
  if (first === null) return <RoomLoadingScreen />;
  return (
    <Suspense fallback={<RoomLoadingScreen />}>
      <VisitsPage ownerKey={ownerKey} first={first} onMissing={onLeave} />
    </Suspense>
  );
}

function WaylineApp() {
  const legalPath =
    typeof window !== 'undefined' ? window.location.pathname.replace(/\/+$/, '') : '';
  const isTermsRoute = legalPath === '/terms';
  const isPrivacyRoute = legalPath === '/privacy' || isTermsRoute;
  // Read before the address changes: which kind of arrival this is (lib/visitCounter.ts).
  const [arrival] = useState(() => arrivalFromUrl());
  useEffect(() => {
    if (!isPrivacyRoute) countVisit(arrival);
  }, [arrival, isPrivacyRoute]);
  const [roomId, setRoomId] = useState<string>(() =>
    isPrivacyRoute ? '' : resolveRoomIdFromUrl()
  );
  const [initialSession] = useState(() => {
    const hadStoredProfile = hasStoredUserProfile();
    const initialProfile = loadUserProfile();
    const initialOnboarding = loadOnboardingState(hadStoredProfile);
    return { initialProfile, initialOnboarding };
  });
  const [storedProfile, setStoredProfile] = useState<UserProfile>(initialSession.initialProfile);
  const [onboarding, setOnboarding] = useState<OnboardingState>(initialSession.initialOnboarding);
  const [apiKeys, setApiKeys] = useState<ApiKeysConfig>(() => loadApiKeys());
  const theme = useTheme();
  const savedRoutes = useSavedRoutes();

  // Remember the active room so returning to plain wayline.run resumes right where you left off
  useEffect(() => {
    if (roomId) setLastOpenedRoomId(roomId);
  }, [roomId]);

  // Keep roomId in sync when navigating via browser Back / Forward buttons
  useEffect(() => {
    if (isPrivacyRoute) return;
    const onPopState = () => {
      const next = resolveRoomIdFromUrl();
      setRoomId(next);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [isPrivacyRoute]);

  const handleSelectRoom = useCallback((nextRoomId: string) => {
    if (!nextRoomId) return;
    const url = new URL(window.location.origin);
    url.pathname = `/r/${nextRoomId}`;
    // A campaign code stays in the address, so links shared from the next route carry it too.
    const ref = new URL(window.location.href).searchParams.get('ref');
    if (ref) url.searchParams.set('ref', ref);
    window.history.pushState({}, '', url.toString());
    setRoomId(nextRoomId);
  }, []);

  const handleCreateNewRoom = useCallback(() => {
    const freshId = generateRoomId();
    handleSelectRoom(freshId);
  }, [handleSelectRoom]);

  const signedInUserId = savedRoutes.user?.id ?? null;
  const signedInUserIdRef = useRef(signedInUserId);
  useEffect(() => {
    signedInUserIdRef.current = signedInUserId;
  }, [signedInUserId]);

  const handleSaveProfile = useCallback((next: UserProfile) => {
    saveUserProfile(next);
    setStoredProfile(next);
    if (signedInUserIdRef.current) void saveAccountProfile(next);
  }, []);

  // The name and colour belong to the account: on sign-in the account's name replaces this
  // browser's (often a random one). An account with no name yet takes the name chosen here, if
  // the person picked one, so the next browser gets it.
  const onboardingRef = useRef(onboarding);
  useEffect(() => {
    onboardingRef.current = onboarding;
  }, [onboarding]);
  useEffect(() => {
    if (!signedInUserId) return;
    let live = true;
    void fetchAccountProfile().then((account) => {
      if (!live || account === undefined) return;
      if (account) {
        setStoredProfile((prev) => {
          const next = applyAccountProfile(prev, account);
          if (next !== prev) saveUserProfile(next);
          return next;
        });
        if (!onboardingRef.current.profileCompleted) {
          setOnboarding((prev) => {
            const next = { ...prev, profileCompleted: true };
            saveOnboardingState(next);
            return next;
          });
        }
      } else if (onboardingRef.current.profileCompleted) {
        void saveAccountProfile(loadUserProfile());
      }
    });
    return () => {
      live = false;
    };
  }, [signedInUserId]);

  // The profile photo belongs to the signed-in account: what the server says wins over the stored
  // copy (which only bridges the moment before the answer arrives), and sign-out drops it. The
  // result feeds presence and every avatar, and is written back so the next load starts with it.
  const avatarService = useAvatarService();
  const profile = useMemo(
    () => withAccountAvatar(storedProfile, avatarService),
    [storedProfile, avatarService]
  );
  useEffect(() => {
    if (profile !== storedProfile) saveUserProfile(profile);
  }, [profile, storedProfile]);

  const handleUpdateOnboarding = useCallback((patch: Partial<OnboardingState>) => {
    setOnboarding((prev) => {
      const next = { ...prev, ...patch };
      saveOnboardingState(next);
      return next;
    });
  }, []);

  const [liveblocksDisabled, setLiveblocksDisabled] = useState(false);

  const handleResetToLocal = useCallback(() => {
    setLiveblocksDisabled(true);
    setApiKeys((prev) => ({ ...prev, liveblocksPublicKey: '' }));
  }, []);

  if (isPrivacyRoute) {
    return (
      <Suspense fallback={null}>{isTermsRoute ? <TermsPage /> : <PrivacyPage />}</Suspense>
    );
  }

  const workspace = (
    <RouteStudioWorkspace
      roomId={roomId}
      profile={profile}
      apiKeys={apiKeys}
      onSaveProfile={handleSaveProfile}
      onboarding={onboarding}
      onUpdateOnboarding={handleUpdateOnboarding}
      theme={theme}
      savedRoutes={savedRoutes}
      onSelectRoom={handleSelectRoom}
      onCreateNewRoom={handleCreateNewRoom}
    />
  );

  if (CloudflareRoomShell && !liveblocksDisabled) {
    return (
      <SyncErrorBoundary onResetToLocal={handleResetToLocal}>
        <Suspense fallback={<RoomLoadingScreen />}>
          <CloudflareRoomShell key={roomId} roomId={roomId} profile={profile}>
            {workspace}
          </CloudflareRoomShell>
        </Suspense>
      </SyncErrorBoundary>
    );
  }

  const useServerLiveblocksAuth = !import.meta.env.DEV && !liveblocksDisabled;
  const hasValidDevLiveblocksKey =
    import.meta.env.DEV &&
    !liveblocksDisabled &&
    (apiKeys.liveblocksPublicKey.startsWith('pk_dev_') ||
      apiKeys.liveblocksPublicKey.startsWith('pk_prod_'));

  if (LiveblocksRoomShell && (useServerLiveblocksAuth || hasValidDevLiveblocksKey)) {
    return (
      <SyncErrorBoundary onResetToLocal={handleResetToLocal}>
        <Suspense
          fallback={<RoomLoadingScreen />}
        >
          <LiveblocksRoomShell
            key={`${roomId}:${useServerLiveblocksAuth ? 'auth' : apiKeys.liveblocksPublicKey}`}
            roomId={roomId}
            useAuthEndpoint={useServerLiveblocksAuth}
            publicKey={useServerLiveblocksAuth ? undefined : apiKeys.liveblocksPublicKey}
            profile={profile}
          >
            {workspace}
          </LiveblocksRoomShell>
        </Suspense>
      </SyncErrorBoundary>
    );
  }

  return (
    <LocalRoomShell roomId={roomId} profile={profile}>
      {workspace}
    </LocalRoomShell>
  );
}
