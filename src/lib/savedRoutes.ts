import { useCallback, useEffect, useRef, useState } from 'react';
import type { User } from '@supabase/supabase-js';
import type { Sport } from '../types/route';
import { isSupabaseConfigured, supabase } from './supabase';

export interface SavedRouteSummary {
  roomId: string;
  title: string;
  sport: Sport;
  distanceMeters: number;
  ascentMeters: number;
  waypointCount: number;
  pinned: boolean;
  updatedAt: string;
}

export type TombstoneMap = Record<string, string>;

const STORAGE_ANON_ROUTES = 'wayline:saved_routes_v1';
const STORAGE_USER_ROUTES_PREFIX = 'wayline:saved_routes_user_v1:';
const STORAGE_TOMBSTONES_PREFIX = 'wayline:saved_routes_tombstones_v1:';
const STORAGE_LAST_ROOM = 'wayline:last_room_v1';
const MAX_SAVED_ROUTES = 100;
const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface CloudSavedRouteRow {
  user_id: string;
  room_id: string;
  title: string;
  sport: string;
  distance_m: number;
  ascent_m: number;
  waypoint_count: number;
  pinned: boolean;
  updated_at: string;
}

function routesStorageKey(userId: string | null): string {
  return userId ? `${STORAGE_USER_ROUTES_PREFIX}${userId}` : STORAGE_ANON_ROUTES;
}

function tombstonesStorageKey(userId: string | null): string {
  return `${STORAGE_TOMBSTONES_PREFIX}${userId ?? 'anon'}`;
}

export function sortRoutes(routes: SavedRouteSummary[]): SavedRouteSummary[] {
  return [...routes].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  });
}

function fromCloudRow(row: CloudSavedRouteRow): SavedRouteSummary {
  return {
    roomId: row.room_id,
    title: row.title || 'Untitled Course',
    sport: row.sport === 'bike' ? 'bike' : 'run',
    distanceMeters: Number.isFinite(row.distance_m) ? row.distance_m : 0,
    ascentMeters: Number.isFinite(row.ascent_m) ? row.ascent_m : 0,
    waypointCount: Number.isFinite(row.waypoint_count) ? row.waypoint_count : 0,
    pinned: Boolean(row.pinned),
    updatedAt: row.updated_at || new Date().toISOString(),
  };
}

function toCloudRow(userId: string, r: SavedRouteSummary): CloudSavedRouteRow {
  return {
    user_id: userId,
    room_id: r.roomId,
    title: r.title.trim() || 'Untitled Course',
    sport: r.sport === 'bike' ? 'bike' : 'run',
    distance_m: Math.round(r.distanceMeters * 10) / 10,
    ascent_m: Math.round(r.ascentMeters * 10) / 10,
    waypoint_count: Math.max(0, Math.round(r.waypointCount)),
    pinned: Boolean(r.pinned),
    updated_at: r.updatedAt,
  };
}

export function loadLocalSavedRoutes(userId: string | null = null): SavedRouteSummary[] {
  try {
    const raw = localStorage.getItem(routesStorageKey(userId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const valid: SavedRouteSummary[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Partial<SavedRouteSummary>;
      if (typeof obj.roomId !== 'string' || !obj.roomId) continue;
      valid.push({
        roomId: obj.roomId,
        title: typeof obj.title === 'string' && obj.title.trim() ? obj.title : 'Untitled Course',
        sport: obj.sport === 'bike' ? 'bike' : 'run',
        distanceMeters:
          typeof obj.distanceMeters === 'number' && Number.isFinite(obj.distanceMeters)
            ? obj.distanceMeters
            : 0,
        ascentMeters:
          typeof obj.ascentMeters === 'number' && Number.isFinite(obj.ascentMeters)
            ? obj.ascentMeters
            : 0,
        waypointCount:
          typeof obj.waypointCount === 'number' && Number.isFinite(obj.waypointCount)
            ? obj.waypointCount
            : 0,
        pinned: Boolean(obj.pinned),
        updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
      });
    }
    return sortRoutes(valid).slice(0, MAX_SAVED_ROUTES);
  } catch {
    return [];
  }
}

export function saveLocalSavedRoutes(
  routes: SavedRouteSummary[],
  userId: string | null = null
): void {
  try {
    localStorage.setItem(
      routesStorageKey(userId),
      JSON.stringify(sortRoutes(routes).slice(0, MAX_SAVED_ROUTES))
    );
  } catch {
    // Ignore storage quota errors
  }
}

function loadTombstones(userId: string | null): TombstoneMap {
  try {
    const raw = localStorage.getItem(tombstonesStorageKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const now = Date.now();
    const out: TombstoneMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v !== 'string') continue;
      const ts = Date.parse(v);
      if (Number.isFinite(ts) && now - ts <= TOMBSTONE_TTL_MS) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveTombstones(tombstones: TombstoneMap, userId: string | null): void {
  try {
    localStorage.setItem(tombstonesStorageKey(userId), JSON.stringify(tombstones));
  } catch {
    // Ignore storage quota errors
  }
}

export function getLastOpenedRoomId(): string | null {
  try {
    const val = localStorage.getItem(STORAGE_LAST_ROOM);
    if (val && /^[a-zA-Z0-9_-]{6,40}$/.test(val)) return val;
  } catch {
    // Ignore storage read errors
  }
  return null;
}

export function setLastOpenedRoomId(roomId: string): void {
  try {
    if (/^[a-zA-Z0-9_-]{6,40}$/.test(roomId)) {
      localStorage.setItem(STORAGE_LAST_ROOM, roomId);
    }
  } catch {
    // Ignore storage write errors
  }
}

export interface MergeResult {
  merged: SavedRouteSummary[];
  toPushToCloud: SavedRouteSummary[];
  toDeleteFromCloud: string[];
  nextTombstones: TombstoneMap;
}

/**
 * Pure Last-Write-Wins + Tombstone merge between local saved routes (scoped strictly
 * to the authenticated user + unowned anonymous routes) and cloud rows.
 *
 * Guarantees (verified by SavedRoutesSync.tla):
 * - Unpinning sticks: `pinned` is taken strictly from the newer `updatedAt` record.
 * - Deletions do not resurrect: a local tombstone suppresses any cloud row with `updatedAt <= deletedAt`
 *   and schedules it for cloud deletion.
 */
export function mergeSavedRoutesState(
  localRoutes: SavedRouteSummary[],
  cloudRoutes: SavedRouteSummary[],
  tombstones: TombstoneMap
): MergeResult {
  const byRoom = new Map<string, SavedRouteSummary>();
  const toPushToCloud: SavedRouteSummary[] = [];
  const toDeleteFromCloud: string[] = [];
  const nextTombstones: TombstoneMap = { ...tombstones };

  for (const c of cloudRoutes) {
    const deletedIso = nextTombstones[c.roomId];
    if (deletedIso) {
      const deletedTs = Date.parse(deletedIso) || 0;
      const cloudTs = Date.parse(c.updatedAt) || 0;
      if (cloudTs <= deletedTs) {
        // Local deletion wins over older or equal cloud state
        toDeleteFromCloud.push(c.roomId);
        continue;
      }
      // Route was explicitly re-saved on another device strictly after deletion
      delete nextTombstones[c.roomId];
    }
    byRoom.set(c.roomId, c);
  }

  for (const l of localRoutes) {
    const deletedIso = nextTombstones[l.roomId];
    if (deletedIso) {
      const deletedTs = Date.parse(deletedIso) || 0;
      const localTs = Date.parse(l.updatedAt) || 0;
      if (localTs <= deletedTs) {
        continue;
      }
      delete nextTombstones[l.roomId];
    }

    const existing = byRoom.get(l.roomId);
    if (!existing) {
      byRoom.set(l.roomId, l);
      toPushToCloud.push(l);
    } else {
      const localTs = Date.parse(l.updatedAt) || 0;
      const cloudTs = Date.parse(existing.updatedAt) || 0;
      if (localTs > cloudTs) {
        // Strict LWW: newer timestamp wins all fields including `pinned` (unpin sticks!)
        byRoom.set(l.roomId, l);
        toPushToCloud.push(l);
      }
    }
  }

  return {
    merged: sortRoutes(Array.from(byRoom.values())).slice(0, MAX_SAVED_ROUTES),
    toPushToCloud,
    toDeleteFromCloud,
    nextTombstones,
  };
}

async function mergeAndFetchCloudRoutes(
  userId: string,
  userLocalRoutes: SavedRouteSummary[],
  anonRoutes: SavedRouteSummary[],
  tombstones: TombstoneMap
): Promise<{ merged: SavedRouteSummary[]; nextTombstones: TombstoneMap }> {
  if (!supabase) return { merged: userLocalRoutes, nextTombstones: tombstones };

  const { data, error } = await supabase
    .from('saved_routes')
    .select(
      'user_id, room_id, title, sport, distance_m, ascent_m, waypoint_count, pinned, updated_at'
    )
    .eq('user_id', userId)
    .order('pinned', { ascending: false })
    .order('updated_at', { ascending: false })
    .limit(MAX_SAVED_ROUTES);

  if (error) {
    throw error;
  }

  const cloudRoutes = ((data ?? []) as CloudSavedRouteRow[]).map(fromCloudRow);

  // Combine user-scoped local routes with any pre-login anonymous routes (deduped by LWW)
  const combinedLocalMap = new Map<string, SavedRouteSummary>();
  for (const r of anonRoutes) combinedLocalMap.set(r.roomId, r);
  for (const r of userLocalRoutes) {
    const prev = combinedLocalMap.get(r.roomId);
    if (!prev || (Date.parse(r.updatedAt) || 0) >= (Date.parse(prev.updatedAt) || 0)) {
      combinedLocalMap.set(r.roomId, r);
    }
  }

  const { merged, toPushToCloud, toDeleteFromCloud, nextTombstones } = mergeSavedRoutesState(
    Array.from(combinedLocalMap.values()),
    cloudRoutes,
    tombstones
  );

  if (toPushToCloud.length > 0) {
    await supabase
      .from('saved_routes')
      .upsert(toPushToCloud.map((r) => toCloudRow(userId, r)), {
        onConflict: 'user_id,room_id',
      });
  }

  if (toDeleteFromCloud.length > 0) {
    await supabase
      .from('saved_routes')
      .delete()
      .eq('user_id', userId)
      .in('room_id', toDeleteFromCloud);
  }

  return { merged, nextTombstones };
}

export function useSavedRoutes() {
  const [routes, setRoutes] = useState<SavedRouteSummary[]>(() => loadLocalSavedRoutes(null));
  const [user, setUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState<boolean>(isSupabaseConfigured);
  const [syncing, setSyncing] = useState<boolean>(false);

  const routesRef = useRef(routes);
  const userRef = useRef(user);
  const syncGenRef = useRef(0);
  const lastSyncedUserIdRef = useRef<string | null>(null);

  useEffect(() => {
    routesRef.current = routes;
  }, [routes]);

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  const syncWithCloud = useCallback(async (activeUser: User, force = false) => {
    if (!force && lastSyncedUserIdRef.current === activeUser.id) return;
    lastSyncedUserIdRef.current = activeUser.id;
    const gen = ++syncGenRef.current;

    const userLocal = loadLocalSavedRoutes(activeUser.id);
    const anonLocal = loadLocalSavedRoutes(null);
    const tombstones = loadTombstones(activeUser.id);

    setSyncing(true);
    try {
      const { merged, nextTombstones } = await mergeAndFetchCloudRoutes(
        activeUser.id,
        userLocal,
        anonLocal,
        tombstones
      );

      // Discard stale sync result if a local edit, delete, or sign-out occurred mid-flight
      if (syncGenRef.current !== gen || userRef.current?.id !== activeUser.id) {
        return;
      }

      // Clear anonymous bucket once absorbed into this user's cloud account so signing out
      // can never leak User A's routes into a subsequent User B sign-in on the same browser.
      if (anonLocal.length > 0) {
        saveLocalSavedRoutes([], null);
      }
      saveLocalSavedRoutes(merged, activeUser.id);
      saveTombstones(nextTombstones, activeUser.id);
      routesRef.current = merged;
      setRoutes(merged);
    } catch {
      // Allow retry if initial sync failed offline
      if (lastSyncedUserIdRef.current === activeUser.id) {
        lastSyncedUserIdRef.current = null;
      }
    } finally {
      if (syncGenRef.current === gen) {
        setSyncing(false);
      }
    }
  }, []);

  // Initialize Supabase auth session (including magic-link PKCE code exchange) & listen for changes
  useEffect(() => {
    if (!supabase) return;

    let mounted = true;
    supabase.auth
      .getSession()
      .then(({ data }) => {
        if (!mounted) return;
        const sessionUser = data.session?.user ?? null;
        userRef.current = sessionUser;
        setUser(sessionUser);
        setAuthLoading(false);
        if (sessionUser) {
          const cached = loadLocalSavedRoutes(sessionUser.id);
          if (cached.length > 0) {
            routesRef.current = cached;
            setRoutes(cached);
          }
          void syncWithCloud(sessionUser);
        }
      })
      .catch(() => {
        if (mounted) setAuthLoading(false);
      });

    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!mounted) return;
      const nextUser = session?.user ?? null;
      const prevUserId = userRef.current?.id ?? null;
      userRef.current = nextUser;
      setUser(nextUser);
      setAuthLoading(false);

      if (nextUser) {
        // Strip PKCE ?code=... query parameter cleanly after magic link redirect
        try {
          const url = new URL(window.location.href);
          if (url.searchParams.has('code')) {
            url.searchParams.delete('code');
            window.history.replaceState({}, '', url.toString());
          }
        } catch {
          // Ignore URL cleanup errors
        }
        if (prevUserId !== nextUser.id) {
          const cached = loadLocalSavedRoutes(nextUser.id);
          routesRef.current = cached;
          setRoutes(cached);
        }
        void syncWithCloud(nextUser);
      } else if (prevUserId !== null) {
        // Signed out: isolate previous user's cloud routes from anonymous storage
        syncGenRef.current++;
        lastSyncedUserIdRef.current = null;
        const anonOnly = loadLocalSavedRoutes(null);
        routesRef.current = anonOnly;
        setRoutes(anonOnly);
      }
    });

    return () => {
      mounted = false;
      sub.subscription.unsubscribe();
    };
  }, [syncWithCloud]);

  const upsertRoute = useCallback(
    (entry: Omit<SavedRouteSummary, 'pinned' | 'updatedAt'> & { pinned?: boolean }) => {
      syncGenRef.current++;
      const activeUser = userRef.current;
      const scopeUserId = activeUser?.id ?? null;
      const prev = routesRef.current;
      const existing = prev.find((r) => r.roomId === entry.roomId);
      const nowIso = new Date().toISOString();
      const nextItem: SavedRouteSummary = {
        roomId: entry.roomId,
        title: entry.title.trim() || 'Untitled Course',
        sport: entry.sport,
        distanceMeters: entry.distanceMeters,
        ascentMeters: entry.ascentMeters,
        waypointCount: entry.waypointCount,
        pinned: entry.pinned ?? existing?.pinned ?? false,
        updatedAt: nowIso,
      };

      // Clear any previous deletion tombstone if the user actively re-saves this room
      const tombstones = loadTombstones(scopeUserId);
      if (tombstones[entry.roomId]) {
        delete tombstones[entry.roomId];
        saveTombstones(tombstones, scopeUserId);
      }

      const nextList = sortRoutes([
        nextItem,
        ...prev.filter((r) => r.roomId !== entry.roomId),
      ]).slice(0, MAX_SAVED_ROUTES);

      routesRef.current = nextList;
      setRoutes(nextList);
      saveLocalSavedRoutes(nextList, scopeUserId);

      if (supabase && activeUser) {
        void supabase
          .from('saved_routes')
          .upsert(toCloudRow(activeUser.id, nextItem), {
            onConflict: 'user_id,room_id',
          });
      }
    },
    []
  );

  const togglePin = useCallback((roomId: string) => {
    syncGenRef.current++;
    const activeUser = userRef.current;
    const scopeUserId = activeUser?.id ?? null;
    const prev = routesRef.current;
    const target = prev.find((r) => r.roomId === roomId);
    if (!target) return;
    // Bump updatedAt so LWW merge preserves both pin and unpin across devices
    const updated: SavedRouteSummary = {
      ...target,
      pinned: !target.pinned,
      updatedAt: new Date().toISOString(),
    };
    const nextList = sortRoutes(prev.map((r) => (r.roomId === roomId ? updated : r)));
    routesRef.current = nextList;
    setRoutes(nextList);
    saveLocalSavedRoutes(nextList, scopeUserId);

    if (supabase && activeUser) {
      void supabase
        .from('saved_routes')
        .upsert(toCloudRow(activeUser.id, updated), {
          onConflict: 'user_id,room_id',
        });
    }
  }, []);

  const removeRoute = useCallback((roomId: string) => {
    syncGenRef.current++;
    const activeUser = userRef.current;
    const scopeUserId = activeUser?.id ?? null;
    const nextList = routesRef.current.filter((r) => r.roomId !== roomId);
    routesRef.current = nextList;
    setRoutes(nextList);
    saveLocalSavedRoutes(nextList, scopeUserId);

    // Record local deletion tombstone so overlapping or later syncs never resurrect this route
    const tombstones = loadTombstones(scopeUserId);
    tombstones[roomId] = new Date().toISOString();
    saveTombstones(tombstones, scopeUserId);

    if (supabase && activeUser) {
      void supabase
        .from('saved_routes')
        .delete()
        .eq('user_id', activeUser.id)
        .eq('room_id', roomId);
    }
  }, []);

  const sendMagicLink = useCallback(async (email: string): Promise<{ error: string | null }> => {
    if (!supabase) {
      return { error: 'Cloud sync is not configured.' };
    }
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      return { error: 'Enter a valid email address.' };
    }
    const { error } = await supabase.auth.signInWithOtp({
      email: cleanEmail,
      options: {
        shouldCreateUser: true,
        emailRedirectTo: window.location.href,
      },
    });
    return { error: error ? error.message : null };
  }, []);

  const verifyEmailCode = useCallback(
    async (email: string, code: string): Promise<{ error: string | null }> => {
      if (!supabase) {
        return { error: 'Cloud sync is not configured.' };
      }
      const cleanEmail = email.trim().toLowerCase();
      const cleanToken = code.replace(/\s+/g, '');
      if (cleanToken.length < 6) {
        return { error: 'Enter the 6-digit code from your email.' };
      }
      const { error } = await supabase.auth.verifyOtp({
        email: cleanEmail,
        token: cleanToken,
        type: 'email',
      });
      return { error: error ? error.message : null };
    },
    []
  );

  const signOut = useCallback(async () => {
    if (!supabase) return;
    syncGenRef.current++;
    lastSyncedUserIdRef.current = null;
    const prevUserId = userRef.current?.id ?? null;
    await supabase.auth.signOut();
    userRef.current = null;
    setUser(null);
    // Clear previous user's locally cached cloud routes on sign-out to prevent cross-account leaks
    if (prevUserId) {
      try {
        localStorage.removeItem(routesStorageKey(prevUserId));
        localStorage.removeItem(tombstonesStorageKey(prevUserId));
      } catch {
        // Ignore storage removal errors
      }
    }
    const anonRoutes = loadLocalSavedRoutes(null);
    routesRef.current = anonRoutes;
    setRoutes(anonRoutes);
  }, []);

  const refreshCloud = useCallback(async () => {
    if (userRef.current) {
      await syncWithCloud(userRef.current, true);
    }
  }, [syncWithCloud]);

  return {
    routes,
    user,
    authLoading,
    syncing,
    isCloudEnabled: isSupabaseConfigured,
    upsertRoute,
    togglePin,
    removeRoute,
    sendMagicLink,
    verifyEmailCode,
    signOut,
    refreshCloud,
  };
}
