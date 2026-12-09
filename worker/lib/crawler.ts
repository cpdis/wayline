/**
 * Crawler detection reproducing the `/r/:roomId` and `/?room=` rewrites in vercel.json, so link
 * unfurlers get room-specific Open Graph HTML while browsers get the SPA.
 */

/** vercel.json `user-agent` rule: `(?i).*(bot|crawl|…|wget).*` */
export const BOT_USER_AGENT_RE =
  /(bot|crawl|spider|facebookexternalhit|facebot|twitterbot|slackbot|discordbot|whatsapp|telegrambot|linkedinbot|applebot|imessage|embedly|pinterest|redditbot|bluesky|mastodon|opengraph|metatags|unfurl|preview|curl|wget)/i;

/** vercel.json `/?room=` query rule (Vercel matches has/missing values against the whole value). */
export const ROOM_QUERY_RE = /^[a-zA-Z0-9_-]{6,40}$/;

/** `/r/:roomId` — one path segment, optional trailing slash. */
const ROOM_PATH_RE = /^\/r\/([^/]+)\/?$/;

function isDocumentNavigation(headers: Headers): boolean {
  return headers.get('sec-fetch-dest')?.trim().toLowerCase() === 'document';
}

/** `/r/:roomId` → crawler when `sec-fetch-dest: document` is missing, or the UA looks like a bot. */
export function isRoomPathCrawler(headers: Headers): boolean {
  return !isDocumentNavigation(headers) || BOT_USER_AGENT_RE.test(headers.get('user-agent') ?? '');
}

/** `/?room=<id>` → crawler only when `sec-fetch-dest: document` is missing (no UA rule in vercel.json). */
export function isRootRoomQueryCrawler(headers: Headers): boolean {
  return !isDocumentNavigation(headers);
}

/**
 * Returns the room id when this request should receive room-meta HTML instead of the SPA,
 * or null to fall through to static assets.
 */
export function crawlerRoomId(url: URL, headers: Headers): string | null {
  const pathMatch = ROOM_PATH_RE.exec(url.pathname);
  if (pathMatch) {
    let roomId: string;
    try {
      roomId = decodeURIComponent(pathMatch[1]!);
    } catch {
      return null;
    }
    return isRoomPathCrawler(headers) ? roomId : null;
  }
  if (url.pathname === '/') {
    const room = url.searchParams.get('room');
    if (room !== null && ROOM_QUERY_RE.test(room) && isRootRoomQueryCrawler(headers)) return room;
  }
  return null;
}
