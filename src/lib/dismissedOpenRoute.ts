/**
 * Removing the open route from My routes must stick: the auto-save would otherwise put it straight
 * back. The removal remembers what the route looked like; the auto-save skips it until the route
 * changes (an edit is new work worth saving). Per tab, so opening the link later lists it again.
 */
const STORAGE_KEY = 'wayline:dismissed_open_routes_v1';

export function routeFingerprint(parts: {
  title: string;
  sport: string;
  waypointCount: number;
  distanceMeters: number;
}): string {
  return [parts.title.trim(), parts.sport, parts.waypointCount, Math.round(parts.distanceMeters)].join('|');
}

function load(): Record<string, string> {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? '{}') as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function save(map: Record<string, string>): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* storage blocked: removal then lasts until the next save, as before */
  }
}

export function dismissOpenRoute(roomId: string, fingerprint: string): void {
  save({ ...load(), [roomId]: fingerprint });
}

/** True while the route is unchanged since it was removed; a change clears the dismissal. */
export function isDismissedOpenRoute(roomId: string, fingerprint: string): boolean {
  const map = load();
  const at = map[roomId];
  if (at === undefined) return false;
  if (at === fingerprint) return true;
  delete map[roomId];
  save(map);
  return false;
}
