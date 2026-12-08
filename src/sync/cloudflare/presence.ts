import type { ActiveTool, UserPresence, UserProfile } from '../../types/route';
import { MAIN_VARIANT_ID, sanitizeHexColor } from '../RoomContext';

const ACTIVE_TOOLS: readonly ActiveTool[] = ['draw', 'select', 'comment'];

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function toCoord(value: unknown): { lng: number; lat: number } | null {
  if (typeof value !== 'object' || value === null) return null;
  const { lng, lat } = value as { lng?: unknown; lat?: unknown };
  return isFiniteNumber(lng) && isFiniteNumber(lat) ? { lng, lat } : null;
}

function toViewport(value: unknown): UserPresence['viewport'] {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (
    !isFiniteNumber(v.lng) ||
    !isFiniteNumber(v.lat) ||
    !isFiniteNumber(v.zoom) ||
    !isFiniteNumber(v.bearing) ||
    !isFiniteNumber(v.pitch)
  ) {
    return null;
  }
  return { lng: v.lng, lat: v.lat, zoom: v.zoom, bearing: v.bearing, pitch: v.pitch };
}

export function normalizePresence(p: UserPresence): UserPresence {
  return {
    ...p,
    color: sanitizeHexColor(p.color),
    activeVariantId: p.activeVariantId || MAIN_VARIANT_ID,
    draggingCoord: p.draggingCoord ?? null,
  };
}

export function buildInitialPresence(profile: UserProfile): UserPresence {
  return {
    userId: profile.userId,
    name: profile.name,
    color: sanitizeHexColor(profile.color),
    cursor: null,
    viewport: null,
    activeTool: 'draw',
    activeVariantId: MAIN_VARIANT_ID,
    draggingWaypointId: null,
    draggingCoord: null,
  };
}

/**
 * Parses a peer's presence. Peers are untrusted (the server relays their bytes untouched), so
 * every field is validated; returns null when the payload is unusable.
 */
export function parseRemotePresence(json: string): UserPresence | null {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  if (typeof p.userId !== 'string' || typeof p.name !== 'string') return null;
  return {
    userId: p.userId.slice(0, 64),
    name: p.name.trim().slice(0, 32) || 'Wayline Guest',
    color: sanitizeHexColor(p.color),
    cursor: toCoord(p.cursor),
    viewport: toViewport(p.viewport),
    activeTool: ACTIVE_TOOLS.includes(p.activeTool as ActiveTool) ? (p.activeTool as ActiveTool) : 'draw',
    activeVariantId:
      typeof p.activeVariantId === 'string' && p.activeVariantId
        ? p.activeVariantId.slice(0, 64)
        : MAIN_VARIANT_ID,
    draggingWaypointId:
      typeof p.draggingWaypointId === 'string' ? p.draggingWaypointId.slice(0, 64) : null,
    draggingCoord: toCoord(p.draggingCoord),
  };
}
