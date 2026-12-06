import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { createId } from '../lib/config';
import {
  MAIN_VARIANT_ID,
  RoomSyncContext,
  type RoomSyncContextValue,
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

/**
 * Zero-key multi-tab multiplayer adapter powered by BroadcastChannel + localStorage.
 * Lets you open the shareable room URL in a second browser tab immediately to test live
 * cursors, Follow Mode, multi-variant branches, Chaos Mode, and comments before adding a Liveblocks key.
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

  const [doc, setDoc] = useState<LocalDocState>(() => loadRoomDoc(roomId));
  const [selectedVariantId, setSelectedVariantId] = useState<string>(MAIN_VARIANT_ID);
  const [sharedSegments, setSharedSegments] = useState<Record<string, RouteSegment>>({});
  const [past, setPast] = useState<LocalDocState[]>([]);
  const [future, setFuture] = useState<LocalDocState[]>([]);

  const [myPresence, setMyPresence] = useState<UserPresence>(() => ({
    userId: profile.userId,
    name: profile.name,
    color: profile.color,
    cursor: null,
    viewport: null,
    activeTool: 'draw',
    activeVariantId: MAIN_VARIANT_ID,
    draggingWaypointId: null,
    draggingCoord: null,
  }));

  const [remotePeers, setRemotePeers] = useState<
    Record<string, { presence: UserPresence; lastSeen: number }>
  >({});

  const docRef = useRef(doc);
  docRef.current = doc;
  const presenceRef = useRef(myPresence);
  presenceRef.current = myPresence;

  const activeVariant = useMemo(() => {
    if (doc.meta.chaosMode || selectedVariantId === MAIN_VARIANT_ID) return null;
    return doc.variants.find((v) => v.id === selectedVariantId) ?? null;
  }, [doc.meta.chaosMode, doc.variants, selectedVariantId]);

  const activeVariantId = activeVariant ? activeVariant.id : MAIN_VARIANT_ID;
  const activeVariantIdRef = useRef(activeVariantId);
  activeVariantIdRef.current = activeVariantId;

  // Reload document if roomId changes
  useEffect(() => {
    setDoc(loadRoomDoc(roomId));
    setSelectedVariantId(MAIN_VARIANT_ID);
    setSharedSegments({});
    setPast([]);
    setFuture([]);
    setRemotePeers({});
  }, [roomId]);

  // Keep user profile changes synced into local presence
  useEffect(() => {
    setMyPresence((prev) => {
      const next = {
        ...prev,
        userId: profile.userId,
        name: profile.name,
        color: profile.color,
      };
      channelRef.current?.postMessage({
        type: 'presence',
        sender: tabIdRef.current,
        presence: next,
        ts: Date.now(),
      } satisfies BroadcastPayload);
      return next;
    });
  }, [profile]);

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
        setRemotePeers((prev) => ({
          ...prev,
          [msg.sender]: { presence: msg.presence, lastSeen: Date.now() },
        }));
      } else if (msg.type === 'hello') {
        setRemotePeers((prev) => ({
          ...prev,
          [msg.sender]: { presence: msg.presence, lastSeen: Date.now() },
        }));
        ch.postMessage({
          type: 'presence',
          sender: myTab,
          presence: presenceRef.current,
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
        setRemotePeers((prev) => {
          const next = { ...prev };
          delete next[msg.sender];
          return next;
        });
      }
    };

    ch.postMessage({
      type: 'hello',
      sender: myTab,
      presence: presenceRef.current,
    } satisfies BroadcastPayload);

    const heartbeat = window.setInterval(() => {
      ch.postMessage({
        type: 'presence',
        sender: myTab,
        presence: presenceRef.current,
        ts: Date.now(),
      } satisfies BroadcastPayload);

      const cutoff = Date.now() - 8000;
      setRemotePeers((prev) => {
        let changed = false;
        const next: typeof prev = {};
        for (const [k, v] of Object.entries(prev)) {
          if (v.lastSeen >= cutoff) next[k] = v;
          else changed = true;
        }
        return changed ? next : prev;
      });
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
  }, [roomId]);

  const commitDoc = useCallback(
    (updater: (prev: LocalDocState) => LocalDocState, recordHistory = true) => {
      setDoc((prev) => {
        const next = updater(prev);
        if (next === prev) return prev;
        if (recordHistory) {
          setPast((p) => [...p.slice(-39), prev]);
          setFuture([]);
        }
        saveRoomDoc(roomId, next);
        channelRef.current?.postMessage({
          type: 'doc',
          sender: tabIdRef.current,
          doc: next,
        } satisfies BroadcastPayload);
        return next;
      });
    },
    [roomId]
  );

  const lastCursorSentRef = useRef(0);
  const updatePresence = useCallback((patch: Partial<UserPresence>) => {
    setMyPresence((prev) => {
      const next = { ...prev, ...patch };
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
      return next;
    });
  }, []);

  useEffect(() => {
    if (presenceRef.current.activeVariantId !== activeVariantId) {
      updatePresence({ activeVariantId });
    }
  }, [activeVariantId, updatePresence]);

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
      commitDoc((d) => ({ ...d, meta: { ...d.meta, defaultMode }, updatedAt: Date.now() }));
    },
    [commitDoc]
  );

  const setPreferLaneways = useCallback(
    (preferLaneways: boolean) => {
      commitDoc((d) => ({ ...d, meta: { ...d.meta, preferLaneways }, updatedAt: Date.now() }));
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
      const currentList = activeVariant ? activeVariant.waypoints : docRef.current.waypoints;
      const source = fromWaypoints ?? currentList;
      const cloned: Waypoint[] = source.map((wp) => ({
        id: createId('wp'),
        lng: wp.lng,
        lat: wp.lat,
        modeFromPrev: wp.modeFromPrev,
      }));
      const firstName = profile.name.split(/\s+/)[0] || 'Alt';
      const variant: RouteVariant = {
        id,
        name: customName?.trim() || `${firstName} #${docRef.current.variants.length + 1}`,
        color: profile.color,
        authorId: profile.userId,
        authorName: profile.name,
        createdAt: Date.now(),
        waypoints: cloned,
        ...(prefs?.preferLaneways !== undefined ? { preferLaneways: prefs.preferLaneways } : {}),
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
    [activeVariant, commitDoc, profile, updatePresence]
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

  const setWaypointMode = useCallback(
    (id: string, mode: RoutingMode) => {
      updateTargetWaypoints((list) =>
        list.map((w) => (w.id === id ? { ...w, modeFromPrev: mode } : w))
      );
    },
    [updateTargetWaypoints]
  );

  const reverseRoute = useCallback(() => {
    updateTargetWaypoints((list) => (list.length < 2 ? list : [...list].reverse()));
  }, [updateTargetWaypoints]);

  const makeOutAndBack = useCallback(() => {
    updateTargetWaypoints((list) => {
      if (list.length < 2) return list;
      const tail: Waypoint[] = [];
      for (let i = list.length - 2; i >= 0; i--) {
        const src = list[i];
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
      if (list.length < 2) return list;
      const first = list[0];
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
      commitDoc((d) => ({
        ...d,
        comments: [...d.comments, comment],
        updatedAt: now,
      }));
      return id;
    },
    [commitDoc, profile]
  );

  const replyComment = useCallback(
    (commentId: string, text: string) => {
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
                    authorId: profile.userId,
                    authorName: profile.name,
                    authorColor: profile.color,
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
    [commitDoc, profile]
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
    setPast((p) => {
      if (p.length === 0) return p;
      const previous = p[p.length - 1];
      setFuture((f) => [docRef.current, ...f]);
      setDoc(previous);
      saveRoomDoc(roomId, previous);
      channelRef.current?.postMessage({
        type: 'doc',
        sender: tabIdRef.current,
        doc: previous,
      } satisfies BroadcastPayload);
      return p.slice(0, -1);
    });
  }, [roomId]);

  const redo = useCallback(() => {
    setFuture((f) => {
      if (f.length === 0) return f;
      const next = f[0];
      setPast((p) => [...p, docRef.current]);
      setDoc(next);
      saveRoomDoc(roomId, next);
      channelRef.current?.postMessage({
        type: 'doc',
        sender: tabIdRef.current,
        doc: next,
      } satisfies BroadcastPayload);
      return f.slice(1);
    });
  }, [roomId]);

  const others: Collaborator[] = useMemo(
    () =>
      Object.entries(remotePeers).map(([tabId, entry]) => ({
        connectionId: tabId,
        isSelf: false,
        presence: {
          ...entry.presence,
          activeVariantId: entry.presence.activeVariantId || MAIN_VARIANT_ID,
          draggingCoord: entry.presence.draggingCoord ?? null,
        },
      })),
    [remotePeers]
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

  const cacheSegments = useCallback((segments: RouteSegment[], activeKeys?: string[]) => {
    if (segments.length === 0) return;
    setSharedSegments((prev) => {
      const next = { ...prev };
      for (const seg of segments) {
        next[seg.key] = seg;
      }
      const keys = Object.keys(next);
      if (keys.length > 140) {
        const activeSet = new Set(activeKeys ?? []);
        for (const k of keys) {
          if (Object.keys(next).length <= 100) break;
          if (!activeSet.has(k)) delete next[k];
        }
      }
      return next;
    });
    channelRef.current?.postMessage({
      type: 'segments',
      sender: tabIdRef.current,
      segments,
    } satisfies BroadcastPayload);
  }, []);

  const waypoints = activeVariant ? activeVariant.waypoints : doc.waypoints;

  const value: RoomSyncContextValue = useMemo(
    () => ({
      roomId,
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
      myPresence,
      collaborators,
      others,
      canUndo: past.length > 0,
      canRedo: future.length > 0,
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
      undo,
      redo,
    }),
    [
      roomId,
      doc,
      waypoints,
      activeVariantId,
      activeVariant,
      sharedSegments,
      myPresence,
      collaborators,
      others,
      past.length,
      future.length,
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
      undo,
      redo,
    ]
  );

  return <RoomSyncContext.Provider value={value}>{children}</RoomSyncContext.Provider>;
}
