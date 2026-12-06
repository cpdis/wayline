import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { LiveMap } from '@liveblocks/client';
import {
  ClientSideSuspense,
  LiveblocksProvider,
  RoomProvider,
  useCanRedo,
  useCanUndo,
  useErrorListener,
  useHistory,
  useMutation,
  useMyPresence,
  useOthers,
  useStatus,
  useStorage,
} from '@liveblocks/react/suspense';
import '../liveblocks.config';
import type {
  Collaborator,
  MapComment,
  RouteMeta,
  RoutingMode,
  Sport,
  UserPresence,
  UserProfile,
  Waypoint,
} from '../types/route';
import { createId } from '../lib/config';
import { RoomSyncContext, type ConnectionState, type RoomSyncContextValue } from './RoomContext';

interface LiveblocksRoomShellProps {
  roomId: string;
  publicKey: string;
  profile: UserProfile;
  onAuthError?: (message: string) => void;
  children: React.ReactNode;
}

function LiveblocksBridge({
  roomId,
  profile,
  onAuthError,
  children,
}: {
  roomId: string;
  profile: UserProfile;
  onAuthError?: (message: string) => void;
  children: React.ReactNode;
}) {
  const [myPresence, updateMyPresence] = useMyPresence();
  const othersRaw = useOthers();
  const status = useStatus();
  const history = useHistory();
  const canUndo = useCanUndo();
  const canRedo = useCanRedo();

  useErrorListener((err) => {
    if (onAuthError) onAuthError(err.message);
  });

  const prevProfileRef = useRef(profile);
  useEffect(() => {
    if (
      prevProfileRef.current.name !== profile.name ||
      prevProfileRef.current.color !== profile.color
    ) {
      prevProfileRef.current = profile;
      updateMyPresence({
        userId: profile.userId,
        name: profile.name,
        color: profile.color,
      });
    }
  }, [profile, updateMyPresence]);

  const title = useStorage((root) => root.title);
  const sport = useStorage((root) => root.sport);
  const defaultMode = useStorage((root) => root.defaultMode);

  const meta: RouteMeta = useMemo(
    () => ({ title, sport, defaultMode }),
    [title, sport, defaultMode]
  );

  const waypoints = useStorage((root): Waypoint[] => {
    const out: Waypoint[] = [];
    const byId = root.waypointsById;
    for (const id of root.waypointOrder) {
      const wp = byId instanceof Map ? byId.get(id) : byId[id];
      if (wp) {
        out.push({
          id: wp.id,
          lng: wp.lng,
          lat: wp.lat,
          modeFromPrev: wp.modeFromPrev,
        });
      }
    }
    return out;
  });

  const comments = useStorage((root): MapComment[] => {
    const arr: MapComment[] = [];
    const entries: MapComment[] =
      root.comments instanceof Map
        ? Array.from(root.comments.values())
        : (Object.values(root.comments) as MapComment[]);
    for (const c of entries) {
      if (!c) continue;
      arr.push({
        id: c.id,
        lng: c.lng,
        lat: c.lat,
        resolved: c.resolved,
        createdAt: c.createdAt,
        messages: c.messages.map((m) => ({
          id: m.id,
          authorId: m.authorId,
          authorName: m.authorName,
          authorColor: m.authorColor,
          text: m.text,
          createdAt: m.createdAt,
        })),
      });
    }
    arr.sort((a, b) => a.createdAt - b.createdAt);
    return arr;
  });

  const setTitle = useMutation(({ storage }, nextTitle: string) => {
    storage.set('title', nextTitle);
  }, []);

  const setSport = useMutation(({ storage }, nextSport: Sport) => {
    storage.set('sport', nextSport);
  }, []);

  const setDefaultMode = useMutation(({ storage }, mode: RoutingMode) => {
    storage.set('defaultMode', mode);
  }, []);

  const addWaypoint = useMutation(
    ({ storage }, lng: number, lat: number, mode?: RoutingMode) => {
      const activeMode = mode ?? storage.get('defaultMode');
      const id = createId('wp');
      storage.get('waypointsById').set(id, {
        id,
        lng,
        lat,
        modeFromPrev: activeMode,
      });
      const order = storage.get('waypointOrder');
      storage.set('waypointOrder', [...order, id]);
    },
    []
  );

  const insertWaypointAt = useMutation(
    ({ storage }, index: number, lng: number, lat: number, mode?: RoutingMode) => {
      const activeMode = mode ?? storage.get('defaultMode');
      const id = createId('wp');
      storage.get('waypointsById').set(id, {
        id,
        lng,
        lat,
        modeFromPrev: activeMode,
      });
      const order = [...storage.get('waypointOrder')];
      const clamped = Math.max(0, Math.min(order.length, index));
      order.splice(clamped, 0, id);
      storage.set('waypointOrder', order);
    },
    []
  );

  const moveWaypoint = useMutation(({ storage }, id: string, lng: number, lat: number) => {
    const map = storage.get('waypointsById');
    const existing = map.get(id);
    if (!existing) return;
    map.set(id, { ...existing, lng, lat });
  }, []);

  const removeWaypoint = useMutation(({ storage }, id: string) => {
    storage.get('waypointsById').delete(id);
    const order = storage.get('waypointOrder').filter((item) => item !== id);
    storage.set('waypointOrder', order);
  }, []);

  const setWaypointMode = useMutation(({ storage }, id: string, mode: RoutingMode) => {
    const map = storage.get('waypointsById');
    const existing = map.get(id);
    if (!existing) return;
    map.set(id, { ...existing, modeFromPrev: mode });
  }, []);

  const reverseRoute = useMutation(({ storage }) => {
    const order = [...storage.get('waypointOrder')];
    if (order.length < 2) return;
    order.reverse();
    storage.set('waypointOrder', order);
  }, []);

  const makeOutAndBack = useMutation(({ storage }) => {
    const order = storage.get('waypointOrder');
    if (order.length < 2) return;
    const map = storage.get('waypointsById');
    const nextOrder = [...order];

    for (let i = order.length - 2; i >= 0; i--) {
      const src = map.get(order[i]);
      const next = map.get(order[i + 1]);
      if (!src) continue;
      const newId = createId('wp');
      map.set(newId, {
        id: newId,
        lng: src.lng,
        lat: src.lat,
        modeFromPrev: next?.modeFromPrev ?? src.modeFromPrev,
      });
      nextOrder.push(newId);
    }
    storage.set('waypointOrder', nextOrder);
  }, []);

  const closeLoop = useMutation(({ storage }) => {
    const order = storage.get('waypointOrder');
    if (order.length < 2) return;
    const map = storage.get('waypointsById');
    const first = map.get(order[0]);
    if (!first) return;
    const newId = createId('wp');
    map.set(newId, {
      id: newId,
      lng: first.lng,
      lat: first.lat,
      modeFromPrev: storage.get('defaultMode'),
    });
    storage.set('waypointOrder', [...order, newId]);
  }, []);

  const clearRoute = useMutation(({ storage }) => {
    const map = storage.get('waypointsById');
    for (const id of storage.get('waypointOrder')) {
      map.delete(id);
    }
    storage.set('waypointOrder', []);
  }, []);

  const addCommentMut = useMutation(({ storage }, comment: MapComment) => {
    storage.get('comments').set(comment.id, comment);
  }, []);

  const addComment = useCallback(
    (lng: number, lat: number, text: string): string => {
      const id = createId('cmt');
      const now = Date.now();
      const comment: MapComment = {
        id,
        lng,
        lat,
        resolved: false,
        createdAt: now,
        messages: [
          {
            id: createId('msg'),
            authorId: profile.userId,
            authorName: profile.name,
            authorColor: profile.color,
            text,
            createdAt: now,
          },
        ],
      };
      addCommentMut(comment);
      return id;
    },
    [addCommentMut, profile]
  );

  const replyCommentMut = useMutation(
    ({ storage }, commentId: string, text: string, author: UserProfile) => {
      const map = storage.get('comments');
      const existing = map.get(commentId);
      if (!existing) return;
      map.set(commentId, {
        ...existing,
        messages: [
          ...existing.messages,
          {
            id: createId('msg'),
            authorId: author.userId,
            authorName: author.name,
            authorColor: author.color,
            text,
            createdAt: Date.now(),
          },
        ],
      });
    },
    []
  );

  const replyComment = useCallback(
    (commentId: string, text: string) => {
      replyCommentMut(commentId, text, profile);
    },
    [replyCommentMut, profile]
  );

  const toggleResolveComment = useMutation(({ storage }, commentId: string) => {
    const map = storage.get('comments');
    const existing = map.get(commentId);
    if (!existing) return;
    map.set(commentId, { ...existing, resolved: !existing.resolved });
  }, []);

  const deleteComment = useMutation(({ storage }, commentId: string) => {
    storage.get('comments').delete(commentId);
  }, []);

  const updatePresence = useCallback(
    (patch: Partial<UserPresence>) => {
      updateMyPresence(patch);
    },
    [updateMyPresence]
  );

  const connectionState: ConnectionState =
    status === 'connected'
      ? 'connected'
      : status === 'reconnecting'
        ? 'reconnecting'
        : 'connecting';

  const others: Collaborator[] = useMemo(
    () =>
      othersRaw.map((o) => ({
        connectionId: o.connectionId,
        isSelf: false,
        presence: o.presence,
      })),
    [othersRaw]
  );

  const collaborators: Collaborator[] = useMemo(
    () => [
      {
        connectionId: 'self',
        isSelf: true,
        presence: myPresence,
      },
      ...others,
    ],
    [myPresence, others]
  );

  const value: RoomSyncContextValue = useMemo(
    () => ({
      roomId,
      transportMode: 'liveblocks',
      connectionState,
      meta,
      waypoints,
      comments,
      myPresence,
      collaborators,
      others,
      canUndo,
      canRedo,
      updatePresence,
      setTitle,
      setSport,
      setDefaultMode,
      addWaypoint,
      insertWaypointAt,
      moveWaypoint,
      removeWaypoint,
      setWaypointMode,
      reverseRoute,
      makeOutAndBack,
      closeLoop,
      clearRoute,
      addComment,
      replyComment,
      toggleResolveComment,
      deleteComment,
      undo: () => history.undo(),
      redo: () => history.redo(),
    }),
    [
      roomId,
      connectionState,
      meta,
      waypoints,
      comments,
      myPresence,
      collaborators,
      others,
      canUndo,
      canRedo,
      updatePresence,
      setTitle,
      setSport,
      setDefaultMode,
      addWaypoint,
      insertWaypointAt,
      moveWaypoint,
      removeWaypoint,
      setWaypointMode,
      reverseRoute,
      makeOutAndBack,
      closeLoop,
      clearRoute,
      addComment,
      replyComment,
      toggleResolveComment,
      deleteComment,
      history,
    ]
  );

  return <RoomSyncContext.Provider value={value}>{children}</RoomSyncContext.Provider>;
}

export function LiveblocksRoomShell({
  roomId,
  publicKey,
  profile,
  onAuthError,
  children,
}: LiveblocksRoomShellProps) {
  const initialPresence: UserPresence = useMemo(
    () => ({
      userId: profile.userId,
      name: profile.name,
      color: profile.color,
      cursor: null,
      viewport: null,
      activeTool: 'draw',
      draggingWaypointId: null,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [roomId]
  );

  return (
    <LiveblocksProvider
      publicApiKey={publicKey}
      throttle={32}
      badgeLocation="bottom-left"
    >
      <RoomProvider
        id={`wayline:${roomId}`}
        initialPresence={initialPresence}
        initialStorage={() => ({
          title: 'Untitled Course',
          sport: 'run' as Sport,
          defaultMode: 'trail' as RoutingMode,
          waypointOrder: [],
          waypointsById: new LiveMap<string, Waypoint>(),
          comments: new LiveMap<string, MapComment>(),
        })}
      >
        <ClientSideSuspense
          fallback={
            <div className="loading-screen">
              <div className="loading-card">
                <div className="spinner" />
                <div>
                  <div className="loading-title">Connecting to Liveblocks Room…</div>
                  <div className="loading-sub">Room {roomId}</div>
                </div>
              </div>
            </div>
          }
        >
          <LiveblocksBridge roomId={roomId} profile={profile} onAuthError={onAuthError}>
            {children}
          </LiveblocksBridge>
        </ClientSideSuspense>
      </RoomProvider>
    </LiveblocksProvider>
  );
}
