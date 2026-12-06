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

const STORAGE_SAVED_ROUTES = 'wayline:saved_routes_v1';
const STORAGE_LAST_ROOM = 'wayline:last_room_v1';
const MAX_SAVED_ROUTES = 100;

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

function sortRoutes(routes: SavedRouteSummary[]): SavedRouteSummary[] {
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

export function loadLocalSavedRoutes(): SavedRouteSummary[] {
  try {
    const raw = localStorage.getItem(STORAGE_SAVED_ROUTES);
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

export function saveLocalSavedRoutes(routes: SavedRouteSummary[]): void {
  try {
    localStorage.setItem(
      STORAGE_SAVED_ROUTES,
      JSON.stringify(sortRoutes(routes).slice(0, MAX_SAVED_ROUTES))
    );
  } catch {
    // Ignore storage quota errors
  }
}

export function getLastOpenedRoomId(): string | null {
  try {
    const val = localStorage.getItem(STORAGE_LAST_ROOM);
    if (val && /^[a-zA-Z0-9_-]{4,40}$/.test(val)) return val;
  } catch {
    // Ignore storage read errors
  }
  return null;
}

export function setLastOpenedRoomId(roomId: string): void {
  try {
    if (/^[a-zA-Z0-9_-]{4,40}$/.test(roomId)) {
      localStorage.setItem(STORAGE_LAST_ROOM, roomId);
    }
  } catch {
    // Ignore storage write errors
  }
}

async function mergeAndFetchCloudRoutes(
  userId: string,
  localRoutes: SavedRouteSummary[]
): Promise<SavedRouteSummary[]> {
  if (!supabase) return localRoutes;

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
  const byRoom = new Map<string, SavedRouteSummary>();
  for (const c of cloudRoutes) {
    byRoom.set(c.roomId, c);
  }

  const toPushToCloud: SavedRouteSummary[] = [];

  for (const l of localRoutes) {
    const existing = byRoom.get(l.roomId);
    if (!existing) {
      byRoom.set(l.roomId, l);
      toPushToCloud.push(l);
    } else {
      const localTs = Date.parse(l.updatedAt) || 0;
      const cloudTs = Date.parse(existing.updatedAt) || 0;
      const mergedPinned = l.pinned || existing.pinned;
      if (localTs > cloudTs || mergedPinned !== existing.pinned) {
        const winner = localTs >= cloudTs ? { ...l, pinned: mergedPinned } : { ...existing, pinned: mergedPinned };
        byRoom.set(l.roomId, winner);
        toPushToCloud.push(winner);
      }
    }
  }

  if (toPushToCloud.length > 0) {
    await supabase
      .from('saved_routes')
      .upsert(toPushToCloud.map((r) => toCloudRow(userId, r)), {
        onConflict: 'user_id,room_id',
      });
  }

  const merged = sortRoutes(Array.from(byRoom.values())).slice(0, MAX_SAVED_ROUTES);
  saveLocalSavedRoutes(merged);
  return merged;
}

export function useSavedRoutes() {
  const [routes, setRoutes] = useState<SavedRouteSummary[]>(() => loadLocalSavedRoutes());
  const [user, setUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState<boolean>(isSupabaseConfigured);
  const [syncing, setSyncing] = useState<boolean>(false);

  const routesRef = useRef(routes);
  routesRef.current = routes;
  const userRef = useRef(user);
  userRef.current = user;

  const syncWithCloud = useCallback(async (activeUser: User) => {
    setSyncing(true);
    try {
      const merged = await mergeAndFetchCloudRoutes(activeUser.id, routesRef.current);
      setRoutes(merged);
    } catch {
      // Fall back quietly to local routes if offline or paused
    } finally {
      setSyncing(false);
    }
  }, []);

  // Initialize Supabase auth session (including magic-link PKCE code exchange) & listen for changes
  useEffect(() => {
    if (!supabase) {
      setAuthLoading(false);
      return;
    }

    let mounted = true;
    supabase.auth
      .getSession()
      .then(({ data }) => {
        if (!mounted) return;
        const sessionUser = data.session?.user ?? null;
        setUser(sessionUser);
        setAuthLoading(false);
        if (sessionUser) {
          void syncWithCloud(sessionUser);
        }
      })
      .catch(() => {
        if (mounted) setAuthLoading(false);
      });

    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!mounted) return;
      const nextUser = session?.user ?? null;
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
        void syncWithCloud(nextUser);
      }
    });

    return () => {
      mounted = false;
      sub.subscription.unsubscribe();
    };
  }, [syncWithCloud]);

  const upsertRoute = useCallback(
    (entry: Omit<SavedRouteSummary, 'pinned' | 'updatedAt'> & { pinned?: boolean }) => {
      const prev = routesRef.current;
      const existing = prev.find((r) => r.roomId === entry.roomId);
      const nextItem: SavedRouteSummary = {
        roomId: entry.roomId,
        title: entry.title.trim() || 'Untitled Course',
        sport: entry.sport,
        distanceMeters: entry.distanceMeters,
        ascentMeters: entry.ascentMeters,
        waypointCount: entry.waypointCount,
        pinned: entry.pinned ?? existing?.pinned ?? false,
        updatedAt: new Date().toISOString(),
      };

      const nextList = sortRoutes([
        nextItem,
        ...prev.filter((r) => r.roomId !== entry.roomId),
      ]).slice(0, MAX_SAVED_ROUTES);

      setRoutes(nextList);
      saveLocalSavedRoutes(nextList);

      const activeUser = userRef.current;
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
    const prev = routesRef.current;
    const target = prev.find((r) => r.roomId === roomId);
    if (!target) return;
    const updated: SavedRouteSummary = {
      ...target,
      pinned: !target.pinned,
    };
    const nextList = sortRoutes(prev.map((r) => (r.roomId === roomId ? updated : r)));
    setRoutes(nextList);
    saveLocalSavedRoutes(nextList);

    const activeUser = userRef.current;
    if (supabase && activeUser) {
      void supabase
        .from('saved_routes')
        .upsert(toCloudRow(activeUser.id, updated), {
          onConflict: 'user_id,room_id',
        });
    }
  }, []);

  const removeRoute = useCallback((roomId: string) => {
    const nextList = routesRef.current.filter((r) => r.roomId !== roomId);
    setRoutes(nextList);
    saveLocalSavedRoutes(nextList);

    const activeUser = userRef.current;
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
    await supabase.auth.signOut();
    setUser(null);
  }, []);

  const refreshCloud = useCallback(async () => {
    if (userRef.current) {
      await syncWithCloud(userRef.current);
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
