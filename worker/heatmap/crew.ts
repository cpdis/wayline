import { isValidRoomId } from '../../shared/roomId';
import { MAX_ENCODED_LENGTH, type HeatmapSport } from '../../shared/heatmap/track';

/**
 * Crew heatmap: GET /api/rooms-heatmap/:roomId returns the merged simplified tracks of everyone
 * who turned on "Share my heatmap in this room".
 *
 * Access rule: the caller must be signed in, Pro, and must themselves share their heatmap in
 * that room. Knowing the room id is not enough. Rooms are protected only by their id, and a room
 * link is routinely pasted into group chats; someone's running history near their home deserves
 * more than "anyone who ever saw the link". Requiring the caller to be in the share set means
 * every viewer is a paid, signed-in account that has put its own tracks on the table, and what a
 * sharer sees in `contributors` counts every account that can see theirs.
 *
 * This is "shared with people in this room", not anonymity (plan A7.2): tracks carry no ids or
 * dates and are not grouped by owner, but with one or two contributors everyone can tell whose
 * they are, and the UI says so.
 */
export interface CrewTrack {
  s: HeatmapSport;
  p: string;
}

export interface CrewPayload {
  /** Members sharing in this room (Pro right now). */
  sharers: number;
  /** Members whose tracks are in `tracks`. */
  contributors: number;
  truncated: boolean;
  tracks: CrewTrack[];
}

export interface CrewDeps {
  /** True when this user has a `room_heatmap_shares` row for the room. Rejects when unreachable. */
  isSharer(roomId: string, userId: string): Promise<boolean>;
  /** True when this user has at least one heatmap track of their own. Rejects when unreachable. */
  hasOwnTracks(userId: string): Promise<boolean>;
  /** True when this user has a signed-in connection open in the room now. Rejects when unreachable. */
  isInRoom(roomId: string, userId: string): Promise<boolean>;
  /** `select public.room_heatmap_tracks(roomId)`. Rejects when unreachable. */
  aggregate(roomId: string): Promise<unknown>;
  now(): number;
}

export const CREW_CACHE_TTL_MS = 30_000;
const CREW_CACHE_MAX_ROOMS = 100;
/** Hard ceilings re-checked here, whatever the SQL function returned. */
const MAX_TRACKS = 3000;
const MAX_TOTAL_CHARS = 3_200_000;
/** Polyline characters (ASCII 63 to 126) plus the part separator `;`. */
const POLYLINE_RE = /^[?-~;]+$/;

const cache = new Map<string, { payload: CrewPayload; until: number }>();

export function clearCrewCache(): void {
  cache.clear();
}

/**
 * Rebuilds the payload field by field, so nothing the database returns beyond sport and geometry
 * (a user id, a date, a new column added later) can reach a client by accident.
 */
export function sanitizeCrewPayload(raw: unknown): CrewPayload {
  const empty: CrewPayload = { sharers: 0, contributors: 0, truncated: false, tracks: [] };
  if (typeof raw !== 'object' || raw === null) return empty;
  const value = raw as Record<string, unknown>;
  const count = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
  const tracks: CrewTrack[] = [];
  let truncated = value.truncated === true;
  let chars = 0;
  if (Array.isArray(value.tracks)) {
    for (const item of value.tracks) {
      if (typeof item !== 'object' || item === null) continue;
      const { s, p } = item as Record<string, unknown>;
      if (s !== 'run' && s !== 'bike' && s !== 'other') continue;
      if (typeof p !== 'string' || p.length === 0 || p.length > MAX_ENCODED_LENGTH || !POLYLINE_RE.test(p)) {
        continue;
      }
      if (tracks.length >= MAX_TRACKS || chars + p.length > MAX_TOTAL_CHARS) {
        truncated = true;
        break;
      }
      chars += p.length;
      tracks.push({ s, p });
    }
  }
  return { sharers: count(value.sharers), contributors: count(value.contributors), truncated, tracks };
}

export type CrewResult =
  | { status: 200; payload: CrewPayload }
  | { status: 400 | 403 | 503; error: string; code: string };

/** The endpoint after authentication: `userId` is a verified, currently Pro account. */
export async function crewHeatmap(roomId: string, userId: string, deps: CrewDeps): Promise<CrewResult> {
  if (!isValidRoomId(roomId)) return { status: 400, error: 'Invalid room', code: 'invalid_room' };

  // Membership is checked on every request and never cached: turning sharing off must lock the
  // caller out at once.
  // A share row alone is self-service (any Pro account can insert one for any room id), so the
  // caller must also have tracks of their own on the table and be in the room right now.
  let sharer: boolean;
  let ownTracks: boolean;
  let inRoom: boolean;
  try {
    [sharer, ownTracks, inRoom] = await Promise.all([
      deps.isSharer(roomId, userId),
      deps.hasOwnTracks(userId),
      deps.isInRoom(roomId, userId),
    ]);
  } catch {
    return { status: 503, error: 'The group heatmap is unavailable right now.', code: 'unavailable' };
  }
  if (!sharer || !ownTracks) {
    return {
      status: 403,
      error: 'Share your own heatmap on this route to see the group heatmap.',
      code: 'not_sharing',
    };
  }
  if (!inRoom) {
    return { status: 403, error: 'Open this route while signed in to see the group heatmap.', code: 'not_in_room' };
  }

  const now = deps.now();
  const hit = cache.get(roomId);
  if (hit && hit.until > now) return { status: 200, payload: hit.payload };

  let payload: CrewPayload;
  try {
    payload = sanitizeCrewPayload(await deps.aggregate(roomId));
  } catch {
    return { status: 503, error: 'The group heatmap is unavailable right now.', code: 'unavailable' };
  }
  if (cache.size >= CREW_CACHE_MAX_ROOMS) cache.clear();
  cache.set(roomId, { payload, until: now + CREW_CACHE_TTL_MS });
  return { status: 200, payload };
}

