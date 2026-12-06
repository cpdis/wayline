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
  loadApiKeys,
  loadDistanceUnit,
  loadUserProfile,
  resolveRoomIdFromUrl,
  saveApiKeys,
  saveDistanceUnit,
  saveUserProfile,
} from './lib/config';
import { getCachedSegment, routeSegment } from './lib/routing';
import { useRoomSync } from './sync/RoomContext';
import { LiveblocksRoomShell } from './sync/LiveblocksAdapter';
import { LocalRoomShell } from './sync/LocalAdapter';
import { TopHud } from './components/TopHud';
import { FloatingTools } from './components/FloatingTools';
import { ElevationDrawer } from './components/ElevationDrawer';
import { MapCanvas, type MapCanvasHandle } from './components/MapCanvas';
import { SetupModal } from './components/SetupModal';
import { ExportModal } from './components/ExportModal';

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
            <div className="loading-title">Could not connect to Liveblocks Cloud</div>
            <div style={{ fontSize: 12.5, color: 'var(--ink-600)', lineHeight: 1.5 }}>
              {this.state.error.message || 'Please double-check your Liveblocks public key (pk_dev_... or pk_prod_...).'}
            </div>
            <button
              type="button"
              className="hud-btn primary"
              onClick={() => {
                this.setState({ error: null });
                this.props.onResetToLocal();
              }}
            >
              Switch to Local Mode &amp; Edit Keys
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function RouteStudioWorkspace({
  profile,
  apiKeys,
  onSaveProfile,
  onSaveApiKeys,
}: {
  profile: UserProfile;
  apiKeys: ApiKeysConfig;
  onSaveProfile: (profile: UserProfile) => void;
  onSaveApiKeys: (keys: ApiKeysConfig) => void;
}) {
  const {
    meta,
    waypoints,
    comments,
    others,
    transportMode,
    updatePresence,
    undo,
    redo,
  } = useRoomSync();

  const mapRef = useRef<MapCanvasHandle | null>(null);

  const [activeTool, setActiveTool] = useState<ActiveTool>('draw');
  const [basemap, setBasemap] = useState<BasemapId>('outdoors');
  const [unit, setUnit] = useState<DistanceUnit>(() => loadDistanceUnit());
  const [drawerExpanded, setDrawerExpanded] = useState(true);
  const [followingId, setFollowingId] = useState<string | number | null>(null);
  const [hoverSample, setHoverSample] = useState<ElevationSample | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const [segments, setSegments] = useState<RouteSegment[]>([]);
  const [isRouting, setIsRouting] = useState(false);

  const showToast = useCallback((message: string) => {
    setToast(message);
  }, []);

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

  // Hydrate routed segments whenever waypoints, sport, or routing keys change
  useEffect(() => {
    if (waypoints.length < 2) {
      setSegments([]);
      setIsRouting(false);
      return;
    }

    const controller = new AbortController();
    const pairs = waypoints.slice(1).map((to, idx) => ({
      from: waypoints[idx],
      to,
      mode: to.modeFromPrev,
    }));

    // Paint cached legs immediately for instant responsiveness
    const immediate: RouteSegment[] = [];
    let allCached = true;
    for (const pair of pairs) {
      const hit = getCachedSegment(pair.from, pair.to, pair.mode, meta.sport, apiKeys);
      if (hit) immediate.push(hit);
      else allCached = false;
    }
    if (immediate.length === pairs.length) {
      setSegments(immediate);
      setIsRouting(false);
      return;
    }

    setIsRouting(!allCached);

    Promise.all(
      pairs.map((pair) =>
        routeSegment(
          pair.from,
          pair.to,
          pair.mode,
          meta.sport,
          apiKeys,
          controller.signal
        )
      )
    )
      .then((resolved) => {
        if (!controller.signal.aborted) {
          setSegments(resolved);
          setIsRouting(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setIsRouting(false);
        }
      });

    return () => controller.abort();
  }, [waypoints, meta.sport, apiKeys]);

  const handleCopyShareLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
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
        apiKeys={apiKeys}
        segments={segments}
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
        hasWaypoints={waypoints.length >= 2}
        isRouting={isRouting}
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
        <div className="empty-hint">
          <Sparkles size={14} style={{ color: 'var(--accent)' }} />
          <span>
            Click anywhere on the map to start a route · Press <span className="kbd">C</span> to
            drop a comment pin
          </span>
        </div>
      )}

      <FloatingTools
        basemap={basemap}
        onChangeBasemap={setBasemap}
        apiKeys={apiKeys}
        drawerExpanded={drawerExpanded}
        onZoomIn={() => mapRef.current?.zoomIn()}
        onZoomOut={() => mapRef.current?.zoomOut()}
        onResetNorth={() => mapRef.current?.resetNorth()}
        onFitRoute={() => mapRef.current?.fitRoute()}
      />

      <ElevationDrawer
        segments={segments}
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
        apiKeys={apiKeys}
        onSaveProfile={(p) => {
          onSaveProfile(p);
          showToast(`Updated profile as ${p.name}`);
        }}
        onSaveApiKeys={(k) => {
          onSaveApiKeys(k);
          showToast(
            k.liveblocksPublicKey
              ? 'Saved keys — Liveblocks Cloud active!'
              : 'Saved API configuration'
          );
        }}
      />

      <ExportModal
        open={exportOpen}
        onClose={() => setExportOpen(false)}
        meta={meta}
        segments={segments}
        comments={comments}
        unit={unit}
        onExported={(filename) => showToast(`Exported ${filename}`)}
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
  const [roomId] = useState<string>(() => resolveRoomIdFromUrl());
  const [profile, setProfile] = useState<UserProfile>(() => loadUserProfile());
  const [apiKeys, setApiKeys] = useState<ApiKeysConfig>(() => loadApiKeys());

  const handleSaveProfile = useCallback((next: UserProfile) => {
    saveUserProfile(next);
    setProfile(next);
  }, []);

  const handleSaveApiKeys = useCallback((next: ApiKeysConfig) => {
    saveApiKeys(next);
    setApiKeys(next);
  }, []);

  const hasValidLiveblocksKey =
    apiKeys.liveblocksPublicKey.startsWith('pk_dev_') ||
    apiKeys.liveblocksPublicKey.startsWith('pk_prod_');

  if (hasValidLiveblocksKey) {
    return (
      <SyncErrorBoundary
        onResetToLocal={() => {
          const cleared = { ...apiKeys, liveblocksPublicKey: '' };
          handleSaveApiKeys(cleared);
        }}
      >
        <LiveblocksRoomShell
          key={`${roomId}:${apiKeys.liveblocksPublicKey}`}
          roomId={roomId}
          publicKey={apiKeys.liveblocksPublicKey}
          profile={profile}
        >
          <RouteStudioWorkspace
            profile={profile}
            apiKeys={apiKeys}
            onSaveProfile={handleSaveProfile}
            onSaveApiKeys={handleSaveApiKeys}
          />
        </LiveblocksRoomShell>
      </SyncErrorBoundary>
    );
  }

  return (
    <LocalRoomShell roomId={roomId} profile={profile}>
      <RouteStudioWorkspace
        profile={profile}
        apiKeys={apiKeys}
        onSaveProfile={handleSaveProfile}
        onSaveApiKeys={handleSaveApiKeys}
      />
    </LocalRoomShell>
  );
}
