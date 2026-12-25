import { readTextCapped } from './_body.js';
import { guardApiRequest } from './_guard.js';
import {
  HEX_COLOR_RE,
  ROOM_ID_RE,
  upsertRoutePreview,
  type AltVariantPreview,
} from './_previewStore.js';

const MAX_BODY_BYTES = 24_000;

/**
 * Decides whether this caller may write the preview of `roomId`: null to allow, or the response
 * to return. The Worker passes one that checks the caller's edit role in the room
 * (worker/room/preview.ts); without one (the dormant Vercel copy) every caller is allowed.
 */
export type PreviewWriteAuthorizer = (
  roomId: string,
  body: Record<string, unknown>
) => Promise<Response | null>;

export function POST(request: Request): Promise<Response> {
  return handlePreviewPost(request);
}

export async function handlePreviewPost(
  request: Request,
  authorize?: PreviewWriteAuthorizer
): Promise<Response> {
  const blocked = await guardApiRequest(request, 'preview', 60);
  if (blocked) return blocked;

  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) {
    return Response.json({ error: 'Invalid or oversized preview payload' }, { status: 413 });
  }

  let rawBody: string | null;
  try {
    rawBody = await readTextCapped(request, MAX_BODY_BYTES);
    if (!rawBody || rawBody.length > MAX_BODY_BYTES) {
      return Response.json({ error: 'Invalid or oversized preview payload' }, { status: 400 });
    }
    const parsed = JSON.parse(rawBody) as {
      roomId?: unknown;
      title?: unknown;
      sport?: unknown;
      distanceMeters?: unknown;
      ascentMeters?: unknown;
      durationSeconds?: unknown;
      waypointCount?: unknown;
      variantCount?: unknown;
      color?: unknown;
      encodedPath?: unknown;
      altPaths?: unknown;
      eleProfile?: unknown;
    };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return Response.json({ error: 'Invalid JSON request body' }, { status: 400 });
    }

    if (typeof parsed.roomId !== 'string' || !ROOM_ID_RE.test(parsed.roomId)) {
      return Response.json({ error: 'Invalid roomId' }, { status: 400 });
    }
    if (typeof parsed.encodedPath !== 'string' || parsed.encodedPath.length > 8000) {
      return Response.json({ error: 'Invalid encodedPath' }, { status: 400 });
    }
    if (authorize) {
      const denied = await authorize(parsed.roomId, parsed as Record<string, unknown>);
      if (denied) return denied;
    }

    const title =
      typeof parsed.title === 'string' && parsed.title.trim()
        ? parsed.title.trim().slice(0, 120)
        : 'Untitled Course';
    const sport = parsed.sport === 'bike' ? 'bike' : 'run';
    const distanceMeters =
      typeof parsed.distanceMeters === 'number' && Number.isFinite(parsed.distanceMeters)
        ? Math.max(0, Math.min(2_000_000, parsed.distanceMeters))
        : 0;
    const ascentMeters =
      typeof parsed.ascentMeters === 'number' && Number.isFinite(parsed.ascentMeters)
        ? Math.max(0, Math.min(100_000, parsed.ascentMeters))
        : 0;
    const durationSeconds =
      typeof parsed.durationSeconds === 'number' && Number.isFinite(parsed.durationSeconds)
        ? Math.max(0, Math.min(864_000, Math.round(parsed.durationSeconds)))
        : 0;
    const waypointCount =
      typeof parsed.waypointCount === 'number' && Number.isFinite(parsed.waypointCount)
        ? Math.max(0, Math.min(500, Math.round(parsed.waypointCount)))
        : 0;
    const variantCount =
      typeof parsed.variantCount === 'number' && Number.isFinite(parsed.variantCount)
        ? Math.max(1, Math.min(20, Math.round(parsed.variantCount)))
        : 1;
    const color =
      typeof parsed.color === 'string' && HEX_COLOR_RE.test(parsed.color)
        ? parsed.color
        : '#F95516';

    const altPaths: AltVariantPreview[] = [];
    if (Array.isArray(parsed.altPaths)) {
      for (const item of parsed.altPaths.slice(0, 3)) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as { color?: unknown; encodedPath?: unknown };
        if (
          typeof obj.encodedPath === 'string' &&
          obj.encodedPath.length > 0 &&
          obj.encodedPath.length <= 4000
        ) {
          altPaths.push({
            color:
              typeof obj.color === 'string' && HEX_COLOR_RE.test(obj.color)
                ? obj.color
                : '#2563EB',
            encodedPath: obj.encodedPath,
          });
        }
      }
    }

    const eleProfile: number[] = [];
    if (Array.isArray(parsed.eleProfile)) {
      for (const val of parsed.eleProfile.slice(0, 64)) {
        if (typeof val === 'number' && Number.isFinite(val) && val >= -500 && val <= 9000) {
          eleProfile.push(Math.round(val * 10) / 10);
        }
      }
    }

    const saved = await upsertRoutePreview({
      roomId: parsed.roomId,
      title,
      sport,
      distanceMeters,
      ascentMeters,
      durationSeconds,
      waypointCount,
      variantCount,
      color,
      encodedPath: parsed.encodedPath,
      altPaths,
      eleProfile,
    });

    if (!saved) {
      return Response.json({ error: 'Preview store unavailable' }, { status: 503 });
    }

    return Response.json({ ok: true });
  } catch {
    return Response.json({ error: 'Invalid JSON request body' }, { status: 400 });
  }
}
