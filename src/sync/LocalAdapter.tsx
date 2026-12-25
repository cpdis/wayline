import { keysToPrune } from '../../shared/segmentCachePolicy';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  UserPresence,
  UserProfile,
  Waypoint,
} from '../types/route';
import { toAvatarRef } from '../../shared/avatar';
import { createId } from '../lib/config';
import { RouteLockProvider } from './RouteLockProvider';
import {
  createPresenceStore,
  MAIN_VARIANT_ID,
  RoomActionsContext,
  RoomDocumentContext,
  RoomPresenceStoreContext,
  sanitizeHexColor,
  type AppendWaypointInput,
  type MutablePresenceStore,
  type RoomActionsContextValue,
  type RoomDocumentContextValue,
  INERT_ROOM_ACCESS,
  INERT_ROOM_ACCESS_ACTIONS,
  INERT_ROOM_VOTING,
  INERT_ROOM_VOTING_ACTIONS,
} from './RoomContext';

interface LocalDocState {
  meta: RouteMeta;
  waypoints: Waypoint[];
  variants: RouteVariant[];
  comments: MapComment[];
  updatedAt: number;
}

type BroadcastPayload =
  | { type: 'doc'; sender: string; doc: LocalDocState }
  | { type: 'segments'; sender: string; segments: RouteSegment[] }
  | { type: 'presence'; sender: string; presence: UserPresence; ts: number }
  | { type: 'hello'; sender: string; presence: UserPresence }
  | { type: 'bye'; sender: string };

const DEFAULT_DOC: LocalDocState = {
  meta: {
    title: 'Untitled Course',
    sport: 'run',
    defaultMode: 'trail',
    chaosMode: false,
    preferLaneways: false,
    preferRoads: false,
    routeLocked: false,
  },
  waypoints: [],
  variants: [],
  comments: [],
  updatedAt: 0,
};

function loadRoomDoc(roomId: string): LocalDocState {
  try {
    const raw = localStorage.getItem(`wayline:room:${roomId}`);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<LocalDocState>;
      return {
        meta: {
          title: parsed.meta?.title ?? DEFAULT_DOC.meta.title,
          sport: parsed.meta?.sport ?? DEFAULT_DOC.meta.sport,
          defaultMode: parsed.meta?.defaultMode ?? DEFAULT_DOC.meta.defaultMode,
          chaosMode: Boolean(parsed.meta?.chaosMode),
          preferLaneways: Boolean(parsed.meta?.preferLaneways),
          preferRoads: Boolean(parsed.meta?.preferRoads),
          routeLocked: Boolean(parsed.meta?.routeLocked),
        },
        waypoints: Array.isArray(parsed.waypoints) ? parsed.waypoints : [],
        variants: Array.isArray(parsed.variants) ? parsed.variants : [],
        comments: Array.isArray(parsed.comments) ? parsed.comments : [],
        updatedAt: parsed.updatedAt ?? Date.now(),
      };
    }
  } catch {
    // Ignore storage read issues
  }
  return { ...DEFAULT_DOC, updatedAt: Date.now() };
}

function saveRoomDoc(roomId: string, doc: LocalDocState): void {
  try {
    localStorage.setItem(`wayline:room:${roomId}`, JSON.stringify(doc));
  } catch {
    // Ignore quota issues
  }
}

function buildInitialPresence(profile: UserProfile): UserPresence {
  return {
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
  };
}

/**
 * Zero-key multi-tab multiplayer adapter powered by BroadcastChannel + localStorage.
 * Presence lives in a ref-backed PresenceStore so high-frequency cursor/viewport traffic
 * causes zero React renders across the workspace.
 */
export function LocalRoomShell({
  roomId,
  profile,
  children,
}: {
  roomId: string;
  profile: UserProfile;
  children: React.ReactNode;
}) {
  const tabIdRef = useRef<string>(createId('tab'));
  const channelRef = useRef<BroadcastChannel | null>(null);
  const roomIdRef = useRef(roomId);
  const profileRef = useRef(profile);

  const [doc, setDoc] = useState<LocalDocState>(() => loadRoomDoc(roomId));
  const [selectedVariantId, setSelectedVariantId] = useState<string>(MAIN_VARIANT_ID);
  const [sharedSegments, setSharedSegments] = useState<Record<string, RouteSegment>>({});
  const [historyCounts, setHistoryCounts] = useState({ past: 0, future: 0 });

  const docRef = useRef(doc);
  const pastRef = useRef<LocalDocState[]>([]);
  const futureRef = useRef<LocalDocState[]>([]);

  // Ref-backed presence store (never triggers LocalRoomShell re-renders on cursor/viewport traffic)
  const [presenceStore] = useState<MutablePresenceStore>(() =>
    createPresenceStore(buildInitialPresence(profile))
  );

  const remotePeersRef = useRef<Map<string, { presence: UserPresence; lastSeen: number }>>(
    new Map()
  );

  const publishRemotePeersToStore = useCallback(() => {
    const next: Collaborator[] = [];
    for (const [tabId, entry] of remotePeersRef.current.entries()) {
      next.push({
        connectionId: tabId,
        isSelf: false,
        presence: {
          ...entry.presence,
          color: sanitizeHexColor(entry.presence.color),
          avatar: toAvatarRef(entry.presence.avatar),
          activeVariantId: entry.presence.activeVariantId || MAIN_VARIANT_ID,
          draggingCoord: entry.presence.draggingCoord ?? null,
        },
      });
    }
    presenceStore.setOthers(next);
  }, [presenceStore]);

  const activeVariant = useMemo(() => {
    if (doc.meta.chaosMode || selectedVariantId === MAIN_VARIANT_ID) return null;
    return doc.variants.find((v) => v.id === selectedVariantId) ?? null;
  }, [doc.meta.chaosMode, doc.variants, selectedVariantId]);

  const routeLocked = doc.meta.routeLocked;

  const activeVariantId = activeVariant ? activeVariant.id : MAIN_VARIANT_ID;
  const activeVariantIdRef = useRef(activeVariantId);
  const activeVariantRef = useRef(activeVariant);

  useEffect(() => {
    roomIdRef.current = roomId;
    profileRef.current = profile;
    docRef.current = doc;
    activeVariantIdRef.current = activeVariantId;
    activeVariantRef.current = activeVariant;
  });

  // Reset selectedVariantId cleanly if the selected variant was deleted (avoid undo teleport)
  if (selectedVariantId !== MAIN_VARIANT_ID && !doc.variants.some((v) => v.id === selectedVariantId)) {
    setSelectedVariantId(MAIN_VARIANT_ID);
  }

  const lastCursorSentRef = useRef(0);
  const updatePresence = useCallback(
    (patch: Partial<UserPresence>) => {
      const prev = presenceStore.getSelf();
      const next: UserPresence = { ...prev, ...patch };
      presenceStore.setSelf(next);

      const now = performance.now();
      const isCursorOnly = Object.keys(patch).length === 1 && 'cursor' in patch;
      if (!isCursorOnly || now - lastCursorSentRef.current >= 32) {
        lastCursorSentRef.current = now;
        channelRef.current?.postMessage({
          type: 'presence',
          sender: tabIdRef.current,
          presence: next,
          ts: Date.now(),
        } satisfies BroadcastPayload);
      }
    },
    [presenceStore]
  );

  // Reload document if roomId changes
  const prevRoomIdRef = useRef(roomId);
  useEffect(() => {
    if (prevRoomIdRef.current === roomId) return;
    prevRoomIdRef.current = roomId;
    const loaded = loadRoomDoc(roomId);
    docRef.current = loaded;
    pastRef.current = [];
    futureRef.current = [];
    remotePeersRef.current.clear();
    publishRemotePeersToStore();
    setDoc(loaded);
    setSelectedVariantId(MAIN_VARIANT_ID);
    setSharedSegments({});
    setHistoryCounts({ past: 0, future: 0 });
  }, [roomId, publishRemotePeersToStore]);

  // Keep user profile changes synced into local presence
  useEffect(() => {
    const cur = presenceStore.getSelf();
    if (
      cur.userId !== profile.userId ||
      cur.name !== profile.name ||
      cur.color !== profile.color ||
      cur.avatar !== toAvatarRef(profile.avatar)
    ) {
      updatePresence({
        userId: profile.userId,
        name: profile.name,
        color: profile.color,
        avatar: toAvatarRef(profile.avatar),
      });
    }
  }, [profile, presenceStore, updatePresence]);

  // Setup BroadcastChannel for live multi-tab collaboration
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const ch = new BroadcastChannel(`wayline:room:${roomId}`);
    channelRef.current = ch;

    const myTab = tabIdRef.current;

    ch.onmessage = (ev: MessageEvent<BroadcastPayload>) => {
      const msg = ev.data;
      if (!msg || msg.sender === myTab) return;

      if (msg.type === 'doc') {
        // Reject stale remote snapshots (e.g. out-of-order hello replies) so newer edits never regress
        if (msg.doc.updatedAt < docRef.current.updatedAt) {
          return;
        }
        docRef.current = msg.doc;
        // Clear local undo/redo stacks when accepting peer edits so Undo cannot wipe peer work
        if (pastRef.current.length > 0 || futureRef.current.length > 0) {
          pastRef.current = [];
          futureRef.current = [];
          setHistoryCounts({ past: 0, future: 0 });
        }
        setDoc(msg.doc);
        saveRoomDoc(roomId, msg.doc);
      } else if (msg.type === 'segments') {
        setSharedSegments((prev) => {
          const next = { ...prev };
          for (const seg of msg.segments) {
            next[seg.key] = seg;
          }
          return next;
        });
      } else if (msg.type === 'presence') {
        remotePeersRef.current.set(msg.sender, {
          presence: msg.presence,
          lastSeen: Date.now(),
        });
        publishRemotePeersToStore();
      } else if (msg.type === 'hello') {
        remotePeersRef.current.set(msg.sender, {
          presence: msg.presence,
          lastSeen: Date.now(),
        });
        publishRemotePeersToStore();
        ch.postMessage({
          type: 'presence',
          sender: myTab,
          presence: presenceStore.getSelf(),
          ts: Date.now(),
        } satisfies BroadcastPayload);
        if (
          docRef.current.waypoints.length > 0 ||
          docRef.current.variants.length > 0 ||
          docRef.current.comments.length > 0
        ) {
          ch.postMessage({
            type: 'doc',
            sender: myTab,
            doc: docRef.current,
          } satisfies BroadcastPayload);
        }
      } else if (msg.type === 'bye') {
        if (remotePeersRef.current.delete(msg.sender)) {
          publishRemotePeersToStore();
        }
      }
    };

    ch.postMessage({
      type: 'hello',
      sender: myTab,
      presence: presenceStore.getSelf(),
    } satisfies BroadcastPayload);

    const heartbeat = window.setInterval(() => {
      ch.postMessage({
        type: 'presence',
        sender: myTab,
        presence: presenceStore.getSelf(),
        ts: Date.now(),
      } satisfies BroadcastPayload);

      const cutoff = Date.now() - 8000;
      let pruned = false;
      for (const [k, v] of remotePeersRef.current.entries()) {
        if (v.lastSeen < cutoff) {
          remotePeersRef.current.delete(k);
          pruned = true;
        }
      }
      if (pruned) publishRemotePeersToStore();
    }, 2500);

    const onBeforeUnload = () => {
      ch.postMessage({ type: 'bye', sender: myTab } satisfies BroadcastPayload);
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    return () => {
      window.clearInterval(heartbeat);
      window.removeEventListener('beforeunload', onBeforeUnload);
      ch.postMessage({ type: 'bye', sender: myTab } satisfies BroadcastPayload);
      ch.close();
      channelRef.current = null;
    };
  }, [roomId, presenceStore, publishRemotePeersToStore]);

  // StrictMode-safe commit: compute next state & run side-effects outside React setState updaters
  const commitDoc = useCallback(
    (updater: (prev: LocalDocState) => LocalDocState, recordHistory = true) => {
      const prev = docRef.current;
      const next = updater(prev);
      if (next === prev) return;
      docRef.current = next;
      if (recordHistory) {
        pastRef.current = [...pastRef.current.slice(-39), prev];
        futureRef.current = [];
        setHistoryCounts({ past: pastRef.current.length, future: 0 });
      }
      setDoc(next);
      saveRoomDoc(roomIdRef.current, next);
      channelRef.current?.postMessage({
        type: 'doc',
        sender: tabIdRef.current,
        doc: next,
      } satisfies BroadcastPayload);
    },
    []
  );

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

  const updateTargetWaypoints = useCallback(
    (updater: (list: Waypoint[], doc: LocalDocState) => Waypoint[]) => {
      const targetId = activeVariantIdRef.current;
      commitDoc((d) => {
        if (targetId === MAIN_VARIANT_ID) {
          const next = updater(d.waypoints, d);
          if (next === d.waypoints) return d;
          return { ...d, waypoints: next, updatedAt: Date.now() };
        }
        let changed = false;
        const nextVariants = d.variants.map((v) => {
          if (v.id !== targetId) return v;
          const nextWps = updater(v.waypoints, d);
          if (nextWps === v.waypoints) return v;
          changed = true;
          return { ...v, waypoints: nextWps };
        });
        return changed ? { ...d, variants: nextVariants, updatedAt: Date.now() } : d;
      });
    },
    [commitDoc]
  );

  const setTitle = useCallback(
    (title: string) => {
      commitDoc((d) => ({ ...d, meta: { ...d.meta, title }, updatedAt: Date.now() }));
    },
    [commitDoc]
  );

  const setSport = useCallback(
    (sport: Sport) => {
      commitDoc((d) => ({ ...d, meta: { ...d.meta, sport }, updatedAt: Date.now() }));
    },
    [commitDoc]
  );

  const setDefaultMode = useCallback(
    (defaultMode: RoutingMode) => {
      commitDoc((d) => ({ ...d, meta: { ...d.meta, defaultMode }, updatedAt: Date.now() }), false);
    },
    [commitDoc]
  );

  const setPreferLaneways = useCallback(
    (preferLaneways: boolean) => {
      commitDoc((d) => ({
        ...d,
        meta: {
          ...d.meta,
          preferLaneways,
          ...(preferLaneways ? { preferRoads: false } : {}),
        },
        updatedAt: Date.now(),
      }));
    },
    [commitDoc]
  );

  const setPreferRoads = useCallback(
    (preferRoads: boolean) => {
      commitDoc((d) => ({
        ...d,
        meta: {
          ...d.meta,
          preferRoads,
          ...(preferRoads ? { preferLaneways: false } : {}),
        },
        updatedAt: Date.now(),
      }));
    },
    [commitDoc]
  );

  /** Not undoable: undo must never re-lock (or unlock) the route. */
  const setRouteLocked = useCallback(
    (locked: boolean) => {
      commitDoc((d) => ({ ...d, meta: { ...d.meta, routeLocked: locked }, updatedAt: Date.now() }), false);
    },
    [commitDoc]
  );

  const setChaosMode = useCallback(
    (chaosMode: boolean) => {
      commitDoc((d) => ({ ...d, meta: { ...d.meta, chaosMode }, updatedAt: Date.now() }));
      if (chaosMode) {
        setSelectedVariantId(MAIN_VARIANT_ID);
        updatePresence({ activeVariantId: MAIN_VARIANT_ID });
      }
    },
    [commitDoc, updatePresence]
  );

  const createVariant = useCallback(
    (fromWaypoints?: Waypoint[], customName?: string, prefs?: RoutingPreferences): string => {
      const id = createId('var');
      const curActive = activeVariantRef.current;
      const currentList = curActive ? curActive.waypoints : docRef.current.waypoints;
      const source = fromWaypoints ?? currentList;
      const cloned: Waypoint[] = source.map((wp) => ({
        id: createId('wp'),
        lng: wp.lng,
        lat: wp.lat,
        modeFromPrev: wp.modeFromPrev,
      }));
      const p = profileRef.current;
      const firstName = p.name.split(/\s+/)[0] || 'Alt';
      const variant: RouteVariant = {
        id,
        name: customName?.trim() || `${firstName} #${docRef.current.variants.length + 1}`,
        color: p.color,
        authorId: p.userId,
        authorName: p.name,
        createdAt: Date.now(),
        waypoints: cloned,
        ...(prefs?.preferLaneways !== undefined ? { preferLaneways: prefs.preferLaneways } : {}),
        ...(prefs?.preferRoads !== undefined ? { preferRoads: prefs.preferRoads } : {}),
        ...(prefs?.preferHills !== undefined ? { preferHills: prefs.preferHills } : {}),
      };
      commitDoc((d) => ({
        ...d,
        meta: d.meta.chaosMode ? { ...d.meta, chaosMode: false } : d.meta,
        variants: [...d.variants, variant],
        updatedAt: Date.now(),
      }));
      setSelectedVariantId(id);
      updatePresence({ activeVariantId: id });
      return id;
    },
    [commitDoc, updatePresence]
  );

  const renameVariant = useCallback(
    (id: string, name: string) => {
      commitDoc((d) => ({
        ...d,
        variants: d.variants.map((v) =>
          v.id === id ? { ...v, name: name.trim() || v.name } : v
        ),
        updatedAt: Date.now(),
      }));
    },
    [commitDoc]
  );

  const deleteVariant = useCallback(
    (id: string) => {
      commitDoc((d) => ({
        ...d,
        variants: d.variants.filter((v) => v.id !== id),
        updatedAt: Date.now(),
      }));
      if (activeVariantIdRef.current === id) {
        setSelectedVariantId(MAIN_VARIANT_ID);
        updatePresence({ activeVariantId: MAIN_VARIANT_ID });
      }
    },
    [commitDoc, updatePresence]
  );

  const adoptVariantAsMain = useCallback(
    (id: string) => {
      commitDoc((d) => {
        const target = d.variants.find((v) => v.id === id);
        if (!target) return d;
        return {
          ...d,
          meta: target.preferLaneways ? { ...d.meta, preferLaneways: true } : d.meta,
          waypoints: target.waypoints.map((wp) => ({ ...wp, id: createId('wp') })),
          variants: d.variants.filter((v) => v.id !== id),
          updatedAt: Date.now(),
        };
      });
      setSelectedVariantId(MAIN_VARIANT_ID);
      updatePresence({ activeVariantId: MAIN_VARIANT_ID });
    },
    [commitDoc, updatePresence]
  );

  const addWaypoint = useCallback(
    (lng: number, lat: number, mode?: RoutingMode) => {
      updateTargetWaypoints((list, d) => [
        ...list,
        {
          id: createId('wp'),
          lng,
          lat,
          modeFromPrev: mode ?? d.meta.defaultMode,
        },
      ]);
    },
    [updateTargetWaypoints]
  );

  // One commit, so one undo step and one broadcast for the whole batch.
  const appendWaypoints = useCallback(
    (points: AppendWaypointInput[]) => {
      if (points.length === 0) return;
      updateTargetWaypoints((list) => [
        ...list,
        ...points.map((p) => ({ id: createId('wp'), lng: p.lng, lat: p.lat, modeFromPrev: p.mode })),
      ]);
    },
    [updateTargetWaypoints]
  );

  const insertWaypoints = useCallback(
    (beforeId: string, points: AppendWaypointInput[], nextMode?: RoutingMode) => {
      updateTargetWaypoints(
        (list) => insertPointsBefore(list, beforeId, points, nextMode, () => createId('wp')) ?? list
      );
    },
    [updateTargetWaypoints]
  );

  const insertWaypointAt = useCallback(
    (index: number, lng: number, lat: number, mode?: RoutingMode) => {
      updateTargetWaypoints((list, d) => {
        const clamped = Math.max(0, Math.min(list.length, index));
        const next = [...list];
        next.splice(clamped, 0, {
          id: createId('wp'),
          lng,
          lat,
          modeFromPrev: mode ?? d.meta.defaultMode,
        });
        return next;
      });
    },
    [updateTargetWaypoints]
  );

  const moveWaypoint = useCallback(
    (id: string, lng: number, lat: number) => {
      updateTargetWaypoints((list) =>
        list.map((w) => (w.id === id ? { ...w, lng, lat } : w))
      );
    },
    [updateTargetWaypoints]
  );

  const removeWaypoint = useCallback(
    (id: string) => {
      updateTargetWaypoints((list) => list.filter((w) => w.id !== id));
    },
    [updateTargetWaypoints]
  );

  const keepRouteSection = useCallback(
    (from: TrimEnd, to: TrimEnd) => {
      updateTargetWaypoints((list) => keepRouteRange(list, from, to, () => createId('wp')) ?? list);
    },
    [updateTargetWaypoints]
  );

  const setWaypointMode = useCallback(
    (id: string, mode: RoutingMode) => {
      updateTargetWaypoints((list) =>
        list.map((w) => (w.id === id ? { ...w, modeFromPrev: mode } : w))
      );
    },
    [updateTargetWaypoints]
  );

  const reverseRoute = useCallback(() => {
    updateTargetWaypoints((list) => (list.length < 2 ? list : reverseWaypoints(list)));
  }, [updateTargetWaypoints]);

  const makeOutAndBack = useCallback(() => {
    updateTargetWaypoints((list) => {
      if (list.length < 2) return list;
      const tail: Waypoint[] = [];
      for (let i = list.length - 2; i >= 0; i--) {
        const src = list[i];
        if (!src) continue;
        const next = list[i + 1];
        tail.push({
          id: createId('wp'),
          lng: src.lng,
          lat: src.lat,
          modeFromPrev: next?.modeFromPrev ?? src.modeFromPrev,
        });
      }
      return [...list, ...tail];
    });
  }, [updateTargetWaypoints]);

  const closeLoop = useCallback(() => {
    updateTargetWaypoints((list, d) => {
      const first = list[0];
      if (list.length < 2 || !first) return list;
      return [
        ...list,
        {
          id: createId('wp'),
          lng: first.lng,
          lat: first.lat,
          modeFromPrev: d.meta.defaultMode,
        },
      ];
    });
  }, [updateTargetWaypoints]);

  const clearRoute = useCallback(() => {
    updateTargetWaypoints(() => []);
  }, [updateTargetWaypoints]);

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
      commitDoc((d) => ({
        ...d,
        comments: [...d.comments, comment],
        updatedAt: now,
      }));
      return id;
    },
    [commitDoc]
  );

  const replyComment = useCallback(
    (commentId: string, text: string) => {
      const p = profileRef.current;
      commitDoc((d) => ({
        ...d,
        comments: d.comments.map((c) =>
          c.id === commentId
            ? {
                ...c,
                messages: [
                  ...c.messages,
                  {
                    id: createId('msg'),
                    authorId: p.userId,
                    authorName: p.name,
                    authorColor: p.color,
                    text,
                    createdAt: Date.now(),
                  },
                ],
              }
            : c
        ),
        updatedAt: Date.now(),
      }));
    },
    [commitDoc]
  );

  const toggleResolveComment = useCallback(
    (commentId: string) => {
      commitDoc((d) => ({
        ...d,
        comments: d.comments.map((c) =>
          c.id === commentId ? { ...c, resolved: !c.resolved } : c
        ),
        updatedAt: Date.now(),
      }));
    },
    [commitDoc]
  );

  const deleteComment = useCallback(
    (commentId: string) => {
      commitDoc((d) => ({
        ...d,
        comments: d.comments.filter((c) => c.id !== commentId),
        updatedAt: Date.now(),
      }));
    },
    [commitDoc]
  );

  const undo = useCallback(() => {
    const previous = pastRef.current[pastRef.current.length - 1];
    if (!previous) return;
    pastRef.current = pastRef.current.slice(0, -1);
    futureRef.current = [docRef.current, ...futureRef.current];
    docRef.current = previous;
    setDoc(previous);
    setHistoryCounts({ past: pastRef.current.length, future: futureRef.current.length });
    saveRoomDoc(roomIdRef.current, previous);
    channelRef.current?.postMessage({
      type: 'doc',
      sender: tabIdRef.current,
      doc: previous,
    } satisfies BroadcastPayload);
  }, []);

  const redo = useCallback(() => {
    const next = futureRef.current[0];
    if (!next) return;
    futureRef.current = futureRef.current.slice(1);
    pastRef.current = [...pastRef.current, docRef.current];
    docRef.current = next;
    setDoc(next);
    setHistoryCounts({ past: pastRef.current.length, future: futureRef.current.length });
    saveRoomDoc(roomIdRef.current, next);
    channelRef.current?.postMessage({
      type: 'doc',
      sender: tabIdRef.current,
      doc: next,
    } satisfies BroadcastPayload);
  }, []);

  const cacheSegments = useCallback((segments: RouteSegment[], activeKeys?: string[]) => {
    if (segments.length === 0) return;
    setSharedSegments((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const seg of segments) {
        if (next[seg.key] !== seg) {
          next[seg.key] = seg;
          changed = true;
        }
      }
      if (!changed) return prev;
      for (const k of keysToPrune(Object.keys(next), activeKeys ?? [])) delete next[k];
      return next;
    });
    channelRef.current?.postMessage({
      type: 'segments',
      sender: tabIdRef.current,
      segments,
    } satisfies BroadcastPayload);
  }, []);

  const waypoints = activeVariant ? activeVariant.waypoints : doc.waypoints;

  // Route history lives in the Cloudflare room; this transport has none to restore from.
  const restoreRouteVersion = useCallback(() => {}, []);

  const docValue: RoomDocumentContextValue = useMemo(
    () => ({
      roomId,
      // This transport never locks: everyone edits and the owner actions are inert.
      ...INERT_ROOM_ACCESS,
      // No server-mediated votes on this transport: voting UI stays hidden.
      voting: INERT_ROOM_VOTING,
      transportMode: 'local',
      connectionState: 'local',
      meta: doc.meta,
      waypoints,
      mainWaypoints: doc.waypoints,
      variants: doc.variants,
      activeVariantId,
      activeVariant,
      comments: doc.comments,
      sharedSegments,
      canUndo: historyCounts.past > 0,
      canRedo: historyCounts.future > 0,
    }),
    [
      roomId,
      doc,
      waypoints,
      activeVariantId,
      activeVariant,
      sharedSegments,
      historyCounts.past,
      historyCounts.future,
    ]
  );

  // Actions object stays referentially stable for the life of the room
  const actionsValue: RoomActionsContextValue = useMemo(
    () => ({
      updatePresence,
      setRouteLocked,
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
