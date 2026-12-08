import type { MapComment, RouteMeta, RouteSegment } from '../types/route';
import { getAccessToken } from './entitlements';
import { haversineMeters } from './geo';

export type GarminActivityType =
  | 'RUNNING'
  | 'TRAIL_RUNNING'
  | 'ROAD_CYCLING'
  | 'GRAVEL_CYCLING'
  | 'MOUNTAIN_BIKING'
  | 'HIKING'
  | 'OTHER';

export const GARMIN_ACTIVITY_OPTIONS: ReadonlyArray<{
  value: GarminActivityType;
  label: string;
}> = [
  { value: 'RUNNING', label: 'Running' },
  { value: 'TRAIL_RUNNING', label: 'Trail Running' },
  { value: 'ROAD_CYCLING', label: 'Road Cycling' },
  { value: 'GRAVEL_CYCLING', label: 'Gravel Cycling' },
  { value: 'MOUNTAIN_BIKING', label: 'Mountain Biking' },
  { value: 'HIKING', label: 'Hiking' },
  { value: 'OTHER', label: 'Other' },
];

export type GarminCoursePointType =
  | 'GENERIC'
  | 'SUMMIT'
  | 'VALLEY'
  | 'WATER'
  | 'FOOD'
  | 'DANGER'
  | 'FIRST_AID'
  | 'SPRINT'
  | 'CAMPSITE'
  | 'AID_STATION'
  | 'REST_AREA'
  | 'CHECKPOINT'
  | 'SHELTER'
  | 'MEETING_SPOT'
  | 'OVERLOOK'
  | 'TOILET'
  | 'SHARP_CURVE'
  | 'STEEP_INCLINE'
  | 'TUNNEL'
  | 'BRIDGE'
  | 'OBSTACLE'
  | 'CROSSING'
  | 'STORE'
  | 'ALERT'
  | 'INFO';

export interface GarminGeoPoint {
  latitude: number;
  longitude: number;
  elevation?: number;
  distance?: number;
  information?: {
    name: string;
    coursePointType: GarminCoursePointType;
  };
}

export interface GarminCourseCreatePayload {
  courseName: string;
  description?: string;
  distance: number;
  elevationGain: number;
  elevationLoss: number;
  geoPoints: GarminGeoPoint[];
  activityType: GarminActivityType;
  coordinateSystem: 'WGS84';
}

export interface GarminStatusResponse {
  configured: boolean;
  connected: boolean;
  hasCourseImport: boolean;
  expiresAt?: number;
  /** True when the connection is stored on the Wayline account (Pro) and works on every device. */
  syncedToAccount: boolean;
}

export interface GarminSendResponse {
  ok: true;
  courseId: number | string | null;
  courseName: string;
  garminUrl: string;
}

export interface GarminSendError {
  ok: false;
  error: string;
  code?: 'REAUTH_REQUIRED' | 'PERMISSION_REQUIRED' | 'RATE_LIMITED';
}

// Per Garmin Courses API Section 3.7: consecutive geo-points must be <= 100 m apart,
// and total points should stay within ~10,000.
const MAX_GAP_METERS = 95;
const MAX_GEO_POINTS = 9_800;

export function defaultGarminActivityType(meta: RouteMeta): GarminActivityType {
  if (meta.sport === 'bike') {
    if (meta.preferRoads) return 'ROAD_CYCLING';
    return meta.defaultMode === 'trail' ? 'GRAVEL_CYCLING' : 'ROAD_CYCLING';
  }
  return meta.preferRoads ? 'RUNNING' : 'RUNNING';
}

/**
 * Labels that lead pins created from the map overlay ("Toilets · Waterfront Park"). The label
 * decides the type, so a place name containing another keyword cannot change it.
 */
const LEADING_LABEL_TYPES: ReadonlyArray<[RegExp, GarminCoursePointType]> = [
  [/^(?:water(?:\s+fountain)?|drinking\s+water)\s*[·:\-–]/, 'WATER'],
  [/^toilets?\s*[·:\-–]/, 'TOILET'],
  [/^caf(?:e|é)s?\s*[·:\-–]/, 'FOOD'],
];

export function inferGarminCoursePointType(text: string): GarminCoursePointType {
  const lower = text.toLowerCase().trim();
  for (const [re, type] of LEADING_LABEL_TYPES) {
    if (re.test(lower)) return type;
  }
  if (/\b(water|fountains?|taps?|hydration|drinks?|bottles?|refills?|bubblers?)\b/.test(lower)) {
    return 'WATER';
  }
  if (/\b(toilets?|restrooms?|bathrooms?|loos?|wc|porta)\b/.test(lower)) return 'TOILET';
  if (
    /\b(coffee|cafes?|baker(?:y|ies)|food|breakfast|lunch|brunch|snacks?|gels?|eat)\b|(?:^|[^a-z])cafés?/.test(lower)
  ) {
    return 'FOOD';
  }
  if (/\b(stores?|shops?|servos?|supermarkets?|markets?|delis?)\b/.test(lower)) return 'STORE';
  if (/\b(aid|stations?|checkpoints?)\b/.test(lower)) return 'AID_STATION';
  if (/\b(first\s*aid|medics?|hospitals?)\b/.test(lower)) return 'FIRST_AID';
  if (/\b(meet|meeting|start|regroup|car\s*parks?|parking)\b/.test(lower)) return 'MEETING_SPOT';
  if (/\b(views?|lookouts?|overlooks?|scenic|vistas?)\b/.test(lower)) return 'OVERLOOK';
  if (/\b(summits?|peaks?|crests?|trig|top\s+of)\b/.test(lower)) return 'SUMMIT';
  if (/\b(bridges?|footbridges?|overpass(?:es)?)\b/.test(lower)) return 'BRIDGE';
  if (/\b(tunnels?|underpass(?:es)?)\b/.test(lower)) return 'TUNNEL';
  if (/\b(crossings?|crosswalks?|lights|traffic|highways?|road\s+cross)\b/.test(lower)) {
    return 'CROSSING';
  }
  if (/\b(steep|climbs?|hills?|pinch|stairs|steps)\b/.test(lower)) return 'STEEP_INCLINE';
  if (/\b(danger|caution|careful|hazards?|slippery|mud|dogs?|watch\s+out|closed)\b/.test(lower)) {
    return 'DANGER';
  }
  if (/\b(shelters?|huts?|gazebos?)\b/.test(lower)) return 'SHELTER';
  if (/\b(sprints?|fast|strides?|kick)\b/.test(lower)) return 'SPRINT';
  return 'INFO';
}

interface WorkingPoint {
  lng: number;
  lat: number;
  ele: number;
  distMeters: number;
  information?: {
    name: string;
    coursePointType: GarminCoursePointType;
  };
}

function roundCoord(val: number): number {
  return Math.round(val * 1e6) / 1e6;
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

function flattenAndDensify(segments: RouteSegment[]): WorkingPoint[] {
  const raw: Array<[number, number, number]> = [];
  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s];
    if (!seg) continue;
    for (let i = 0; i < seg.coords.length; i++) {
      if (s > 0 && i === 0) continue;
      const pt = seg.coords[i];
      if (!pt) continue;
      const [lng, lat, ele] = pt;
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;
      const prev = raw[raw.length - 1];
      if (prev && haversineMeters(prev[0], prev[1], lng, lat) < 0.5) continue;
      raw.push([lng, lat, Number.isFinite(ele) ? ele : 0]);
    }
  }

  if (raw.length === 0) return [];

  const densified: WorkingPoint[] = [];
  let cumDist = 0;
  const first = raw[0]!;
  densified.push({ lng: first[0], lat: first[1], ele: first[2], distMeters: 0 });

  for (let i = 1; i < raw.length; i++) {
    const prev = raw[i - 1]!;
    const curr = raw[i]!;
    const span = haversineMeters(prev[0], prev[1], curr[0], curr[1]);
    if (span > MAX_GAP_METERS) {
      const steps = Math.ceil(span / MAX_GAP_METERS);
      for (let k = 1; k < steps; k++) {
        const t = k / steps;
        const lng = prev[0] + (curr[0] - prev[0]) * t;
        const lat = prev[1] + (curr[1] - prev[1]) * t;
        const ele = prev[2] + (curr[2] - prev[2]) * t;
        const last = densified[densified.length - 1]!;
        cumDist += haversineMeters(last.lng, last.lat, lng, lat);
        densified.push({ lng, lat, ele, distMeters: cumDist });
      }
    }
    const last = densified[densified.length - 1]!;
    cumDist += haversineMeters(last.lng, last.lat, curr[0], curr[1]);
    densified.push({ lng: curr[0], lat: curr[1], ele: curr[2], distMeters: cumDist });
  }

  return densified;
}

function thinPointsToLimit(points: WorkingPoint[], limit: number): WorkingPoint[] {
  if (points.length <= limit) return points;

  // Pass 1: progressively merge ultra-close non-information points while preserving <= 95 m gap
  let current = points;
  for (const minStep of [8, 15, 25, 45, 70, 90]) {
    if (current.length <= limit) break;
    const next: WorkingPoint[] = [current[0]!];
    for (let i = 1; i < current.length - 1; i++) {
      const pt = current[i]!;
      const prevKept = next[next.length - 1]!;
      const nextPt = current[i + 1]!;
      const gapFromPrev = haversineMeters(prevKept.lng, prevKept.lat, pt.lng, pt.lat);
      const gapIfSkipped = haversineMeters(prevKept.lng, prevKept.lat, nextPt.lng, nextPt.lat);
      if (pt.information || gapFromPrev >= minStep || gapIfSkipped > MAX_GAP_METERS) {
        next.push(pt);
      }
    }
    next.push(current[current.length - 1]!);
    current = next;
  }

  if (current.length <= limit) return current;

  // Pass 2: hard stride cap for extreme ultra-distance routes (> ~900 km)
  const mustKeep = new Set<number>([0, current.length - 1]);
  for (let i = 1; i < current.length - 1; i++) {
    if (current[i]?.information) mustKeep.add(i);
  }
  const budget = Math.max(2, limit - mustKeep.size);
  const stride = (current.length - 1) / budget;
  const result: WorkingPoint[] = [];
  let nextSample = 0;
  for (let i = 0; i < current.length; i++) {
    const pt = current[i]!;
    if (mustKeep.has(i) || i >= nextSample) {
      result.push(pt);
      if (i >= nextSample) nextSample += stride;
    }
  }
  return result.slice(0, limit);
}

export function buildGarminCoursePayload(options: {
  meta: RouteMeta;
  segments: RouteSegment[];
  comments: MapComment[];
  includeCommentPins: boolean;
  activityType?: GarminActivityType;
  roomUrl?: string;
}): GarminCourseCreatePayload {
  const { meta, segments, comments, includeCommentPins, activityType, roomUrl } = options;

  const working = flattenAndDensify(segments);
  if (working.length < 2) {
    throw new Error('Route must have at least 2 points to send to Garmin.');
  }

  const hasElevationData = segments.some(
    (s) => !s.elevationPending && s.coords.some((c) => Number.isFinite(c[2]) && c[2] !== 0)
  );

  // Attach unresolved map comments as Garmin CoursePoint informational markers (max 40 chars)
  if (includeCommentPins) {
    const unresolved = comments.filter(
      (c) => !c.resolved && Boolean(c.messages[0]?.text?.trim())
    );
    for (const comment of unresolved) {
      const firstMsgText = comment.messages[0]?.text?.trim() ?? '';
      if (!firstMsgText) continue;
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < working.length; i++) {
        const pt = working[i]!;
        const d = haversineMeters(pt.lng, pt.lat, comment.lng, comment.lat);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      const target = working[bestIdx];
      if (!target) continue;
      const cleanName = firstMsgText.replace(/\s+/g, ' ').slice(0, 40);
      const info = {
        name: cleanName,
        coursePointType: inferGarminCoursePointType(cleanName),
      };
      if (!target.information) {
        target.information = info;
      } else {
        // Insert an adjacent point at the same location if a previous comment already claimed this vertex
        working.splice(bestIdx + 1, 0, {
          lng: target.lng,
          lat: target.lat,
          ele: target.ele,
          distMeters: target.distMeters,
          information: info,
        });
      }
    }
  }

  const capped = thinPointsToLimit(working, MAX_GEO_POINTS);

  const segmentDistance = segments.reduce((acc, s) => acc + s.distanceMeters, 0);
  const trackDistance = capped[capped.length - 1]?.distMeters ?? 0;
  const totalDistance = segmentDistance > 0 ? segmentDistance : trackDistance;

  const totalGain = hasElevationData
    ? segments.reduce((acc, s) => acc + (s.elevationPending ? 0 : Math.max(0, s.ascentMeters)), 0)
    : 0;
  const totalLoss = hasElevationData
    ? segments.reduce((acc, s) => acc + (s.elevationPending ? 0 : Math.max(0, s.descentMeters)), 0)
    : 0;

  const geoPoints: GarminGeoPoint[] = capped.map((pt) => {
    const gp: GarminGeoPoint = {
      latitude: roundCoord(pt.lat),
      longitude: roundCoord(pt.lng),
    };
    if (hasElevationData) {
      gp.elevation = round1(pt.ele);
    }
    if (pt.information) {
      gp.distance = round2(pt.distMeters);
      gp.information = pt.information;
    }
    return gp;
  });

  const courseName = (meta.title.trim() || 'Wayline Course').slice(0, 100);
  const description = roomUrl
    ? `Created with Wayline · ${roomUrl}`.slice(0, 250)
    : 'Created with Wayline (https://wayline.run)';

  return {
    courseName,
    description,
    distance: round2(Math.max(1, totalDistance)),
    elevationGain: round2(totalGain),
    elevationLoss: round2(totalLoss),
    geoPoints,
    activityType: activityType ?? defaultGarminActivityType(meta),
    coordinateSystem: 'WGS84',
  };
}

/**
 * `Authorization: Bearer <supabase jwt>` when signed in, so the server can use the connection
 * stored on the account (Pro). Signed out it is empty and Garmin works from the browser cookie.
 */
async function garminAuthHeaders(): Promise<Record<string, string>> {
  try {
    const token = await getAccessToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}

const NOT_CONFIGURED: GarminStatusResponse = {
  configured: false,
  connected: false,
  hasCourseImport: false,
  syncedToAccount: false,
};

export async function fetchGarminStatus(): Promise<GarminStatusResponse> {
  try {
    const res = await fetch('/api/garmin/status', {
      method: 'GET',
      credentials: 'same-origin',
      headers: await garminAuthHeaders(),
    });
    if (!res.ok) {
      return NOT_CONFIGURED;
    }
    const data = (await res.json()) as Partial<GarminStatusResponse>;
    return {
      configured: Boolean(data.configured),
      connected: Boolean(data.connected),
      hasCourseImport: Boolean(data.hasCourseImport),
      expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : undefined,
      syncedToAccount: Boolean(data.syncedToAccount),
    };
  } catch {
    return NOT_CONFIGURED;
  }
}

function garminReturnPath(returnTo?: string): string {
  return (
    returnTo ??
    (typeof window !== 'undefined'
      ? `${window.location.pathname}${window.location.search}`
      : '/')
  );
}

export function buildGarminConnectUrl(returnTo?: string): string {
  return `/api/garmin/auth?returnTo=${encodeURIComponent(garminReturnPath(returnTo))}`;
}

/**
 * Sends the browser to Garmin to connect. Signed in, it first asks the server (with the JWT) to
 * start the flow, which ties it to this Wayline account so a Pro connection is stored on the
 * account; the plain link cannot carry a header. Signed out, or if that call fails for any
 * reason, it falls back to the plain link and the free cookie session.
 */
export async function startGarminConnect(returnTo?: string): Promise<void> {
  const fallback = buildGarminConnectUrl(returnTo);
  const headers = await garminAuthHeaders();
  if (headers.Authorization) {
    try {
      const res = await fetch('/api/garmin/auth', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ returnTo: garminReturnPath(returnTo) }),
      });
      const data = res.ok ? ((await res.json()) as { url?: unknown }) : null;
      if (typeof data?.url === 'string' && data.url.startsWith('https://connect.garmin.com/')) {
        window.location.href = data.url;
        return;
      }
    } catch {
      // Fall through to the plain link
    }
  }
  window.location.href = fallback;
}

export async function sendCourseToGarmin(
  payload: GarminCourseCreatePayload
): Promise<GarminSendResponse | GarminSendError> {
  try {
    const res = await fetch('/api/garmin/send', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { ...(await garminAuthHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      courseId?: number | string | null;
      courseName?: string;
      garminUrl?: string;
      error?: string;
      code?: GarminSendError['code'];
    };

    if (!res.ok || !data.ok) {
      return {
        ok: false,
        error: data.error || 'Could not send course to Garmin Connect.',
        code: data.code,
      };
    }

    return {
      ok: true,
      courseId: data.courseId ?? null,
      courseName: data.courseName || payload.courseName,
      garminUrl: data.garminUrl || 'https://connect.garmin.com/modern/courses',
    };
  } catch {
    return {
      ok: false,
      error: 'Network error while contacting Garmin Connect.',
    };
  }
}

export async function disconnectGarminAccount(): Promise<boolean> {
  try {
    const res = await fetch('/api/garmin/disconnect', {
      method: 'POST',
      credentials: 'same-origin',
      headers: await garminAuthHeaders(),
    });
    return res.ok;
  } catch {
    return false;
  }
}
