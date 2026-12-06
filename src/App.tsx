import { Component, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Eye, Sparkles } from 'lucide-react';
import type {
  ActiveTool,
  ApiKeysConfig,
  BasemapId,
  DistanceUnit,
  ElevationSample,
  RouteSegment,
  UserProfile,
} from './types/route';
import {
  generateRoomId,
  loadApiKeys,
  loadDistanceUnit,
  loadUserProfile,
  resolveRoomIdFromUrl,
  saveDistanceUnit,
  saveUserProfile,
} from './lib/config';
import { buildOptimisticSegments, getImmediateSegments, routeWaypoints } from './lib/routing';
import { getBasemapChromeColor } from './lib/mapStyles';
import { setBrowserChromeColor, useTheme } from './lib/theme';
import { setLastOpenedRoomId, useSavedRoutes } from './lib/savedRoutes';
import { MAIN_ROUTE_COLOR, MAIN_VARIANT_ID, useRoomSync } from './sync/RoomContext';
import { LiveblocksRoomShell } from './sync/LiveblocksAdapter';
import { LocalRoomShell } from './sync/LocalAdapter';
import { TopHud } from './components/TopHud';
import { VariantBar } from './components/VariantBar';
import { FloatingTools } from './components/FloatingTools';
import { ElevationDrawer, type ComparisonVariantSeries } from './components/ElevationDrawer';
import {
  MapCanvas,
  type BackgroundVariantOverlay,
  type MapCanvasHandle,
} from './components/MapCanvas';
import { SetupModal } from './components/SetupModal';
import { ExportModal } from './components/ExportModal';
import { RoutesModal } from './components/RoutesModal';
import { PrivacyPage } from './components/PrivacyPage';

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
      return (
        <div className="loading-screen">
          <div className="loading-card" style={{ flexDirection: 'column', alignItems: 'flex-start', maxWidth: 420 }}>
            <div className="loading-title">Live sync temporarily unavailable</div>
            <div style={{ fontSize: 12.5, color: 'var(--ink-600)', lineHeight: 1.5 }}>
              {this.state.error.message || 'Unable to connect to live multiplayer right now.'}
            </div>
            <button
              type="button"
              className="hud-btn primary"
              onClick={() => {
                this.setState({ error: null });
                this.props.onResetToLocal();
              }}
            >
              Continue in Local Mode
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function RouteStudioWorkspace({
  roomId,
  profile,
  apiKeys,
  onSaveProfile,
  theme,
  savedRoutes,
  onSelectRoom,
  onCreateNewRoom,
}: {
  roomId: string;
  profile: UserProfile;
  apiKeys: ApiKeysConfig;
  onSaveProfile: (profile: UserProfile) => void;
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
    others,
    transportMode,
    connectionState,
    updatePresence,
    cacheSegments,
    undo,
    redo,
  } = useRoomSync();

  const mapRef = useRef<MapCanvasHandle | null>(null);

  const [activeTool, setActiveTool] = useState<ActiveTool>('draw');
  const [basemap, setBasemap] = useState<BasemapId>('outdoors');
  const [unit, setUnit] = useState<DistanceUnit>(() => loadDistanceUnit());
  const [drawerExpanded, setDrawerExpanded] = useState(
    () => (typeof window !== 'undefined' ? window.innerWidth > 600 : true)
  );
  const [followingId, setFollowingId] = useState<string | number | null>(null);
  const [hoverSample, setHoverSample] = useState<ElevationSample | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [routesOpen, setRoutesOpen] = useState(false);
  const [isLocating, setIsLocating] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const [segmentsByVariantId, setSegmentsByVariantId] = useState<Record<string, RouteSegment[]>>(
    {}
  );
  const [isRouting, setIsRouting] = useState(false);

  const showToast = useCallback((message: string) => {
    setToast(message);
  }, []);

  // Automatically keep the active route saved in local & cloud "My Routes" once edited
  const mainSegments = segmentsByVariantId[MAIN_VARIANT_ID] ?? [];
  const mainDistanceMeters = useMemo(
    () => mainSegments.reduce((acc, s) => acc + s.distanceMeters, 0),
    [mainSegments]
  );
  const mainAscentMeters = useMemo(
    () => mainSegments.reduce((acc, s) => acc + s.ascentMeters, 0),
    [mainSegments]
  );
  const upsertSavedRoute = savedRoutes.upsertRoute;

  useEffect(() => {
    if (!roomId) return;
    const hasCustomTitle =
      meta.title.trim().length > 0 && meta.title.trim() !== 'Untitled Course';
    if (mainWaypoints.length === 0 && !hasCustomTitle) return;

    const timer = window.setTimeout(() => {
      upsertSavedRoute({
        roomId,
        title: meta.title,
        sport: meta.sport,
        distanceMeters: mainDistanceMeters,
        ascentMeters: mainAscentMeters,
        waypointCount: mainWaypoints.length,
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
    upsertSavedRoute,
  ]);

  // Enable edge-to-edge full-bleed map mode on mobile Safari (status bar + bottom Liquid Glass bar)
  useEffect(() => {
    const html = document.documentElement;
    html.classList.add('map-mode');

    const syncSafariRunway = () => {
      window.dispatchEvent(new Event('resize'));
      if (!window.matchMedia('(max-width: 600px)').matches) return;
      const offset =
        Number.parseFloat(getComputedStyle(html).getPropertyValue('--safari-scroll-offset')) || 0;
      if (offset > 0 && window.scrollY < offset) {
        window.scrollTo({ top: offset, left: 0, behavior: 'instant' });
      }
    };

    const rafId = window.requestAnimationFrame(syncSafariRunway);
    window.addEventListener('orientationchange', syncSafariRunway);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('orientationchange', syncSafariRunway);
      html.classList.remove('map-mode');
    };
  }, []);

  // Let the mobile status bar and browser chrome inherit the active basemap's color
  useEffect(() => {
    setBrowserChromeColor(getBasemapChromeColor(basemap, theme.isDark));
  }, [basemap, theme.isDark]);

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

  // Clear Follow Mode if followed friend disconnects
  useEffect(() => {
    if (followingId === null) return;
    const stillHere = others.some((o) => o.connectionId === followingId);
    if (!stillHere) setFollowingId(null);
  }, [others, followingId]);

  // Hydrate routed segments for Main + all alternate variants (reusing shared cache!)
  useEffect(() => {
    const routeEntries: Array<{
      id: string;
      waypoints: typeof mainWaypoints;
      prefs: { preferLaneways?: boolean; preferHills?: boolean };
    }> = [
      {
        id: MAIN_VARIANT_ID,
        waypoints: mainWaypoints,
        prefs: { preferLaneways: meta.preferLaneways },
      },
      ...variants.map((v) => ({
        id: v.id,
        waypoints: v.waypoints,
        prefs: {
          preferLaneways: v.preferLaneways ?? meta.preferLaneways,
          preferHills: v.preferHills,
        },
      })),
    ];

    const cachedMap: Record<string, RouteSegment[]> = {};
    const optimisticMap: Record<string, RouteSegment[]> = {};
    const allExpectedKeys: string[] = [];
    let allCached = true;

    for (const entry of routeEntries) {
      if (entry.waypoints.length < 2) {
        cachedMap[entry.id] = [];
        optimisticMap[entry.id] = [];
        continue;
      }
      const imm = getImmediateSegments(entry.waypoints, meta.sport, sharedSegments, entry.prefs);
      allExpectedKeys.push(...imm.expectedKeys);
      if (imm.allCached) {
        cachedMap[entry.id] = imm.segments as RouteSegment[];
        optimisticMap[entry.id] = cachedMap[entry.id];
      } else {
        allCached = false;
        optimisticMap[entry.id] = buildOptimisticSegments(
          entry.waypoints,
          meta.sport,
          imm.segments,
          imm.expectedKeys
        );
      }
    }

    if (allCached) {
      setSegmentsByVariantId(cachedMap);
      setIsRouting(false);
      return;
    }

    // Show unchanged cached legs + instant dashed bridge for dirty legs on frame 0
    setSegmentsByVariantId(optimisticMap);
    const controller = new AbortController();
    setIsRouting(true);

    Promise.all(
      routeEntries.map(async (entry) => {
        if (entry.waypoints.length < 2) {
          return { id: entry.id, segments: [] as RouteSegment[], newlyComputed: [] as RouteSegment[] };
        }
        if (cachedMap[entry.id]) {
          return { id: entry.id, segments: cachedMap[entry.id], newlyComputed: [] as RouteSegment[] };
        }
        const res = await routeWaypoints(entry.waypoints, meta.sport, apiKeys, {
          sharedCache: sharedSegments,
          signal: controller.signal,
          prefs: entry.prefs,
        });
        return { id: entry.id, segments: res.segments, newlyComputed: res.newlyComputed };
      })
    )
      .then((results) => {
        if (controller.signal.aborted) return;
        const nextMap: Record<string, RouteSegment[]> = {};
        const newlyComputedAll: RouteSegment[] = [];
        for (const r of results) {
          nextMap[r.id] = r.segments;
          newlyComputedAll.push(...r.newlyComputed);
        }
        setSegmentsByVariantId(nextMap);
        setIsRouting(false);
        if (newlyComputedAll.length > 0) {
          cacheSegments(newlyComputedAll, allExpectedKeys);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setIsRouting(false);
        }
      });

    return () => controller.abort();
  }, [mainWaypoints, variants, meta.sport, meta.preferLaneways, apiKeys, sharedSegments, cacheSegments]);

  const activeSegments = segmentsByVariantId[activeVariantId] ?? [];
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
        segments: segmentsByVariantId[MAIN_VARIANT_ID] ?? [],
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
        segments: segmentsByVariantId[v.id] ?? [],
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
        ? { ...meta, title: `${meta.title} — ${activeVariant.name}` }
        : meta,
    [meta, activeVariant]
  );

  const handleCopyShareLink = async () => {
    const shareUrl = window.location.href;
    // Prefer native OS share sheet on touch/mobile browsers
    const isCoarsePointer =
      typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
    if (isCoarsePointer && typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: meta.title || 'Wayline Route',
          text: `Plan "${meta.title || 'our route'}" together on Wayline:`,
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
        transportMode === 'liveblocks'
          ? 'Secret room link copied — send it to a friend!'
          : 'Room link copied! Open in a second tab to test live sync, or add a Liveblocks key in Setup.'
      );
    } catch {
      showToast('Copy the URL from your browser address bar to invite a friend.');
    }
  };

  const handleToggleUnit = () => {
    const next: DistanceUnit = unit === 'km' ? 'mi' : 'km';
    setUnit(next);
    saveDistanceUnit(next);
  };

  const handleLocateMe = useCallback(() => {
    if (!('geolocation' in navigator)) {
      showToast('Location is not supported in this browser.');
      return;
    }
    setIsLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setIsLocating(false);
        mapRef.current?.flyToLocation(pos.coords.longitude, pos.coords.latitude);
      },
      (err) => {
        setIsLocating(false);
        if (err.code === err.PERMISSION_DENIED) {
          showToast('Location permission denied — enable it in browser settings.');
        } else {
          showToast('Could not determine your current location.');
        }
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 }
    );
  }, [showToast]);

  const followedPeer = useMemo(
    () => others.find((o) => o.connectionId === followingId) ?? null,
    [others, followingId]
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
        activeTool={activeTool}
        basemap={basemap}
        isDark={theme.isDark}
        apiKeys={apiKeys}
        segments={activeSegments}
        activeColor={activeColor}
        inactiveVariants={inactiveVariants}
        hoverSample={hoverSample}
        followingId={followingId}
        onStopFollowing={() => setFollowingId(null)}
        onToolUsed={() => handleToolChange('draw')}
      />

      <TopHud
        activeTool={activeTool}
        onChangeTool={handleToolChange}
        followingId={followingId}
        onToggleFollow={(id) => {
          setFollowingId((prev) => (prev === id ? null : id));
        }}
        onCopyShareLink={handleCopyShareLink}
        onOpenExport={() => setExportOpen(true)}
        onOpenSetup={() => setSetupOpen(true)}
        onOpenRoutes={() => setRoutesOpen(true)}
        savedCount={savedRoutes.routes.length}
        isCloudSynced={Boolean(savedRoutes.user)}
        hasWaypoints={waypoints.length >= 2}
        isRouting={isRouting}
      />

      <VariantBar
        segmentsByVariantId={segmentsByVariantId}
        unit={unit}
        apiKeys={apiKeys}
        onNotify={showToast}
      />

      {/* Follow Mode Banner */}
      {followedPeer && (
        <div className="status-banner-wrap">
          <div className="status-banner">
            <Eye size={14} style={{ color: followedPeer.presence.color }} />
            <span>Following {followedPeer.presence.name}&apos;s view</span>
            <button type="button" onClick={() => setFollowingId(null)}>
              Stop
            </button>
          </div>
        </div>
      )}

      {/* Helpful floating empty hint before first points are placed */}
      {waypoints.length === 0 && (
        <div className={`empty-hint ${drawerExpanded ? '' : 'drawer-collapsed'}`}>
          <Sparkles size={14} style={{ color: activeColor }} />
          <span>
            {activeVariant
              ? `Sketching "${activeVariant.name}" — tap map to plot waypoints`
              : 'Tap anywhere on the map to start a route'}
          </span>
        </div>
      )}

      <FloatingTools
        basemap={basemap}
        onChangeBasemap={setBasemap}
        apiKeys={apiKeys}
        isDark={theme.isDark}
        drawerExpanded={drawerExpanded}
        isLocating={isLocating}
        onZoomIn={() => mapRef.current?.zoomIn()}
        onZoomOut={() => mapRef.current?.zoomOut()}
        onLocateMe={handleLocateMe}
        onResetNorth={() => mapRef.current?.resetNorth()}
        onFitRoute={() => mapRef.current?.fitRoute()}
      />

      <ElevationDrawer
        segments={activeSegments}
        comparisonSeries={comparisonSeries}
        accentColor={activeColor}
        activeLabel={variants.length > 0 ? (activeVariant ? activeVariant.name : 'Main') : undefined}
        waypointCount={waypoints.length}
        sport={meta.sport}
        unit={unit}
        onToggleUnit={handleToggleUnit}
        expanded={drawerExpanded}
        onToggleExpanded={() => setDrawerExpanded((v) => !v)}
        onHoverPoint={setHoverSample}
      />

      <SetupModal
        open={setupOpen}
        onClose={() => setSetupOpen(false)}
        profile={profile}
        themePreference={theme.preference}
        systemTheme={theme.systemTheme}
        onChangeTheme={theme.setPreference}
        transportMode={transportMode}
        connectionState={connectionState}
        onSaveProfile={(p) => {
          onSaveProfile(p);
          showToast(`Saved profile as ${p.name}`);
        }}
      />

      <ExportModal
        open={exportOpen}
        onClose={() => setExportOpen(false)}
        meta={exportMeta}
        segments={activeSegments}
        comments={comments}
        unit={unit}
        onExported={(message) => showToast(message)}
      />

      <RoutesModal
        open={routesOpen}
        onClose={() => setRoutesOpen(false)}
        currentRoomId={roomId}
        routes={savedRoutes.routes}
        unit={unit}
        user={savedRoutes.user}
        authLoading={savedRoutes.authLoading}
        syncing={savedRoutes.syncing}
        isCloudEnabled={savedRoutes.isCloudEnabled}
        onSelectRoom={onSelectRoom}
        onCreateNewRoom={onCreateNewRoom}
        onTogglePin={savedRoutes.togglePin}
        onRemoveRoute={savedRoutes.removeRoute}
        onSendMagicLink={savedRoutes.sendMagicLink}
        onVerifyEmailCode={savedRoutes.verifyEmailCode}
        onSignOut={savedRoutes.signOut}
        onRefreshCloud={savedRoutes.refreshCloud}
        onNotify={showToast}
      />

      {toast && (
        <div className="toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </main>
  );
}

export default function App() {
  const isPrivacyRoute =
    typeof window !== 'undefined' &&
    window.location.pathname.replace(/\/+$/, '') === '/privacy';
  const [roomId, setRoomId] = useState<string>(() =>
    isPrivacyRoute ? '' : resolveRoomIdFromUrl()
  );
  const [profile, setProfile] = useState<UserProfile>(() => loadUserProfile());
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
    window.history.pushState({}, '', url.toString());
    setRoomId(nextRoomId);
  }, []);

  const handleCreateNewRoom = useCallback(() => {
    const freshId = generateRoomId();
    handleSelectRoom(freshId);
  }, [handleSelectRoom]);

  const handleSaveProfile = useCallback((next: UserProfile) => {
    saveUserProfile(next);
    setProfile(next);
  }, []);

  if (isPrivacyRoute) {
    return <PrivacyPage />;
  }

  const hasValidLiveblocksKey =
    apiKeys.liveblocksPublicKey.startsWith('pk_dev_') ||
    apiKeys.liveblocksPublicKey.startsWith('pk_prod_');

  if (hasValidLiveblocksKey) {
    return (
      <SyncErrorBoundary
        onResetToLocal={() => {
          const cleared = { ...apiKeys, liveblocksPublicKey: '' };
          setApiKeys(cleared);
        }}
      >
        <LiveblocksRoomShell
          key={`${roomId}:${apiKeys.liveblocksPublicKey}`}
          roomId={roomId}
          publicKey={apiKeys.liveblocksPublicKey}
          profile={profile}
        >
          <RouteStudioWorkspace
            roomId={roomId}
            profile={profile}
            apiKeys={apiKeys}
            onSaveProfile={handleSaveProfile}
            theme={theme}
            savedRoutes={savedRoutes}
            onSelectRoom={handleSelectRoom}
            onCreateNewRoom={handleCreateNewRoom}
          />
        </LiveblocksRoomShell>
      </SyncErrorBoundary>
    );
  }

  return (
    <LocalRoomShell key={roomId} roomId={roomId} profile={profile}>
      <RouteStudioWorkspace
        roomId={roomId}
        profile={profile}
        apiKeys={apiKeys}
        onSaveProfile={handleSaveProfile}
        theme={theme}
        savedRoutes={savedRoutes}
        onSelectRoom={handleSelectRoom}
        onCreateNewRoom={handleCreateNewRoom}
      />
    </LocalRoomShell>
  );
}
