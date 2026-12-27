import type { ApiKeysConfig, DistanceUnit, FlatSpeeds, UserProfile } from '../types/route';
import { toAvatarRef } from '../../shared/avatar';
import { DEFAULT_FLAT_SPEEDS } from './geo';
import { getLastOpenedRoomId } from './savedRoutes';

const STORAGE_KEYS_CONFIG = 'wayline:api_keys_v1';
const STORAGE_USER_PROFILE = 'wayline:user_profile_v1';
const STORAGE_UNIT = 'wayline:distance_unit_v1';
const STORAGE_FLAT_SPEEDS = 'wayline:flat_speeds_v1';
const STORAGE_ONBOARDING = 'wayline:onboarding_v1';
const STORAGE_DISTANCE_MARKERS = 'wayline:distance_markers_v1';

export interface OnboardingState {
  profileCompleted: boolean;
  routesHintDismissed: boolean;
  exportHintDismissed: boolean;
  /** The one-time "You're viewing this route" tip (view-first on touch). */
  viewFirstHintDismissed: boolean;
}

export const COLLABORATOR_COLORS = [
  '#2563EB', // Cobalt
  '#059669', // Emerald
  '#E11D48', // Rose
  '#D97706', // Amber
  '#0D9488', // Teal
  '#0284C7', // Sky
];

const ADJECTIVES = ['Swift', 'Alpine', 'Ridge', 'Trail', 'Cadence', 'Summit', 'Pace', 'Coast'];
const NOUNS = ['Runner', 'Cyclist', 'Climber', 'Pacer', 'Scout', 'Strider', 'Rider'];

export function createId(prefix = 'id'): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${hex}`;
}

export function generateRoomId(): string {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let raw = '';
  for (let i = 0; i < 12; i++) {
    raw += chars[(bytes[i] ?? 0) % chars.length] ?? 'a';
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

/**
 * Reads or initializes the shareable room ID from URL path (/r/<roomId>) or query (?room=<roomId>).
 * When visiting the bare root URL, automatically resumes the user's most recently opened route.
 */
export function resolveRoomIdFromUrl(): string {
  const url = new URL(window.location.href);
  const pathMatch = url.pathname.match(/^\/r\/([a-zA-Z0-9_-]{6,40})$/);
  if (pathMatch && pathMatch[1]) {
    return pathMatch[1];
  }
  const queryRoom = url.searchParams.get('room');
  if (queryRoom && /^[a-zA-Z0-9_-]{6,40}$/.test(queryRoom)) {
    return queryRoom;
  }

  const targetId = getLastOpenedRoomId() || generateRoomId();
  url.pathname = `/r/${targetId}`;
  url.searchParams.delete('room');
  window.history.replaceState({}, '', url.toString());
  return targetId;
}

export function createFreshRoomUrl(): string {
  const freshId = generateRoomId();
  const url = new URL(window.location.origin);
  url.pathname = `/r/${freshId}`;
  return url.toString();
}

export function loadCustomApiKeys(): ApiKeysConfig {
  let stored: Partial<ApiKeysConfig> = {};
  try {
    const raw = localStorage.getItem(STORAGE_KEYS_CONFIG);
    if (raw) stored = JSON.parse(raw) as Partial<ApiKeysConfig>;
  } catch {
    // Ignore malformed localStorage
  }

  return {
    liveblocksPublicKey: (stored.liveblocksPublicKey || '').trim(),
    mapboxToken: (stored.mapboxToken || '').trim(),
    stadiaApiKey: import.meta.env.DEV ? (stored.stadiaApiKey || '').trim() : '',
  };
}

export function getBuiltInKeyStatus(): {
  liveblocks: boolean;
  mapbox: boolean;
  stadia: boolean;
} {
  return {
    // In production, Liveblocks connects via server-side /api/liveblocks-auth using LIVEBLOCKS_SECRET_KEY
    liveblocks: import.meta.env.DEV
      ? Boolean((import.meta.env.VITE_LIVEBLOCKS_PUBLIC_KEY || '').trim())
      : true,
    mapbox: Boolean((import.meta.env.VITE_MAPBOX_TOKEN || '').trim()),
    // In production, Stadia routing is served strictly via server-side /api/route & /api/elevation
    stadia: import.meta.env.DEV
      ? Boolean((import.meta.env.VITE_STADIA_API_KEY || '').trim())
      : true,
  };
}

export function loadApiKeys(): ApiKeysConfig {
  const custom = loadCustomApiKeys();

  return {
    // Never ship or use a browser-side Liveblocks public key in production builds
    liveblocksPublicKey: import.meta.env.DEV
      ? custom.liveblocksPublicKey || (import.meta.env.VITE_LIVEBLOCKS_PUBLIC_KEY || '').trim()
      : '',
    mapboxToken: custom.mapboxToken || (import.meta.env.VITE_MAPBOX_TOKEN || '').trim(),
    // Never ship or use a browser-side Stadia key in production builds
    stadiaApiKey: import.meta.env.DEV
      ? custom.stadiaApiKey || (import.meta.env.VITE_STADIA_API_KEY || '').trim()
      : '',
  };
}

export function saveApiKeys(keys: ApiKeysConfig): void {
  localStorage.setItem(STORAGE_KEYS_CONFIG, JSON.stringify(keys));
}

export function loadUserProfile(): UserProfile {
  try {
    const raw = localStorage.getItem(STORAGE_USER_PROFILE);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<UserProfile>;
      if (parsed.userId && parsed.name && parsed.color) {
        const avatar = toAvatarRef(parsed.avatar);
        return {
          userId: parsed.userId,
          name: parsed.name,
          color: parsed.color,
          ...(avatar ? { avatar } : {}),
        };
      }
    }
  } catch {
    // Fall back to fresh random profile
  }

  const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)] ?? 'Swift';
  const noun = NOUNS[Math.floor(Math.random() * NOUNS.length)] ?? 'Runner';
  const color =
    COLLABORATOR_COLORS[Math.floor(Math.random() * COLLABORATOR_COLORS.length)] ?? '#2563EB';

  const profile: UserProfile = {
    userId: createId('usr'),
    name: `${adj} ${noun}`,
    color,
  };
  saveUserProfile(profile);
  return profile;
}

export function saveUserProfile(profile: UserProfile): void {
  localStorage.setItem(STORAGE_USER_PROFILE, JSON.stringify(profile));
}

export function loadDistanceUnit(): DistanceUnit {
  const stored = localStorage.getItem(STORAGE_UNIT);
  return stored === 'mi' ? 'mi' : 'km';
}

export function saveDistanceUnit(unit: DistanceUnit): void {
  localStorage.setItem(STORAGE_UNIT, unit);
}

/** Run pace and ride speed for the estimated time; anything missing or implausible is the default. */
export function loadFlatSpeeds(): FlatSpeeds {
  const within = (v: unknown, min: number, max: number, fallback: number) =>
    typeof v === 'number' && v >= min && v <= max ? v : fallback;
  try {
    const p = JSON.parse(localStorage.getItem(STORAGE_FLAT_SPEEDS) ?? '{}') as Partial<
      Record<keyof FlatSpeeds, unknown>
    >;
    return {
      runSecondsPerKm: within(p.runSecondsPerKm, 60, 1800, DEFAULT_FLAT_SPEEDS.runSecondsPerKm),
      rideKmh: within(p.rideKmh, 3, 200, DEFAULT_FLAT_SPEEDS.rideKmh),
    };
  } catch {
    return DEFAULT_FLAT_SPEEDS;
  }
}

export function saveFlatSpeeds(speeds: FlatSpeeds): void {
  try {
    localStorage.setItem(STORAGE_FLAT_SPEEDS, JSON.stringify(speeds));
  } catch {
    // Ignore storage quota or private mode restrictions
  }
}

/** Numbered km / mi markers along the route: on unless this device turned them off. */
export function loadDistanceMarkersEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_DISTANCE_MARKERS) !== 'off';
  } catch {
    return true;
  }
}

export function saveDistanceMarkersEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(STORAGE_DISTANCE_MARKERS, enabled ? 'on' : 'off');
  } catch {
    // Ignore storage quota or private mode restrictions
  }
}

export function hasStoredUserProfile(): boolean {
  try {
    return Boolean(localStorage.getItem(STORAGE_USER_PROFILE));
  } catch {
    return false;
  }
}

export function saveOnboardingState(state: OnboardingState): void {
  try {
    localStorage.setItem(STORAGE_ONBOARDING, JSON.stringify(state));
  } catch {
    // Ignore storage quota or private mode restrictions
  }
}

export function loadOnboardingState(hadStoredProfile: boolean): OnboardingState {
  try {
    const raw = localStorage.getItem(STORAGE_ONBOARDING);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<OnboardingState>;
      return {
        profileCompleted: Boolean(parsed.profileCompleted),
        routesHintDismissed: Boolean(parsed.routesHintDismissed),
        exportHintDismissed: Boolean(parsed.exportHintDismissed),
        viewFirstHintDismissed: Boolean(parsed.viewFirstHintDismissed),
      };
    }
  } catch {
    // Fall back to defaults
  }

  const initial: OnboardingState = {
    profileCompleted: hadStoredProfile,
    routesHintDismissed: false,
    exportHintDismissed: false,
    viewFirstHintDismissed: false,
  };
  saveOnboardingState(initial);
  return initial;
}
