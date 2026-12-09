import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type {
  MapComment,
  RouteSegment,
  RouteVariant,
  RoutingMode,
  RoutingPreferences,
  Sport,
  UserProfile,
  Waypoint,
} from '../types/route';
import { createId } from '../lib/config';
import { serializeSegment } from '../lib/routing';
import {
  MAIN_VARIANT_ID,
  RoomActionsContext,
  RoomDocumentContext,
  RoomPresenceStoreContext,
  type RoomActionsContextValue,
  type RoomDocumentContextValue,
} from './RoomContext';
import { createRoomSession, roomSocketUrl, type RoomSession } from './cloudflare/roomSession';

interface CloudflareRoomShellProps {
  roomId: string;
  profile: UserProfile;
  children: React.ReactNode;
}

function RoomLoadingScreen({ roomId }: { roomId: string }) {
  return (
    <div className="loading-screen">
      <div className="loading-card">
        <div className="spinner" />
        <div>
          <div className="loading-title">Connecting to live room…</div>
          <div className="loading-sub">Room {roomId}</div>
        </div>
      </div>
    </div>
  );
}

/**
 * Binds a synced room session to the RoomContext boundary. Mirrors LiveblocksBridge action by
 * action; the document logic itself lives in RoomDocController.
 */
function CloudflareBridge({
  roomId,
  profile,
  session,
  children,
}: {
  roomId: string;
  profile: UserProfile;
  session: RoomSession;
  children: React.ReactNode;
}) {
  const { controller, presenceStore, updatePresence } = session;

  const status = useSyncExternalStore(session.subscribeStatus, session.getStatus);
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const history = useSyncExternalStore(controller.subscribeHistory, controller.getHistory);
  const { meta, mainWaypoints, variants, comments, sharedSegments } = snapshot;

  const [selectedVariantId, setSelectedVariantId] = useState<string>(MAIN_VARIANT_ID);

  const profileRef = useRef(profile);

  const prevProfileRef = useRef(profile);
  useEffect(() => {
    if (
      prevProfileRef.current.name !== profile.name ||
      prevProfileRef.current.color !== profile.color
    ) {
      prevProfileRef.current = profile;
      updatePresence({
        userId: profile.userId,
        name: profile.name,
        color: profile.color,
      });
    }
  }, [profile, updatePresence]);

  const activeVariant = useMemo(() => {
    if (meta.chaosMode || selectedVariantId === MAIN_VARIANT_ID) return null;
    return variants.find((v) => v.id === selectedVariantId) ?? null;
  }, [meta.chaosMode, selectedVariantId, variants]);

  const activeVariantId = activeVariant ? activeVariant.id : MAIN_VARIANT_ID;
  const activeVariantIdRef = useRef(activeVariantId);

  const waypoints = activeVariant ? activeVariant.waypoints : mainWaypoints;
  const waypointsRef = useRef(waypoints);
  const variantsLengthRef = useRef(variants.length);

  useEffect(() => {
    profileRef.current = profile;
    activeVariantIdRef.current = activeVariantId;
    waypointsRef.current = waypoints;
    variantsLengthRef.current = variants.length;
  });

  // Reset selectedVariantId cleanly if the selected variant was deleted remotely
  if (selectedVariantId !== MAIN_VARIANT_ID && !variants.some((v) => v.id === selectedVariantId)) {
    setSelectedVariantId(MAIN_VARIANT_ID);
  }

  useEffect(() => {
    if (presenceStore.getSelf().activeVariantId !== activeVariantId) {
      updatePresence({ activeVariantId });
    }
  }, [activeVariantId, presenceStore, updatePresence]);

  const setActiveVariantId = useCallback(
    (id: string) => {
      setSelectedVariantId(id);
      updatePresence({ activeVariantId: id });
    },
    [updatePresence]
  );

  const setTitle = useCallback((title: string) => controller.setTitle(title), [controller]);
  const setSport = useCallback((sport: Sport) => controller.setSport(sport), [controller]);
  const setDefaultMode = useCallback(
    (mode: RoutingMode) => controller.setDefaultMode(mode),
    [controller]
  );
  const setPreferLaneways = useCallback(
    (enabled: boolean) => controller.setPreferLaneways(enabled),
    [controller]
  );
  const setPreferRoads = useCallback(
    (enabled: boolean) => controller.setPreferRoads(enabled),
    [controller]
  );

  const setChaosMode = useCallback(
    (enabled: boolean) => {
      controller.setChaosMode(enabled);
      if (enabled) {
        setSelectedVariantId(MAIN_VARIANT_ID);
        updatePresence({ activeVariantId: MAIN_VARIANT_ID });
      }
    },
    [controller, updatePresence]
  );

  const createVariant = useCallback(
    (fromWaypoints?: Waypoint[], customName?: string, prefs?: RoutingPreferences): string => {
      const id = createId('var');
      const source = fromWaypoints ?? waypointsRef.current;
      const cloned: Waypoint[] = source.map((wp) => ({
        id: createId('wp'),
        lng: wp.lng,
        lat: wp.lat,
        modeFromPrev: wp.modeFromPrev,
      }));
      const p = profileRef.current;
      const firstName = p.name.split(/\s+/)[0] || 'Alt';
      const defaultName = customName?.trim() || `${firstName} #${variantsLengthRef.current + 1}`;
      const variant: RouteVariant = {
        id,
        name: defaultName,
        color: p.color,
        authorId: p.userId,
        authorName: p.name,
        createdAt: Date.now(),
        waypoints: cloned,
        ...(prefs?.preferLaneways !== undefined ? { preferLaneways: prefs.preferLaneways } : {}),
        ...(prefs?.preferHills !== undefined ? { preferHills: prefs.preferHills } : {}),
      };
      controller.createVariant(variant);
      setSelectedVariantId(id);
      updatePresence({ activeVariantId: id });
      return id;
    },
    [controller, updatePresence]
  );

  const renameVariant = useCallback(
    (id: string, name: string) => controller.renameVariant(id, name),
    [controller]
  );

  const deleteVariant = useCallback(
    (id: string) => {
      controller.deleteVariant(id);
      if (activeVariantIdRef.current === id) {
        setSelectedVariantId(MAIN_VARIANT_ID);
        updatePresence({ activeVariantId: MAIN_VARIANT_ID });
      }
    },
    [controller, updatePresence]
  );

  const adoptVariantAsMain = useCallback(
    (id: string) => {
      controller.adoptVariantAsMain(id);
      setSelectedVariantId(MAIN_VARIANT_ID);
      updatePresence({ activeVariantId: MAIN_VARIANT_ID });
    },
    [controller, updatePresence]
  );

  const addWaypoint = useCallback(
    (lng: number, lat: number, mode?: RoutingMode) =>
      controller.addWaypoint(activeVariantIdRef.current, lng, lat, mode),
    [controller]
  );
  const insertWaypointAt = useCallback(
    (index: number, lng: number, lat: number, mode?: RoutingMode) =>
      controller.insertWaypointAt(activeVariantIdRef.current, index, lng, lat, mode),
    [controller]
  );
  const moveWaypoint = useCallback(
    (id: string, lng: number, lat: number) =>
      controller.moveWaypoint(activeVariantIdRef.current, id, lng, lat),
    [controller]
  );
  const removeWaypoint = useCallback(
    (id: string) => controller.removeWaypoint(activeVariantIdRef.current, id),
    [controller]
  );
  const setWaypointMode = useCallback(
    (id: string, mode: RoutingMode) =>
      controller.setWaypointMode(activeVariantIdRef.current, id, mode),
    [controller]
  );
  const reverseRoute = useCallback(
    () => controller.reverseRoute(activeVariantIdRef.current),
    [controller]
  );
  const makeOutAndBack = useCallback(
    () => controller.makeOutAndBack(activeVariantIdRef.current),
    [controller]
  );
  const closeLoop = useCallback(() => controller.closeLoop(activeVariantIdRef.current), [controller]);
  const clearRoute = useCallback(() => controller.clearRoute(activeVariantIdRef.current), [controller]);

  const cacheSegments = useCallback(
    (segments: RouteSegment[], activeKeys?: string[]) => {
      if (segments.length === 0) return;
      controller.cacheSegments(segments.map(serializeSegment), activeKeys);
    },
    [controller]
  );

  const addComment = useCallback(
    (lng: number, lat: number, text: string): string => {
      const id = createId('cmt');
      const now = Date.now();
      const p = profileRef.current;
      const comment: MapComment = {
        id,
        lng,
        lat,
        resolved: false,
        createdAt: now,
        messages: [
          {
            id: createId('msg'),
            authorId: p.userId,
            authorName: p.name,
            authorColor: p.color,
            text,
            createdAt: now,
          },
        ],
      };
      controller.addComment(comment);
      return id;
    },
    [controller]
  );

  const replyComment = useCallback(
    (commentId: string, text: string) =>
      controller.replyComment(commentId, text, profileRef.current),
    [controller]
  );
  const toggleResolveComment = useCallback(
    (commentId: string) => controller.toggleResolveComment(commentId),
    [controller]
  );
  const deleteComment = useCallback(
    (commentId: string) => controller.deleteComment(commentId),
    [controller]
  );

  const undo = useCallback(() => controller.undo(), [controller]);
  const redo = useCallback(() => controller.redo(), [controller]);

  const { connectionState } = status;
  const { canUndo, canRedo } = history;

  const docValue: RoomDocumentContextValue = useMemo(
    () => ({
      roomId,
      transportMode: 'cloudflare',
      connectionState,
      meta,
      waypoints,
      mainWaypoints,
      variants,
      activeVariantId,
      activeVariant,
      comments,
      sharedSegments,
      canUndo,
      canRedo,
    }),
    [
      roomId,
      connectionState,
      meta,
      waypoints,
      mainWaypoints,
      variants,
      activeVariantId,
      activeVariant,
      comments,
      sharedSegments,
      canUndo,
      canRedo,
    ]
  );

  const actionsValue: RoomActionsContextValue = useMemo(
    () => ({
      updatePresence,
      setTitle,
      setSport,
      setDefaultMode,
      setPreferLaneways,
      setPreferRoads,
      setChaosMode,
      setActiveVariantId,
      createVariant,
      renameVariant,
      deleteVariant,
      adoptVariantAsMain,
      addWaypoint,
      insertWaypointAt,
      moveWaypoint,
      removeWaypoint,
      setWaypointMode,
      reverseRoute,
      makeOutAndBack,
      closeLoop,
      clearRoute,
      cacheSegments,
      addComment,
      replyComment,
      toggleResolveComment,
      deleteComment,
      undo,
      redo,
    }),
    [
      updatePresence,
      setTitle,
      setSport,
      setDefaultMode,
      setPreferLaneways,
      setPreferRoads,
      setChaosMode,
      setActiveVariantId,
      createVariant,
      renameVariant,
      deleteVariant,
      adoptVariantAsMain,
      addWaypoint,
      insertWaypointAt,
      moveWaypoint,
      removeWaypoint,
      setWaypointMode,
      reverseRoute,
      makeOutAndBack,
      closeLoop,
      clearRoute,
      cacheSegments,
      addComment,
      replyComment,
      toggleResolveComment,
      deleteComment,
      undo,
      redo,
    ]
  );

  return (
    <RoomPresenceStoreContext.Provider value={presenceStore}>
      <RoomActionsContext.Provider value={actionsValue}>
        <RoomDocumentContext.Provider value={docValue}>{children}</RoomDocumentContext.Provider>
      </RoomActionsContext.Provider>
    </RoomPresenceStoreContext.Provider>
  );
}

/** Shows the loading screen until the first server state arrives (what Suspense did for Liveblocks). */
function SessionGate({
  roomId,
  profile,
  session,
  children,
}: {
  roomId: string;
  profile: UserProfile;
  session: RoomSession;
  children: React.ReactNode;
}) {
  const status = useSyncExternalStore(session.subscribeStatus, session.getStatus);
  if (status.fatalError) {
    // Handled by the app's SyncErrorBoundary, like a Liveblocks connection failure.
    throw new Error(status.fatalError);
  }
  if (!status.synced) return <RoomLoadingScreen roomId={roomId} />;
  return (
    <CloudflareBridge roomId={roomId} profile={profile} session={session}>
      {children}
    </CloudflareBridge>
  );
}

/**
 * Realtime room over Cloudflare Durable Objects + Yjs. Drop-in peer of LiveblocksRoomShell
 * behind the RoomContext boundary; selected at build time by VITE_SYNC_TRANSPORT=cloudflare.
 */
export function CloudflareRoomShell({ roomId, profile, children }: CloudflareRoomShellProps) {
  const [session, setSession] = useState<RoomSession | null>(null);

  const profileRef = useRef(profile);
  useEffect(() => {
    profileRef.current = profile;
  }, [profile]);

  // Sessions live in an effect (not a state initialiser) so StrictMode's double mount cannot leak a socket.
  useEffect(() => {
    const p = profileRef.current;
    const next = createRoomSession(roomSocketUrl(roomId, p.userId), p);
    setSession(next);
    return () => {
      next.destroy();
      setSession((current) => (current === next ? null : current));
    };
  }, [roomId]);

  if (!session) return <RoomLoadingScreen roomId={roomId} />;
  return (
    <SessionGate roomId={roomId} profile={profile} session={session}>
      {children}
    </SessionGate>
  );
}
