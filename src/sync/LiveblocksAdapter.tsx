import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  RouteVariant,
  RoutingMode,
  RoutingPreferences,
  Sport,
  SyncedRouteSegment,
  UserPresence,
  UserProfile,
  Waypoint,
} from '../types/route';
import { createId } from '../lib/config';
import { deserializeSegment, serializeSegment } from '../lib/routing';
import {
  MAIN_VARIANT_ID,
  RoomSyncContext,
  type ConnectionState,
  type RoomSyncContextValue,
} from './RoomContext';

const MAX_SYNCED_SEGMENTS = 120;
const PRUNE_TARGET_SEGMENTS = 85;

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

/**
 * Ensures variants exists as a LiveMap even for rooms created before multi-variant routing.
 */
function ensureVariantsMap(
  storage: LiveObject<Liveblocks['Storage']>
): LiveMap<string, RouteVariant> {
  const current = storage.get('variants') as unknown;
  if (current instanceof LiveMap) return current;
  const created = new LiveMap<string, RouteVariant>();
  storage.set('variants', created);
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

  const [selectedVariantId, setSelectedVariantId] = useState<string>(MAIN_VARIANT_ID);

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
  const chaosMode = useStorage((root) => Boolean(root.chaosMode));
  const preferLaneways = useStorage((root) => Boolean(root.preferLaneways));

  const meta: RouteMeta = useMemo(
    () => ({ title, sport, defaultMode, chaosMode, preferLaneways }),
    [title, sport, defaultMode, chaosMode, preferLaneways]
  );

  const mainWaypoints = useStorage((root): Waypoint[] => {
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

  const variants = useStorage((root): RouteVariant[] => {
    const raw = root.variants;
    if (!raw) return [];
    const entries: RouteVariant[] =
      raw instanceof Map
        ? Array.from(raw.values())
        : (Object.values(raw) as RouteVariant[]);
    const arr: RouteVariant[] = [];
    for (const v of entries) {
      if (!v) continue;
      arr.push({
        id: v.id,
        name: v.name,
        color: v.color,
        authorId: v.authorId,
        authorName: v.authorName,
        createdAt: v.createdAt,
        preferLaneways: v.preferLaneways,
        preferHills: v.preferHills,
        waypoints: (v.waypoints ?? []).map((wp) => ({
          id: wp.id,
          lng: wp.lng,
          lat: wp.lat,
          modeFromPrev: wp.modeFromPrev,
        })),
      });
    }
    arr.sort((a, b) => a.createdAt - b.createdAt);
    return arr;
  });

  // Resolve effective activeVariantId: Chaos Mode always focuses Main, and deleted variants fall back to Main
  const activeVariant = useMemo(() => {
    if (chaosMode || selectedVariantId === MAIN_VARIANT_ID) return null;
    return variants.find((v) => v.id === selectedVariantId) ?? null;
  }, [chaosMode, selectedVariantId, variants]);

  const activeVariantId = activeVariant ? activeVariant.id : MAIN_VARIANT_ID;
  const activeVariantIdRef = useRef(activeVariantId);
  activeVariantIdRef.current = activeVariantId;

  useEffect(() => {
    if (myPresence.activeVariantId !== activeVariantId) {
      updateMyPresence({ activeVariantId });
    }
  }, [activeVariantId, myPresence.activeVariantId, updateMyPresence]);

  const setActiveVariantId = useCallback(
    (id: string) => {
      setSelectedVariantId(id);
      updateMyPresence({ activeVariantId: id });
    },
    [updateMyPresence]
  );

  const waypoints = activeVariant ? activeVariant.waypoints : mainWaypoints;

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
        if (decoded.size > 400) {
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

  const setPreferLaneways = useMutation(({ storage }, enabled: boolean) => {
    storage.set('preferLaneways', enabled);
  }, []);

  const setChaosModeMut = useMutation(({ storage }, enabled: boolean) => {
    storage.set('chaosMode', enabled);
  }, []);

  const setChaosMode = useCallback(
    (enabled: boolean) => {
      setChaosModeMut(enabled);
      if (enabled) {
        setSelectedVariantId(MAIN_VARIANT_ID);
        updateMyPresence({ activeVariantId: MAIN_VARIANT_ID });
      }
    },
    [setChaosModeMut, updateMyPresence]
  );

  const createVariantMut = useMutation(({ storage }, variant: RouteVariant) => {
    const map = ensureVariantsMap(storage);
    map.set(variant.id, variant);
    if (storage.get('chaosMode')) {
      storage.set('chaosMode', false);
    }
  }, []);

  const createVariant = useCallback(
    (fromWaypoints?: Waypoint[], customName?: string, prefs?: RoutingPreferences): string => {
      const id = createId('var');
      const source = fromWaypoints ?? waypoints;
      const cloned: Waypoint[] = source.map((wp) => ({
        id: createId('wp'),
        lng: wp.lng,
        lat: wp.lat,
        modeFromPrev: wp.modeFromPrev,
      }));
      const firstName = profile.name.split(/\s+/)[0] || 'Alt';
      const defaultName = customName?.trim() || `${firstName} #${variants.length + 1}`;
      const variant: RouteVariant = {
        id,
        name: defaultName,
        color: profile.color,
        authorId: profile.userId,
        authorName: profile.name,
        createdAt: Date.now(),
        waypoints: cloned,
        ...(prefs?.preferLaneways !== undefined ? { preferLaneways: prefs.preferLaneways } : {}),
        ...(prefs?.preferHills !== undefined ? { preferHills: prefs.preferHills } : {}),
      };
      createVariantMut(variant);
      setSelectedVariantId(id);
      updateMyPresence({ activeVariantId: id });
      return id;
    },
    [createVariantMut, profile, updateMyPresence, variants.length, waypoints]
  );

  const renameVariant = useMutation(({ storage }, id: string, name: string) => {
    const map = ensureVariantsMap(storage);
    const existing = map.get(id);
    if (!existing) return;
    map.set(id, { ...existing, name: name.trim() || existing.name });
  }, []);

  const deleteVariantMut = useMutation(({ storage }, id: string) => {
    const map = ensureVariantsMap(storage);
    map.delete(id);
  }, []);

  const deleteVariant = useCallback(
    (id: string) => {
      deleteVariantMut(id);
      if (activeVariantIdRef.current === id) {
        setSelectedVariantId(MAIN_VARIANT_ID);
        updateMyPresence({ activeVariantId: MAIN_VARIANT_ID });
      }
    },
    [deleteVariantMut, updateMyPresence]
  );

  const adoptVariantAsMainMut = useMutation(({ storage }, id: string) => {
    const varMap = ensureVariantsMap(storage);
    const target = varMap.get(id);
    if (!target) return;

    const order = ensureWaypointOrderList(storage);
    const byId = storage.get('waypointsById');

    for (const oldId of [...order]) {
      if (typeof oldId === 'string') byId.delete(oldId);
    }
    order.clear();

    for (const wp of target.waypoints) {
      const newId = createId('wp');
      byId.set(newId, {
        id: newId,
        lng: wp.lng,
        lat: wp.lat,
        modeFromPrev: wp.modeFromPrev,
      });
      order.push(newId);
    }

    if (target.preferLaneways) {
      storage.set('preferLaneways', true);
    }

    varMap.delete(id);
  }, []);

  const adoptVariantAsMain = useCallback(
    (id: string) => {
      adoptVariantAsMainMut(id);
      setSelectedVariantId(MAIN_VARIANT_ID);
      updateMyPresence({ activeVariantId: MAIN_VARIANT_ID });
    },
    [adoptVariantAsMainMut, updateMyPresence]
  );

  const addWaypointMut = useMutation(
    ({ storage }, variantId: string, lng: number, lat: number, mode?: RoutingMode) => {
      const activeMode = mode ?? storage.get('defaultMode');
      const id = createId('wp');
      const wp: Waypoint = { id, lng, lat, modeFromPrev: activeMode };

      if (variantId === MAIN_VARIANT_ID) {
        storage.get('waypointsById').set(id, wp);
        const order = ensureWaypointOrderList(storage);
        order.push(id);
        return;
      }

      const varMap = ensureVariantsMap(storage);
      const existing = varMap.get(variantId);
      if (!existing) return;
      varMap.set(variantId, {
        ...existing,
        waypoints: [...existing.waypoints, wp],
      });
    },
    []
  );

  const addWaypoint = useCallback(
    (lng: number, lat: number, mode?: RoutingMode) => {
      addWaypointMut(activeVariantIdRef.current, lng, lat, mode);
    },
    [addWaypointMut]
  );

  const insertWaypointAtMut = useMutation(
    (
      { storage },
      variantId: string,
      index: number,
      lng: number,
      lat: number,
      mode?: RoutingMode
    ) => {
      const activeMode = mode ?? storage.get('defaultMode');
      const id = createId('wp');
      const wp: Waypoint = { id, lng, lat, modeFromPrev: activeMode };

      if (variantId === MAIN_VARIANT_ID) {
        storage.get('waypointsById').set(id, wp);
        const order = ensureWaypointOrderList(storage);
        const clamped = Math.max(0, Math.min(order.length, index));
        order.insert(id, clamped);
        return;
      }

      const varMap = ensureVariantsMap(storage);
      const existing = varMap.get(variantId);
      if (!existing) return;
      const clamped = Math.max(0, Math.min(existing.waypoints.length, index));
      const next = [...existing.waypoints];
      next.splice(clamped, 0, wp);
      varMap.set(variantId, { ...existing, waypoints: next });
    },
    []
  );

  const insertWaypointAt = useCallback(
    (index: number, lng: number, lat: number, mode?: RoutingMode) => {
      insertWaypointAtMut(activeVariantIdRef.current, index, lng, lat, mode);
    },
    [insertWaypointAtMut]
  );

  const moveWaypointMut = useMutation(
    ({ storage }, variantId: string, id: string, lng: number, lat: number) => {
      if (variantId === MAIN_VARIANT_ID) {
        const map = storage.get('waypointsById');
        const existing = map.get(id);
        if (!existing) return;
        map.set(id, { ...existing, lng, lat });
        return;
      }

      const varMap = ensureVariantsMap(storage);
      const existing = varMap.get(variantId);
      if (!existing) return;
      varMap.set(variantId, {
        ...existing,
        waypoints: existing.waypoints.map((w) => (w.id === id ? { ...w, lng, lat } : w)),
      });
    },
    []
  );

  const moveWaypoint = useCallback(
    (id: string, lng: number, lat: number) => {
      moveWaypointMut(activeVariantIdRef.current, id, lng, lat);
    },
    [moveWaypointMut]
  );

  const removeWaypointMut = useMutation(({ storage }, variantId: string, id: string) => {
    if (variantId === MAIN_VARIANT_ID) {
      storage.get('waypointsById').delete(id);
      const order = ensureWaypointOrderList(storage);
      for (let i = order.length - 1; i >= 0; i--) {
        if (order.get(i) === id) {
          order.delete(i);
        }
      }
      return;
    }

    const varMap = ensureVariantsMap(storage);
    const existing = varMap.get(variantId);
    if (!existing) return;
    varMap.set(variantId, {
      ...existing,
      waypoints: existing.waypoints.filter((w) => w.id !== id),
    });
  }, []);

  const removeWaypoint = useCallback(
    (id: string) => {
      removeWaypointMut(activeVariantIdRef.current, id);
    },
    [removeWaypointMut]
  );

  const setWaypointModeMut = useMutation(
    ({ storage }, variantId: string, id: string, mode: RoutingMode) => {
      if (variantId === MAIN_VARIANT_ID) {
        const map = storage.get('waypointsById');
        const existing = map.get(id);
        if (!existing) return;
        map.set(id, { ...existing, modeFromPrev: mode });
        return;
      }

      const varMap = ensureVariantsMap(storage);
      const existing = varMap.get(variantId);
      if (!existing) return;
      varMap.set(variantId, {
        ...existing,
        waypoints: existing.waypoints.map((w) =>
          w.id === id ? { ...w, modeFromPrev: mode } : w
        ),
      });
    },
    []
  );

  const setWaypointMode = useCallback(
    (id: string, mode: RoutingMode) => {
      setWaypointModeMut(activeVariantIdRef.current, id, mode);
    },
    [setWaypointModeMut]
  );

  const reverseRouteMut = useMutation(({ storage }, variantId: string) => {
    if (variantId === MAIN_VARIANT_ID) {
      const order = ensureWaypointOrderList(storage);
      if (order.length < 2) return;
      for (let i = 0; i < order.length - 1; i++) {
        order.move(order.length - 1, i);
      }
      return;
    }

    const varMap = ensureVariantsMap(storage);
    const existing = varMap.get(variantId);
    if (!existing || existing.waypoints.length < 2) return;
    varMap.set(variantId, {
      ...existing,
      waypoints: [...existing.waypoints].reverse(),
    });
  }, []);

  const reverseRoute = useCallback(() => {
    reverseRouteMut(activeVariantIdRef.current);
  }, [reverseRouteMut]);

  const makeOutAndBackMut = useMutation(({ storage }, variantId: string) => {
    if (variantId === MAIN_VARIANT_ID) {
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
      return;
    }

    const varMap = ensureVariantsMap(storage);
    const existing = varMap.get(variantId);
    if (!existing || existing.waypoints.length < 2) return;
    const tail: Waypoint[] = [];
    for (let i = existing.waypoints.length - 2; i >= 0; i--) {
      const src = existing.waypoints[i];
      const next = existing.waypoints[i + 1];
      tail.push({
        id: createId('wp'),
        lng: src.lng,
        lat: src.lat,
        modeFromPrev: next?.modeFromPrev ?? src.modeFromPrev,
      });
    }
    varMap.set(variantId, {
      ...existing,
      waypoints: [...existing.waypoints, ...tail],
    });
  }, []);

  const makeOutAndBack = useCallback(() => {
    makeOutAndBackMut(activeVariantIdRef.current);
  }, [makeOutAndBackMut]);

  const closeLoopMut = useMutation(({ storage }, variantId: string) => {
    if (variantId === MAIN_VARIANT_ID) {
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
      return;
    }

    const varMap = ensureVariantsMap(storage);
    const existing = varMap.get(variantId);
    if (!existing || existing.waypoints.length < 2) return;
    const first = existing.waypoints[0];
    varMap.set(variantId, {
      ...existing,
      waypoints: [
        ...existing.waypoints,
        {
          id: createId('wp'),
          lng: first.lng,
          lat: first.lat,
          modeFromPrev: storage.get('defaultMode'),
        },
      ],
    });
  }, []);

  const closeLoop = useCallback(() => {
    closeLoopMut(activeVariantIdRef.current);
  }, [closeLoopMut]);

  const clearRouteMut = useMutation(({ storage }, variantId: string) => {
    if (variantId === MAIN_VARIANT_ID) {
      const order = ensureWaypointOrderList(storage);
      const map = storage.get('waypointsById');
      for (const id of [...order]) {
        if (typeof id === 'string') map.delete(id);
      }
      order.clear();
      return;
    }

    const varMap = ensureVariantsMap(storage);
    const existing = varMap.get(variantId);
    if (!existing) return;
    varMap.set(variantId, { ...existing, waypoints: [] });
  }, []);

  const clearRoute = useCallback(() => {
    clearRouteMut(activeVariantIdRef.current);
  }, [clearRouteMut]);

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
        presence: {
          ...o.presence,
          activeVariantId: o.presence.activeVariantId || MAIN_VARIANT_ID,
          draggingCoord: o.presence.draggingCoord ?? null,
        },
      })),
    [othersRaw]
  );

  const normalizedMyPresence: UserPresence = useMemo(
    () => ({
      ...myPresence,
      activeVariantId: myPresence.activeVariantId || MAIN_VARIANT_ID,
      draggingCoord: myPresence.draggingCoord ?? null,
    }),
    [myPresence]
  );

  const collaborators: Collaborator[] = useMemo(
    () => [
      {
        connectionId: 'self',
        isSelf: true,
        presence: normalizedMyPresence,
      },
      ...others,
    ],
    [normalizedMyPresence, others]
  );

  const value: RoomSyncContextValue = useMemo(
    () => ({
      roomId,
      transportMode: 'liveblocks',
      connectionState,
      meta,
      waypoints,
      mainWaypoints,
      variants,
      activeVariantId,
      activeVariant,
      comments,
      sharedSegments,
      myPresence: normalizedMyPresence,
      collaborators,
      others,
      canUndo,
      canRedo,
      updatePresence,
      setTitle,
      setSport,
      setDefaultMode,
      setPreferLaneways,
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
      undo: () => history.undo(),
      redo: () => history.redo(),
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
      normalizedMyPresence,
      collaborators,
      others,
      canUndo,
      canRedo,
      updatePresence,
      setTitle,
      setSport,
      setDefaultMode,
      setPreferLaneways,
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
      activeVariantId: MAIN_VARIANT_ID,
      draggingWaypointId: null,
      draggingCoord: null,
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
          chaosMode: false,
          preferLaneways: false,
          waypointOrder: new LiveList<Lson>([]),
          waypointsById: new LiveMap<string, Waypoint>(),
          variants: new LiveMap<string, RouteVariant>(),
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
