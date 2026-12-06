import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { LiveList, LiveMap, type LiveObject, type Lson } from '@liveblocks/client';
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
  RouteSegment,
  RoutingMode,
  Sport,
  SyncedRouteSegment,
  UserPresence,
  UserProfile,
  Waypoint,
} from '../types/route';
import { createId } from '../lib/config';
import { deserializeSegment, serializeSegment } from '../lib/routing';
import { RoomSyncContext, type ConnectionState, type RoomSyncContextValue } from './RoomContext';

const MAX_SYNCED_SEGMENTS = 80;
const PRUNE_TARGET_SEGMENTS = 60;

/**
 * Ensures waypointOrder is a CRDT LiveList, transparently migrating
 * any legacy rooms that stored waypointOrder as a plain JSON array.
 */
function ensureWaypointOrderList(
  storage: LiveObject<Liveblocks['Storage']>
): LiveList<Lson> {
  const current = storage.get('waypointOrder') as unknown;
  if (current instanceof LiveList) return current as LiveList<Lson>;
  const items: Lson[] = Array.isArray(current)
    ? current.filter((v): v is string => typeof v === 'string')
    : [];
  const migrated = new LiveList<Lson>(items);
  storage.set('waypointOrder', migrated);
  return migrated;
}

/**
 * Ensures segmentCache exists as a LiveMap even for rooms created before shared caching.
 */
function ensureSegmentCacheMap(
  storage: LiveObject<Liveblocks['Storage']>
): LiveMap<string, SyncedRouteSegment> {
  const current = storage.get('segmentCache') as unknown;
  if (current instanceof LiveMap) return current;
  const created = new LiveMap<string, SyncedRouteSegment>();
  storage.set('segmentCache', created);
  return created;
}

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
    const order = root.waypointOrder ?? [];
    for (const id of order) {
      if (typeof id !== 'string') continue;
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

  const rawSegmentCache = useStorage((root) => root.segmentCache);
  const decodedCacheRef = useRef<Map<string, RouteSegment>>(new Map());

  const sharedSegments: Record<string, RouteSegment> = useMemo(() => {
    const out: Record<string, RouteSegment> = {};
    if (!rawSegmentCache) return out;
    const entries: [string, SyncedRouteSegment][] =
      rawSegmentCache instanceof Map
        ? Array.from(rawSegmentCache.entries())
        : Object.entries(rawSegmentCache as Record<string, SyncedRouteSegment>);

    const decoded = decodedCacheRef.current;
    for (const [key, raw] of entries) {
      if (!raw || typeof raw.encodedPath !== 'string') continue;
      let seg = decoded.get(key);
      if (!seg) {
        seg = deserializeSegment(raw);
        if (decoded.size > 300) {
          const oldest = decoded.keys().next().value;
          if (oldest) decoded.delete(oldest);
        }
        decoded.set(key, seg);
      }
      out[key] = seg;
    }
    return out;
  }, [rawSegmentCache]);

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
      const order = ensureWaypointOrderList(storage);
      order.push(id);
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
      const order = ensureWaypointOrderList(storage);
      const clamped = Math.max(0, Math.min(order.length, index));
      order.insert(id, clamped);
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
    const order = ensureWaypointOrderList(storage);
    // Delete all matching occurrences from the end so indices stay valid
    for (let i = order.length - 1; i >= 0; i--) {
      if (order.get(i) === id) {
        order.delete(i);
      }
    }
  }, []);

  const setWaypointMode = useMutation(({ storage }, id: string, mode: RoutingMode) => {
    const map = storage.get('waypointsById');
    const existing = map.get(id);
    if (!existing) return;
    map.set(id, { ...existing, modeFromPrev: mode });
  }, []);

  const reverseRoute = useMutation(({ storage }) => {
    const order = ensureWaypointOrderList(storage);
    if (order.length < 2) return;
    // In-place CRDT reverse via LiveList.move
    for (let i = 0; i < order.length - 1; i++) {
      order.move(order.length - 1, i);
    }
  }, []);

  const makeOutAndBack = useMutation(({ storage }) => {
    const order = ensureWaypointOrderList(storage);
    const snapshot = [...order].filter((v): v is string => typeof v === 'string');
    if (snapshot.length < 2) return;
    const map = storage.get('waypointsById');

    for (let i = snapshot.length - 2; i >= 0; i--) {
      const src = map.get(snapshot[i]);
      const next = map.get(snapshot[i + 1]);
      if (!src) continue;
      const newId = createId('wp');
      map.set(newId, {
        id: newId,
        lng: src.lng,
        lat: src.lat,
        modeFromPrev: next?.modeFromPrev ?? src.modeFromPrev,
      });
      order.push(newId);
    }
  }, []);

  const closeLoop = useMutation(({ storage }) => {
    const order = ensureWaypointOrderList(storage);
    if (order.length < 2) return;
    const firstId = order.get(0);
    if (typeof firstId !== 'string') return;
    const map = storage.get('waypointsById');
    const first = map.get(firstId);
    if (!first) return;
    const newId = createId('wp');
    map.set(newId, {
      id: newId,
      lng: first.lng,
      lat: first.lat,
      modeFromPrev: storage.get('defaultMode'),
    });
    order.push(newId);
  }, []);

  const clearRoute = useMutation(({ storage }) => {
    const order = ensureWaypointOrderList(storage);
    const map = storage.get('waypointsById');
    for (const id of [...order]) {
      if (typeof id === 'string') map.delete(id);
    }
    order.clear();
  }, []);

  const cacheSegmentsMut = useMutation(
    ({ storage }, serialized: SyncedRouteSegment[], activeKeys?: string[]) => {
      const cache = ensureSegmentCacheMap(storage);
      for (const seg of serialized) {
        if (!cache.has(seg.key)) {
          cache.set(seg.key, seg);
        }
      }
      if (cache.size > MAX_SYNCED_SEGMENTS) {
        const activeSet = new Set(activeKeys ?? []);
        for (const key of Array.from(cache.keys())) {
          if (cache.size <= PRUNE_TARGET_SEGMENTS) break;
          if (!activeSet.has(key)) {
            cache.delete(key);
          }
        }
      }
    },
    []
  );

  const cacheSegments = useCallback(
    (segments: RouteSegment[], activeKeys?: string[]) => {
      if (segments.length === 0) return;
      const serialized = segments.map(serializeSegment);
      // Pause history so writing cached geometry never pollutes Undo/Redo
      history.pause();
      try {
        cacheSegmentsMut(serialized, activeKeys);
      } finally {
        history.resume();
      }
    },
    [cacheSegmentsMut, history]
  );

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
      sharedSegments,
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
      cacheSegments,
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
      sharedSegments,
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
      cacheSegments,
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
          waypointOrder: new LiveList<Lson>([]),
          waypointsById: new LiveMap<string, Waypoint>(),
          comments: new LiveMap<string, MapComment>(),
          segmentCache: new LiveMap<string, SyncedRouteSegment>(),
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
