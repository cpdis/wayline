import { RoomLoadingScreen } from '../components/RoomLoadingScreen';
import type { RouteVersionSnapshot } from '../../shared/routeHistory';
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
import type { TrimEnd } from '../lib/routeTrim';
import { createId } from '../lib/config';
import { serializeSegment } from '../lib/routing';
import { useEntitlements } from '../lib/entitlements';
import {
  MAIN_VARIANT_ID,
  RoomActionsContext,
  RoomDocumentContext,
  RoomPresenceStoreContext,
  type AppendWaypointInput,
  type RoomAccessActions,
  type RoomAccessOutcome,
  type RoomActionsContextValue,
  type RoomDocumentContextValue,
  type RoomVotingActions,
} from './RoomContext';
import {
  consumeInviteFromLocation,
  editInviteLink,
  ownerAction,
  requestRoomTicket,
  RoomAccessError,
  roomSocketUrl,
  setRoomVoting,
  viewLinkFor,
  wantsViewMode,
} from './cloudflare/roomAccess';
import { toAvatarRef } from '../../shared/avatar';
import { createAuthReconnectGate } from './cloudflare/authReconnect';
import { guardMutations } from './cloudflare/guardMutations';
import { RouteLockProvider } from './RouteLockProvider';
import { createRoomSession, type RoomSession } from './cloudflare/roomSession';

/** What the last ticket said about this connection (not rendered, so kept in a ref). */
interface TicketInfo {
  /** The server verified a signed-in user for the current socket. */
  signedIn: boolean;
  /** False when the server runs without tickets (local dev): there is no identity to refresh. */
  ticketed: boolean;
}

async function accessOutcome<T extends object>(run: () => Promise<T>): Promise<RoomAccessOutcome<T>> {
  try {
    return { ok: true, ...(await run()) };
  } catch (err) {
    if (err instanceof RoomAccessError) return { ok: false, code: err.code, message: err.message };
    return { ok: false, code: 'unavailable', message: 'Something went wrong. Please try again.' };
  }
}

interface CloudflareRoomShellProps {
  roomId: string;
  profile: UserProfile;
  children: React.ReactNode;
}

/**
 * Binds a synced room session to the RoomContext boundary. Mirrors LiveblocksBridge action by
 * action; the document logic itself lives in RoomDocController.
 */
function CloudflareBridge({
  roomId,
  profile,
  session,
  ticketInfo,
  onResetSession,
  children,
}: {
  roomId: string;
  profile: UserProfile;
  session: RoomSession;
  ticketInfo: React.RefObject<TicketInfo>;
  /** Replaces the session with a fresh one (new document, new ticket) without unmounting the app. */
  onResetSession: () => void;
  children: React.ReactNode;
}) {
  const { controller, presenceStore, updatePresence } = session;

  const status = useSyncExternalStore(session.subscribeStatus, session.getStatus);
  const { role, locked, isOwner, stale } = status;
  // Read at call time from the session, so an action racing a role change sees the current role.
  const canEdit = useCallback(() => session.getStatus().role === 'edit', [session]);

  // The server refused one of our writes (the role changed under us): start from its state again.
  useEffect(() => {
    if (stale) onResetSession();
  }, [stale, onResetSession]);

  // Signing in or out changes who the socket should be: reconnect once so the ticket reflects it.
  const { loading: authLoading, signedIn } = useEntitlements();
  const [authReconnectGate] = useState(createAuthReconnectGate);
  useEffect(() => {
    const info = ticketInfo.current;
    const reconnect = authReconnectGate({
      authLoading,
      signedIn,
      synced: status.synced,
      ticketed: info.ticketed,
      ticketSignedIn: info.signedIn,
    });
    if (reconnect) onResetSession();
  }, [authLoading, signedIn, status.synced, ticketInfo, onResetSession, authReconnectGate]);

  const accessActions: RoomAccessActions = useMemo(() => {
    const changeLock = (action: 'lock' | 'unlock' | 'release') =>
      accessOutcome(async () => {
        const view = await ownerAction(roomId, action);
        // Connected sockets hear about it from the room; this socket only counts as the owner's if
        // it was opened signed in, so otherwise reconnect to pick up the verified identity.
        if (view.isOwner && !ticketInfo.current.signedIn) onResetSession();
        return {};
      });
    return {
      lockRoom: () => changeLock('lock'),
      unlockRoom: () => changeLock('unlock'),
      releaseRoomOwnership: () => changeLock('release'),
      getViewLink: () => viewLinkFor(roomId),
      getEditInviteLink: (options) =>
        accessOutcome(async () => ({ url: (await editInviteLink(roomId, options)).url })),
    };
  }, [roomId, ticketInfo, onResetSession]);
  // Votes travel beside the document, not in it: the cast goes over the socket (so it works for
  // view-only guests too), the mode toggle over HTTP with the user's sign-in.
  const voting = useSyncExternalStore(session.voting.subscribe, session.voting.getSnapshot);
  const votingActions: RoomVotingActions = useMemo(
    () => ({
      castVote: (variantId, on) => session.castVote(variantId, on),
      setVotingEnabled: (enabled) =>
        accessOutcome(async () => {
          await setRoomVoting(roomId, { enabled });
          return {};
        }),
      clearVotes: () =>
        accessOutcome(async () => {
          await setRoomVoting(roomId, { clear: true });
          return {};
        }),
    }),
    [roomId, session]
  );
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const history = useSyncExternalStore(controller.subscribeHistory, controller.getHistory);
  const { meta, mainWaypoints, variants, comments, sharedSegments } = snapshot;

  const [selectedVariantId, setSelectedVariantId] = useState<string>(MAIN_VARIANT_ID);

  const profileRef = useRef(profile);

  const prevProfileRef = useRef(profile);
  useEffect(() => {
    if (
      prevProfileRef.current.name !== profile.name ||
      prevProfileRef.current.color !== profile.color ||
      prevProfileRef.current.avatar !== profile.avatar
    ) {
      prevProfileRef.current = profile;
      updatePresence({
        userId: profile.userId,
        name: profile.name,
        color: profile.color,
        avatar: toAvatarRef(profile.avatar),
      });
    }
  }, [profile, updatePresence]);

  const activeVariant = useMemo(() => {
    if (meta.chaosMode || selectedVariantId === MAIN_VARIANT_ID) return null;
    return variants.find((v) => v.id === selectedVariantId) ?? null;
  }, [meta.chaosMode, selectedVariantId, variants]);

  const routeLocked = meta.routeLocked;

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

  const setRouteLocked = useCallback(
    (nextLocked: boolean) => controller.setRouteLocked(nextLocked),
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
        ...(prefs?.preferRoads !== undefined ? { preferRoads: prefs.preferRoads } : {}),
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
  const appendWaypoints = useCallback(
    (points: AppendWaypointInput[]) => controller.appendWaypoints(activeVariantIdRef.current, points),
    [controller]
  );
  const insertWaypoints = useCallback(
    (beforeId: string, points: AppendWaypointInput[], nextMode?: RoutingMode) =>
      controller.insertWaypoints(activeVariantIdRef.current, beforeId, points, nextMode),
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
  const keepRouteSection = useCallback(
    (from: TrimEnd, to: TrimEnd) => controller.keepRouteSection(activeVariantIdRef.current, from, to),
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
  const restoreRouteVersion = useCallback(
    (version: RouteVersionSnapshot) => controller.restoreMainRoute(version),
    [controller]
  );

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
      role,
      isOwner,
      locked,
      accessControl: true,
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
      voting,
    }),
    [
      voting,
      roomId,
      role,
      isOwner,
      locked,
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
    () =>
      guardMutations(
        {
      ...accessActions,
      ...votingActions,
      updatePresence,
      setTitle,
      setSport,
      setDefaultMode,
      setPreferLaneways,
      setPreferRoads,
      setRouteLocked,
      setChaosMode,
      setActiveVariantId,
      createVariant,
      renameVariant,
      deleteVariant,
      adoptVariantAsMain,
      addWaypoint,
      appendWaypoints,
      insertWaypoints,
      insertWaypointAt,
      moveWaypoint,
      removeWaypoint,
      keepRouteSection,
      setWaypointMode,
      reverseRoute,
      makeOutAndBack,
      closeLoop,
      clearRoute,
      restoreRouteVersion,
      cacheSegments,
      addComment,
      replyComment,
      toggleResolveComment,
      deleteComment,
      undo,
      redo,
        },
        canEdit
      ),
    [
      canEdit,
      accessActions,
      votingActions,
      updatePresence,
      setTitle,
      setSport,
      setDefaultMode,
      setPreferLaneways,
      setPreferRoads,
      setRouteLocked,
      setChaosMode,
      setActiveVariantId,
      createVariant,
      renameVariant,
      deleteVariant,
      adoptVariantAsMain,
      addWaypoint,
      appendWaypoints,
      insertWaypoints,
      insertWaypointAt,
      moveWaypoint,
      removeWaypoint,
      keepRouteSection,
      setWaypointMode,
      reverseRoute,
      makeOutAndBack,
      closeLoop,
      clearRoute,
      restoreRouteVersion,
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
        <RoomDocumentContext.Provider value={docValue}>
          <RouteLockProvider locked={routeLocked}>{children}</RouteLockProvider>
        </RoomDocumentContext.Provider>
      </RoomActionsContext.Provider>
    </RoomPresenceStoreContext.Provider>
  );
}

/** Shows the loading screen until the first server state arrives (what Suspense did for Liveblocks). */
function SessionGate({
  roomId,
  profile,
  session,
  ticketInfo,
  onResetSession,
  children,
}: {
  roomId: string;
  profile: UserProfile;
  session: RoomSession;
  ticketInfo: React.RefObject<TicketInfo>;
  onResetSession: () => void;
  children: React.ReactNode;
}) {
  const status = useSyncExternalStore(session.subscribeStatus, session.getStatus);
  if (status.fatalError) {
    // Handled by the app's SyncErrorBoundary, like a Liveblocks connection failure.
    throw new Error(status.fatalError);
  }
  if (!status.synced) return <RoomLoadingScreen />;
  return (
    <CloudflareBridge
      roomId={roomId}
      profile={profile}
      session={session}
      ticketInfo={ticketInfo}
      onResetSession={onResetSession}
    >
      {children}
    </CloudflareBridge>
  );
}

/**
 * Realtime room over Cloudflare Durable Objects + Yjs. Drop-in peer of LiveblocksRoomShell
 * behind the RoomContext boundary; selected at build time by VITE_SYNC_TRANSPORT=cloudflare.
 */
export function CloudflareRoomShell({ roomId, profile, children }: CloudflareRoomShellProps) {
  /** The session being rendered. A replacement takes over only once it has synced. */
  const [session, setSession] = useState<RoomSession | null>(null);
  const ticketInfo = useRef<TicketInfo>({ signedIn: false, ticketed: false });
  const startSessionRef = useRef<() => void>(() => {});
  const resetSession = useCallback(() => startSessionRef.current(), []);

  const profileRef = useRef(profile);
  useEffect(() => {
    profileRef.current = profile;
  }, [profile]);

  // Sessions live in an effect (not a state initialiser) so StrictMode's double mount cannot leak a socket.
  useEffect(() => {
    let active: RoomSession | null = null;
    /** A replacement that has not synced yet, with the way to abandon it. */
    let pending: { session: RoomSession; cancel: () => void } | null = null;

    const start = () => {
      const p = profileRef.current;
      // An invite link's token leaves the address bar before anything else can read the URL.
      consumeInviteFromLocation(roomId);
      const viewMode = wantsViewMode();
      const next = createRoomSession(
        // Every (re)connection needs its own ticket: they are single-use and last 60 seconds.
        async () => {
          const ticket = await requestRoomTicket(roomId, p.userId, { viewMode });
          ticketInfo.current = { signedIn: ticket.signedIn, ticketed: ticket.ticket !== null };
          return roomSocketUrl(roomId, ticket);
        },
        p,
        {},
        viewMode
      );

      // A newer replacement supersedes one that is still connecting.
      pending?.cancel();
      pending = null;

      const promote = () => {
        const previous = active;
        active = next;
        setSession(next);
        previous?.destroy();
      };
      if (active === null) {
        promote();
        return;
      }
      // Replacing a live session (role change, sign-in): the old one stays on screen until the
      // new one has the document, so the app is never unmounted.
      const unsubscribe = next.subscribeStatus(() => {
        const { synced, fatalError } = next.getStatus();
        if (pending?.session !== next || !(synced || fatalError)) return;
        pending = null;
        unsubscribe();
        promote();
      });
      pending = {
        session: next,
        cancel: () => {
          unsubscribe();
          next.destroy();
        },
      };
    };

    // An invite link opened while already in the room only changes the fragment (no page load):
    // take the token and reconnect with it.
    const onHashChange = () => {
      if (consumeInviteFromLocation(roomId)) start();
    };
    window.addEventListener('hashchange', onHashChange);

    startSessionRef.current = start;
    start();
    return () => {
      window.removeEventListener('hashchange', onHashChange);
      startSessionRef.current = () => {};
      pending?.cancel();
      pending = null;
      active?.destroy();
      active = null;
      setSession(null);
    };
  }, [roomId]);

  if (!session) return <RoomLoadingScreen />;
  return (
    <SessionGate
      roomId={roomId}
      profile={profile}
      session={session}
      ticketInfo={ticketInfo}
      onResetSession={resetSession}
    >
      {children}
    </SessionGate>
  );
}
