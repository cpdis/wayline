import type { RoutePreviewRecord } from '../../api/_previewStore';

/**
 * Edge-cache key part for a rendered OG image: a digest of what the image shows, not the row's
 * `updated_at`. Every preview write bumps `updated_at`, so keying on it let anyone who can write a
 * preview force a fresh render (and a paid Mapbox call) on demand; an unchanged preview now keeps
 * its cached image.
 */
export async function ogContentKey(preview: RoutePreviewRecord): Promise<string> {
  const shown = [
    preview.title,
    preview.sport,
    Math.round(preview.distanceMeters),
    Math.round(preview.ascentMeters),
    preview.durationSeconds,
    preview.waypointCount,
    preview.variantCount,
    preview.color,
    preview.encodedPath,
    preview.altPaths.map((a) => `${a.color}:${a.encodedPath}`),
    preview.eleProfile,
  ];
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(shown)));
  return Array.from(new Uint8Array(digest).slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}
