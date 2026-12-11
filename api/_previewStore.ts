export const ROOM_ID_RE = /^[a-zA-Z0-9_-]{6,40}$/;
export const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export interface AltVariantPreview {
  color: string;
  encodedPath: string;
}

export interface RoutePreviewRecord {
  roomId: string;
  title: string;
  sport: 'run' | 'bike';
  distanceMeters: number;
  ascentMeters: number;
  durationSeconds: number;
  waypointCount: number;
  variantCount: number;
  color: string;
  encodedPath: string;
  altPaths: AltVariantPreview[];
  eleProfile: number[];
  updatedAt?: string;
}

interface SupabasePreviewRow {
  room_id: string;
  title: string;
  sport: string;
  distance_m: number;
  ascent_m: number;
  duration_s: number;
  waypoint_count: number;
  variant_count: number;
  color: string;
  encoded_path: string;
  alt_paths: unknown;
  ele_profile: unknown;
  updated_at: string;
}

function getSupabaseConfig(): { url: string; key: string } | null {
  const url = (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const key = (
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    ''
  ).trim();
  if (!url || !key) return null;
  return { url, key };
}

function sanitizeAltPaths(raw: unknown): AltVariantPreview[] {
  if (!Array.isArray(raw)) return [];
  const out: AltVariantPreview[] = [];
  for (const item of raw.slice(0, 3)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as { color?: unknown; encodedPath?: unknown };
    if (typeof obj.encodedPath !== 'string' || !obj.encodedPath || obj.encodedPath.length > 4000) {
      continue;
    }
    const color =
      typeof obj.color === 'string' && HEX_COLOR_RE.test(obj.color) ? obj.color : '#2563EB';
    out.push({ color, encodedPath: obj.encodedPath });
  }
  return out;
}

function sanitizeEleProfile(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  for (const v of raw.slice(0, 64)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= -500 && v <= 9000) {
      out.push(Math.round(v * 10) / 10);
    }
  }
  return out;
}

export async function fetchRoutePreview(roomId: string): Promise<RoutePreviewRecord | null> {
  if (!ROOM_ID_RE.test(roomId)) return null;
  const cfg = getSupabaseConfig();
  if (!cfg) return null;

  try {
    const res = await fetch(
      `${cfg.url}/rest/v1/route_previews?room_id=eq.${encodeURIComponent(roomId)}&limit=1`,
      {
        method: 'GET',
        headers: {
          apikey: cfg.key,
          Authorization: `Bearer ${cfg.key}`,
          Accept: 'application/json',
          'x-wayline-room-id': roomId,
        },
        signal: AbortSignal.timeout(2_500),
      }
    );
    if (!res.ok) return null;
    const rows = (await res.json()) as SupabasePreviewRow[];
    const row = rows[0];
    if (!row || row.room_id !== roomId) return null;

    return {
      roomId: row.room_id,
      title: (row.title || 'Untitled Course').trim().slice(0, 120),
      sport: row.sport === 'bike' ? 'bike' : 'run',
      distanceMeters: Number.isFinite(row.distance_m) ? Math.max(0, row.distance_m) : 0,
      ascentMeters: Number.isFinite(row.ascent_m) ? Math.max(0, row.ascent_m) : 0,
      durationSeconds: Number.isFinite(row.duration_s) ? Math.max(0, Math.round(row.duration_s)) : 0,
      waypointCount: Number.isFinite(row.waypoint_count) ? Math.max(0, Math.round(row.waypoint_count)) : 0,
      variantCount: Number.isFinite(row.variant_count) ? Math.max(1, Math.round(row.variant_count)) : 1,
      color: HEX_COLOR_RE.test(row.color) ? row.color : '#F95516',
      encodedPath: typeof row.encoded_path === 'string' ? row.encoded_path.slice(0, 8000) : '',
      altPaths: sanitizeAltPaths(row.alt_paths),
      eleProfile: sanitizeEleProfile(row.ele_profile),
      updatedAt: row.updated_at,
    };
  } catch {
    return null;
  }
}

export async function upsertRoutePreview(record: RoutePreviewRecord): Promise<boolean> {
  if (!ROOM_ID_RE.test(record.roomId)) return false;
  const cfg = getSupabaseConfig();
  if (!cfg) return false;

  const payload = {
    room_id: record.roomId,
    title: (record.title || 'Untitled Course').trim().slice(0, 120) || 'Untitled Course',
    sport: record.sport === 'bike' ? 'bike' : 'run',
    distance_m: Math.max(0, Math.min(2_000_000, Math.round(record.distanceMeters * 10) / 10)),
    ascent_m: Math.max(0, Math.min(100_000, Math.round(record.ascentMeters * 10) / 10)),
    duration_s: Math.max(0, Math.min(864_000, Math.round(record.durationSeconds))),
    waypoint_count: Math.max(0, Math.min(500, Math.round(record.waypointCount))),
    variant_count: Math.max(1, Math.min(20, Math.round(record.variantCount))),
    color: HEX_COLOR_RE.test(record.color) ? record.color : '#F95516',
    encoded_path: record.encodedPath.slice(0, 8000),
    alt_paths: sanitizeAltPaths(record.altPaths),
    ele_profile: sanitizeEleProfile(record.eleProfile),
    updated_at: new Date().toISOString(),
  };

  // Writes go through the service role where it is configured (the Worker), so the table can
  // refuse anon writes: otherwise anyone could skip the Worker's edit check (worker/room/preview.ts)
  // by calling PostgREST with the publishable key. Migration 20261210120000 drops those policies.
  const writeKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim() || cfg.key;

  try {
    const res = await fetch(`${cfg.url}/rest/v1/route_previews?on_conflict=room_id`, {
      method: 'POST',
      headers: {
        apikey: writeKey,
        Authorization: `Bearer ${writeKey}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal',
        'x-wayline-room-id': record.roomId,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(3_500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Decodes Google/Valhalla polyline6 into `[lng, lat]` pairs.
 */
export function decodePolyline6(encoded: string): [number, number][] {
  const coords: [number, number][] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  const len = encoded.length;

  while (index < len) {
    let shift = 0;
    let result = 0;
    let byte = 0;
    do {
      if (index >= len) return coords;
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && shift < 35);
    const dlat = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
    lat += dlat;

    shift = 0;
    result = 0;
    do {
      if (index >= len) return coords;
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && shift < 35);
    const dlng = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
    lng += dlng;

    const lonDeg = lng / 1e6;
    const latDeg = lat / 1e6;
    if (
      Number.isFinite(lonDeg) &&
      Number.isFinite(latDeg) &&
      lonDeg >= -180 &&
      lonDeg <= 180 &&
      latDeg >= -85.05 &&
      latDeg <= 85.05
    ) {
      coords.push([lonDeg, latDeg]);
    }
  }

  return coords;
}

export function formatDistanceKm(meters: number): string {
  const km = Math.max(0, meters) / 1000;
  if (km < 10) return `${km.toFixed(1)} km`;
  return `${km.toFixed(1)} km`;
}

export function formatDurationCompact(seconds: number): string {
  if (seconds <= 0) return '0m';
  const totalMin = Math.max(1, Math.round(seconds / 60));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m}m`;
  return `${h}h ${m.toString().padStart(2, '0')}m`;
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
