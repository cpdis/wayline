import type { RouteSegment, Sport } from '../types/route';
import { encodePolyline6, estimateMovingTimeSeconds } from './geo';
import { getAccessToken } from './entitlements';
import { loadRoomAccess } from '../sync/cloudflare/roomAccess';

export interface RoutePreviewPayload {
  roomId: string;
  title: string;
  sport: Sport;
  distanceMeters: number;
  ascentMeters: number;
  durationSeconds: number;
  waypointCount: number;
  variantCount: number;
  color: string;
  encodedPath: string;
  altPaths: Array<{ color: string; encodedPath: string }>;
  eleProfile: number[];
}

function flattenAndDownsample2d(segments: RouteSegment[], maxPoints: number): [number, number][] {
  const raw: [number, number][] = [];
  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s];
    if (!seg) continue;
    for (let i = 0; i < seg.coords.length; i++) {
      if (s > 0 && i === 0) continue;
      const pt = seg.coords[i];
      if (pt) raw.push([pt[0], pt[1]]);
    }
  }
  if (raw.length <= maxPoints) return raw;
  const out: [number, number][] = [];
  const step = (raw.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) {
    const idx = i === maxPoints - 1 ? raw.length - 1 : Math.round(i * step);
    const pt = raw[idx];
    if (pt) out.push(pt);
  }
  return out;
}

function sampleElevationProfile(segments: RouteSegment[], maxSamples: number): number[] {
  const raw: number[] = [];
  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s];
    if (!seg || seg.elevationPending) continue;
    for (let i = 0; i < seg.coords.length; i++) {
      if (s > 0 && i === 0) continue;
      const pt = seg.coords[i];
      if (pt && Number.isFinite(pt[2])) {
        raw.push(Math.round(pt[2] * 10) / 10);
      }
    }
  }
  if (raw.length < 2) return [];
  if (raw.length <= maxSamples) return raw;
  const out: number[] = [];
  const step = (raw.length - 1) / (maxSamples - 1);
  for (let i = 0; i < maxSamples; i++) {
    const idx = i === maxSamples - 1 ? raw.length - 1 : Math.round(i * step);
    const val = raw[idx];
    if (val !== undefined) out.push(val);
  }
  return out;
}

export function buildRoutePreviewPayload(input: {
  roomId: string;
  title: string;
  sport: Sport;
  color: string;
  waypointCount: number;
  variantCount: number;
  activeSegments: RouteSegment[];
  inactiveVariants: Array<{ color: string; segments: RouteSegment[] }>;
}): RoutePreviewPayload | null {
  if (!input.roomId || input.waypointCount < 2 || input.activeSegments.length === 0) {
    return null;
  }

  const pts2d = flattenAndDownsample2d(input.activeSegments, 140);
  if (pts2d.length < 2) return null;

  const encodedPath = encodePolyline6(pts2d);
  if (!encodedPath || encodedPath.length > 8000) return null;

  const distanceMeters = input.activeSegments.reduce((acc, s) => acc + s.distanceMeters, 0);
  const ascentMeters = input.activeSegments.reduce(
    (acc, s) => acc + (s.elevationPending ? 0 : s.ascentMeters),
    0
  );
  const durationSeconds = Math.round(
    estimateMovingTimeSeconds(distanceMeters, ascentMeters, input.sport)
  );

  const altPaths: Array<{ color: string; encodedPath: string }> = [];
  for (const alt of input.inactiveVariants.slice(0, 3)) {
    const altPts = flattenAndDownsample2d(alt.segments, 80);
    if (altPts.length < 2) continue;
    const altEncoded = encodePolyline6(altPts);
    if (altEncoded && altEncoded.length <= 4000) {
      altPaths.push({ color: alt.color, encodedPath: altEncoded });
    }
  }

  const eleProfile = sampleElevationProfile(input.activeSegments, 52);

  return {
    roomId: input.roomId,
    title: input.title.trim() || 'Untitled Course',
    sport: input.sport,
    distanceMeters: Math.round(distanceMeters * 10) / 10,
    ascentMeters: Math.round(ascentMeters * 10) / 10,
    durationSeconds,
    waypointCount: input.waypointCount,
    variantCount: Math.max(1, input.variantCount),
    color: input.color,
    encodedPath,
    altPaths,
    eleProfile,
  };
}

export function fingerprintPreviewPayload(p: RoutePreviewPayload): string {
  return [
    p.roomId,
    p.title,
    p.sport,
    Math.round(p.distanceMeters),
    Math.round(p.ascentMeters),
    p.waypointCount,
    p.variantCount,
    p.color,
    p.encodedPath,
    p.altPaths.map((a) => `${a.color}:${a.encodedPath}`).join('|'),
    p.eleProfile.length,
    p.eleProfile[0] ?? '',
    p.eleProfile[p.eleProfile.length - 1] ?? '',
  ].join('::');
}

export async function publishRoutePreview(
  payload: RoutePreviewPayload,
  keepalive = false
): Promise<boolean> {
  try {
    // The server only accepts a preview from someone who can edit the room, identified the same
    // way as for a room ticket: the Supabase JWT, and this browser's edit-invite token if any.
    const token = await getAccessToken().catch(() => null);
    const { editToken } = loadRoomAccess(payload.roomId);
    const res = await fetch('/api/preview', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(editToken ? { ...payload, editToken } : payload),
      keepalive,
    });
    return res.ok;
  } catch {
    return false;
  }
}
