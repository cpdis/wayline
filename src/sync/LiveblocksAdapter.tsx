import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RoomLoadingScreen } from '../components/RoomLoadingScreen';
import { LiveList, LiveMap, type LiveObject, type Lson } from '@liveblocks/client';
import {
  ClientSideSuspense,
  LiveblocksProvider,
  RoomProvider,
  shallow,
  useCanRedo,
  useCanUndo,
  useErrorListener,
  useHistory,
  useMutation,
  useOthersListener,
  useRoom,
  useStatus,
  useStorage,
  useUpdateMyPresence,
} from '@liveblocks/react/suspense';
import '../liveblocks.config';
import { RouteLockProvider } from './RouteLockProvider';
import { reverseWaypoints } from '../lib/routeReverse';
import { insertPointsBefore } from '../lib/insertPoints';
import { keepRouteRange, type TrimEnd } from '../lib/routeTrim';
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
import { toAvatarRef } from '../../shared/avatar';
import { createId } from '../lib/config';
import { deserializeSegment, serializeSegment } from '../lib/routing';
import {
  createPresenceStore,
  MAIN_VARIANT_ID,
  RoomActionsContext,
  RoomDocumentContext,
  RoomPresenceStoreContext,
  sanitizeHexColor,
  type AppendWaypointInput,
  type ConnectionState,
  type MutablePresenceStore,
  type RoomActionsContextValue,
  type RoomDocumentContextValue,
  INERT_ROOM_ACCESS,
  INERT_ROOM_ACCESS_ACTIONS,
  INERT_ROOM_VOTING,
  INERT_ROOM_VOTING_ACTIONS,
} from './RoomContext';

const MAX_SYNCED_SEGMENTS = 120;
const PRUNE_TARGET_SEGMENTS = 85;

const decodedSegmentCache = new Map<string, RouteSegment>();

function getOrDecodeSegment(key: string, raw: SyncedRouteSegment): RouteSegment {
  let seg = decodedSegmentCache.get(key);
  if (!seg) {
    seg = deserializeSegment(raw);
    if (decodedSegmentCache.size > 400) {
      const oldest = decodedSegmentCache.keys().next().value;
      if (oldest !== undefined) decodedSegmentCache.delete(oldest);
    }
    decodedSegmentCache.set(key, seg);
  }
  return seg;
}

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

function normalizePresence(p: UserPresence): UserPresence {
  return {
    ...p,
    color: sanitizeHexColor(p.color),
    avatar: toAvatarRef(p.avatar),
    activeVariantId: p.activeVariantId || MAIN_VARIANT_ID,
    draggingCoord: p.draggingCoord ?? null,
  };
}

interface LiveblocksRoomShellProps {
  roomId: string;
  publicKey?: string;
  useAuthEndpoint?: boolean;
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
  const room = useRoom();
  const updateMyPresence = useUpdateMyPresence();
  const status = useStatus();
  const history = useHistory();
  const canUndo = useCanUndo();
  const canRedo = useCanRedo();

  const [selectedVariantId, setSelectedVariantId] = useState<string>(MAIN_VARIANT_ID);

  const profileRef = useRef(profile);

  // Imperative PresenceStore fed by useOthersListener & updatePresence — zero renders on cursor/viewport traffic!
  const [presenceStore] = useState<MutablePresenceStore>(() =>
    createPresenceStore(normalizePresence(room.getPresence()))
  );

  // Seed initial peers once on mount
  useEffect(() => {
    const initialOthers: Collaborator[] = room.getOthers().map((o) => ({
      connectionId: o.connectionId,
      isSelf: false,
      presence: normalizePresence(o.presence),
    }));
    presenceStore.setOthers(initialOthers);
  }, [room, presenceStore]);

  // Feed all peer presence updates directly into PresenceStore without re-rendering LiveblocksBridge
  useOthersListener(({ others }) => {
    const next: Collaborator[] = others.map((o) => ({
      connectionId: o.connectionId,
      isSelf: false,
      presence: normalizePresence(o.presence),
    }));
    presenceStore.setOthers(next);
  });

  useErrorListener((err) => {
    if (onAuthError) onAuthError(err.message);
  });

  const updatePresence = useCallback(
    (patch: Partial<UserPresence>) => {
      const next = normalizePresence({ ...presenceStore.getSelf(), ...patch });
      presenceStore.setSelf(next);
      updateMyPresence(patch);
    },
    [presenceStore, updateMyPresence]
  );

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

  const title = useStorage((root) => root.title);
  const sport = useStorage((root) => root.sport);
  const defaultMode = useStorage((root) => root.defaultMode);
  const chaosMode = useStorage((root) => Boolean(root.chaosMode));
  const preferLaneways = useStorage((root) => Boolean(root.preferLaneways));
  const preferRoads = useStorage((root) => Boolean(root.preferRoads));
  const routeLocked = useStorage((root) => Boolean(root.routeLocked));

  const meta: RouteMeta = useMemo(
    () => ({ title, sport, defaultMode, chaosMode, preferLaneways, preferRoads, routeLocked }),
    [title, sport, defaultMode, chaosMode, preferLaneways, preferRoads, routeLocked]
  );

  // Return immutable storage objects with `shallow` equality so unrelated writes (like segmentCache)
  // never churn waypoint / variant / comment array identities!
  const mainWaypoints = useStorage((root): Waypoint[] => {
    const out: Waypoint[] = [];
    const byId = root.waypointsById;
    const order = root.waypointOrder ?? [];
    for (const id of order) {
      if (typeof id !== 'string') continue;
      const wp = byId instanceof Map ? byId.get(id) : byId[id];
      if (wp) out.push(wp as Waypoint);
    }
    return out;
  }, shallow);

  const variants = useStorage((root): RouteVariant[] => {
    const raw = root.variants;
    if (!raw) return [];
    const entries: RouteVariant[] =
      raw instanceof Map
        ? Array.from(raw.values())
        : (Object.values(raw) as RouteVariant[]);
    const arr = entries.filter(Boolean) as RouteVariant[];
    arr.sort((a, b) => a.createdAt - b.createdAt);
    return arr;
  }, shallow);

  const activeVariant = useMemo(() => {
    if (chaosMode || selectedVariantId === MAIN_VARIANT_ID) return null;
    return variants.find((v) => v.id === selectedVariantId) ?? null;
  }, [chaosMode, selectedVariantId, variants]);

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

  const rawSegmentCache = useStorage((root) => root.segmentCache);

  const sharedSegments: Record<string, RouteSegment> = useMemo(() => {
    const out: Record<string, RouteSegment> = {};
    if (!rawSegmentCache) return out;
    const entries: [string, SyncedRouteSegment][] =
      rawSegmentCache instanceof Map
        ? Array.from(rawSegmentCache.entries())
        : Object.entries(rawSegmentCache as Record<string, SyncedRouteSegment>);

    for (const [key, raw] of entries) {
      if (!raw || typeof raw.encodedPath !== 'string') continue;
      out[key] = getOrDecodeSegment(key, raw);
    }
    return out;
  }, [rawSegmentCache]);

  const comments = useStorage((root): MapComment[] => {
    const entries: MapComment[] =
      root.comments instanceof Map
        ? Array.from(root.comments.values())
        : (Object.values(root.comments) as MapComment[]);
    const arr = entries.filter(Boolean) as MapComment[];
    arr.sort((a, b) => a.createdAt - b.createdAt);
    return arr;
  }, shallow);

  const setTitle = useMutation(({ storage }, nextTitle: string) => {
    storage.set('title', nextTitle);
  }, []);

  const setSport = useMutation(({ storage }, nextSport: Sport) => {
    storage.set('sport', nextSport);
  }, []);

  const setDefaultModeMut = useMutation(({ storage }, mode: RoutingMode) => {
    storage.set('defaultMode', mode);
  }, []);

  const setDefaultMode = useCallback(
    (mode: RoutingMode) => {
      history.disable(() => {
        setDefaultModeMut(mode);
      });
    },
    [history, setDefaultModeMut]
  );

  const setPreferLaneways = useMutation(({ storage }, enabled: boolean) => {
    storage.set('preferLaneways', enabled);
    if (enabled) storage.set('preferRoads', false);
  }, []);

  const setPreferRoads = useMutation(({ storage }, enabled: boolean) => {
    storage.set('preferRoads', enabled);
    if (enabled) storage.set('preferLaneways', false);
  }, []);

  const setRouteLocked = useMutation(({ storage }, locked: boolean) => {
    storage.set('routeLocked', locked);
  }, []);

  const setChaosModeMut = useMutation(({ storage }, enabled: boolean) => {
    storage.set('chaosMode', enabled);
  }, []);

  const setChaosMode = useCallback(
    (enabled: boolean) => {
      setChaosModeMut(enabled);
      if (enabled) {
        setSelectedVariantId(MAIN_VARIANT_ID);
        updatePresence({ activeVariantId: MAIN_VARIANT_ID });
      }
    },
    [setChaosModeMut, updatePresence]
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
      createVariantMut(variant);
      setSelectedVariantId(id);
      updatePresence({ activeVariantId: id });
      return id;
    },
    [createVariantMut, updatePresence]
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
        updatePresence({ activeVariantId: MAIN_VARIANT_ID });
      }
    },
    [deleteVariantMut, updatePresence]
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
      updatePresence({ activeVariantId: MAIN_VARIANT_ID });
    },
    [adoptVariantAsMainMut, updatePresence]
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

  // One mutation, so Liveblocks records the whole batch as a single history (undo) entry.
  const appendWaypointsMut = useMutation(
    ({ storage }, variantId: string, points: AppendWaypointInput[]) => {
      if (points.length === 0) return;
      const added: Waypoint[] = points.map((p) => ({
        id: createId('wp'),
        lng: p.lng,
        lat: p.lat,
        modeFromPrev: p.mode,
      }));

      if (variantId === MAIN_VARIANT_ID) {
        const byId = storage.get('waypointsById');
        for (const wp of added) byId.set(wp.id, wp);
        const order = ensureWaypointOrderList(storage);
        for (const wp of added) order.push(wp.id);
        return;
      }

      const varMap = ensureVariantsMap(storage);
      const existing = varMap.get(variantId);
      if (!existing) return;
      varMap.set(variantId, {
        ...existing,
        waypoints: [...existing.waypoints, ...added],
      });
    },
    []
  );

  const appendWaypoints = useCallback(
    (points: AppendWaypointInput[]) => {
      appendWaypointsMut(activeVariantIdRef.current, points);
    },
    [appendWaypointsMut]
  );

  const insertWaypointsMut = useMutation(
    (
      { storage },
      variantId: string,
      beforeId: string,
      points: AppendWaypointInput[],
      nextMode?: RoutingMode
    ) => {
      const makeId = () => createId('wp');
      if (variantId === MAIN_VARIANT_ID) {
        const byId = storage.get('waypointsById');
        const order = ensureWaypointOrderList(storage);
        const index = order.indexOf(beforeId);
        const before = byId.get(beforeId);
        if (index < 0 || !before) return;
        const next = insertPointsBefore([before], beforeId, points, nextMode, makeId);
        if (!next) return;
        for (const wp of next) if (wp !== before) byId.set(wp.id, wp);
        next.slice(0, -1).forEach((wp, i) => order.insert(wp.id, index + i));
        return;
      }

      const varMap = ensureVariantsMap(storage);
      const existing = varMap.get(variantId);
      if (!existing) return;
      const next = insertPointsBefore(existing.waypoints, beforeId, points, nextMode, makeId);
      if (next) varMap.set(variantId, { ...existing, waypoints: next });
    },
    []
  );

  const insertWaypoints = useCallback(
    (beforeId: string, points: AppendWaypointInput[], nextMode?: RoutingMode) => {
      insertWaypointsMut(activeVariantIdRef.current, beforeId, points, nextMode);
    },
    [insertWaypointsMut]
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

  const keepRouteSectionMut = useMutation(
    ({ storage }, variantId: string, from: TrimEnd, to: TrimEnd) => {
      if (variantId === MAIN_VARIANT_ID) {
        const order = ensureWaypointOrderList(storage);
        const byId = storage.get('waypointsById');
        const ids = Array.from({ length: order.length }, (_, i) => order.get(i)).filter((v): v is string => typeof v === 'string');
        const list = ids.map((id) => byId.get(id)).filter((w): w is Waypoint => Boolean(w));
        if (list.length !== ids.length) return;
        const kept = keepRouteRange(list, from, to, () => createId('wp'));
        if (!kept) return;
        const keep = new Set(kept.map((w) => w.id));
        for (const id of ids) if (!keep.has(id)) byId.delete(id);
        for (const wp of kept) if (!byId.has(wp.id)) byId.set(wp.id, wp);
        for (let i = order.length - 1; i >= 0; i--) order.delete(i);
        for (const wp of kept) order.push(wp.id);
        return;
      }
      const varMap = ensureVariantsMap(storage);
      const existing = varMap.get(variantId);
      if (!existing) return;
      const kept = keepRouteRange(existing.waypoints, from, to, () => createId('wp'));
      if (kept) varMap.set(variantId, { ...existing, waypoints: kept });
    },
    []
  );

  const keepRouteSection = useCallback(
    (from: TrimEnd, to: TrimEnd) => {
      keepRouteSectionMut(activeVariantIdRef.current, from, to);
    },
    [keepRouteSectionMut]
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
      const map = storage.get('waypointsById');
      const ids = Array.from({ length: order.length }, (_, i) => order.get(i)).filter((v): v is string => typeof v === 'string');
      const list = ids.map((id) => map.get(id)).filter((w): w is Waypoint => Boolean(w));
      if (list.length === order.length) {
        for (const wp of reverseWaypoints(list)) {
          if (map.get(wp.id)?.modeFromPrev !== wp.modeFromPrev) map.set(wp.id, wp);
        }
      }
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
      waypoints: reverseWaypoints(existing.waypoints),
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
        const srcId = snapshot[i];
        const nextId = snapshot[i + 1];
        if (!srcId) continue;
        const src = map.get(srcId);
        const next = nextId ? map.get(nextId) : undefined;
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
      if (!src) continue;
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
    if (!first) return;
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
      // Use history.disable (NOT pause/resume, which commits a new undo frame on resume!)
      // so background route caching never requires clicking Undo twice.
      history.disable(() => {
        cacheSegmentsMut(serialized, activeKeys);
      });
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
      addCommentMut(comment);
      return id;
    },
    [addCommentMut]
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
      replyCommentMut(commentId, text, profileRef.current);
    },
    [replyCommentMut]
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

  const undo = useCallback(() => history.undo(), [history]);
  const redo = useCallback(() => history.redo(), [history]);

  const connectionState: ConnectionState =
    status === 'connected'
      ? 'connected'
      : status === 'reconnecting'
        ? 'reconnecting'
        : 'connecting';

  // Route history lives in the Cloudflare room; this transport has none to restore from.
  const restoreRouteVersion = useCallback(() => {}, []);

  const docValue: RoomDocumentContextValue = useMemo(
    () => ({
      roomId,
      // This transport never locks: everyone edits and the owner actions are inert.
      ...INERT_ROOM_ACCESS,
      // No server-mediated votes on this transport: voting UI stays hidden.
      voting: INERT_ROOM_VOTING,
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
      ...INERT_ROOM_ACCESS_ACTIONS,
      ...INERT_ROOM_VOTING_ACTIONS,
    }),
    [
      setRouteLocked,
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

export function LiveblocksRoomShell({
  roomId,
  publicKey,
  useAuthEndpoint = false,
  profile,
  onAuthError,
  children,
}: LiveblocksRoomShellProps) {
  const profileRef = useRef(profile);
  useEffect(() => {
    profileRef.current = profile;
  }, [profile]);

  const [initialPresence] = useState<UserPresence>(() => ({
    userId: profile.userId,
    name: profile.name,
    color: sanitizeHexColor(profile.color),
    avatar: toAvatarRef(profile.avatar),
    cursor: null,
    viewport: null,
    activeTool: 'draw',
    activeVariantId: MAIN_VARIANT_ID,
    draggingWaypointId: null,
    draggingCoord: null,
  }));

  const authEndpoint = useCallback(
    async (room?: string) => {
      const res = await fetch('/api/liveblocks-auth', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          room: room || `wayline:${roomId}`,
          userId: profileRef.current.userId,
          name: profileRef.current.name,
          color: sanitizeHexColor(profileRef.current.color),
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `Unable to authorize live room (${res.status})`);
      }
      return res.json();
    },
    [roomId]
  );

  const innerRoom = (
    <RoomProvider
      id={`wayline:${roomId}`}
      initialPresence={initialPresence}
      initialStorage={() => ({
        title: 'Untitled Course',
        sport: 'run' as Sport,
        defaultMode: 'trail' as RoutingMode,
        chaosMode: false,
        preferLaneways: false,
        preferRoads: false,
        routeLocked: false,
        waypointOrder: new LiveList<Lson>([]),
        waypointsById: new LiveMap<string, Waypoint>(),
        variants: new LiveMap<string, RouteVariant>(),
        comments: new LiveMap<string, MapComment>(),
        segmentCache: new LiveMap<string, SyncedRouteSegment>(),
      })}
    >
      <ClientSideSuspense
        fallback={<RoomLoadingScreen />}
      >
        <LiveblocksBridge roomId={roomId} profile={profile} onAuthError={onAuthError}>
          {children}
        </LiveblocksBridge>
      </ClientSideSuspense>
    </RoomProvider>
  );

  if (useAuthEndpoint) {
    return (
      <LiveblocksProvider
        authEndpoint={authEndpoint}
        throttle={32}
        badgeLocation="bottom-left"
      >
        {innerRoom}
      </LiveblocksProvider>
    );
  }

  return (
    <LiveblocksProvider
      publicApiKey={publicKey ?? ''}
      throttle={32}
      badgeLocation="bottom-left"
    >
      {innerRoom}
    </LiveblocksProvider>
  );
}
