import { tokenStillWorks } from './api';
import type { StravaDeps } from './routes';
import { getAccessToken } from './tokens';

/**
 * Strava webhook events (one subscription per app, covering every connected athlete).
 *
 * Trust model. Strava does not sign events, and athlete ids are public, so a POST here proves
 * nothing about who sent it. The body is used only to pick an athlete:
 *   - activity create/update/delete: marks that athlete's data as changed. The browser then drops
 *     its cached copy and refetches. A forged event costs one refetch, nothing more.
 *   - deauthorization (`updates.authorized === "false"`): acted on only after Wayline confirms
 *     with Strava, using the athlete's own token, that the token really stopped working. A forged
 *     deauthorization therefore cannot disconnect anyone.
 *
 * Wayline stores no activity data on the server, so a deleted or now-private activity has nothing
 * to delete here; marking the change makes every browser drop it at its next load, well inside
 * the 48 hours Strava's API Policy (6.3) allows.
 */

export interface StravaWebhookEvent {
  objectType: 'activity' | 'athlete';
  aspectType: 'create' | 'update' | 'delete';
  ownerId: number;
  deauthorized: boolean;
  eventTime: number | null;
}

/** Never throws; null for anything that is not a well-formed Strava event. */
export function parseWebhookEvent(body: unknown): StravaWebhookEvent | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const objectType = b.object_type;
  const aspectType = b.aspect_type;
  const ownerId = typeof b.owner_id === 'number' ? b.owner_id : Number.NaN;
  if (objectType !== 'activity' && objectType !== 'athlete') return null;
  if (aspectType !== 'create' && aspectType !== 'update' && aspectType !== 'delete') return null;
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0) return null;
  const updates = typeof b.updates === 'object' && b.updates !== null ? (b.updates as Record<string, unknown>) : {};
  const authorized = updates.authorized;
  return {
    objectType,
    aspectType,
    ownerId,
    deauthorized: objectType === 'athlete' && (authorized === 'false' || authorized === false),
    eventTime: typeof b.event_time === 'number' && Number.isFinite(b.event_time) ? b.event_time : null,
  };
}

export async function handleWebhookEvent(event: StravaWebhookEvent, deps: StravaDeps): Promise<void> {
  if (event.deauthorized) {
    const row = await deps.store.getByAthlete(event.ownerId);
    if (!row) return;
    const access = await getAccessToken(deps.config, deps.store, row.userId, deps.fetch, deps.now);
    // 'none' means the refresh was refused and getAccessToken already removed the row.
    if (access.kind !== 'ok') return;
    if ((await tokenStillWorks(access.accessToken, deps.fetch)) === false) await deps.store.remove(row.userId);
    return;
  }
  if (event.objectType === 'activity') {
    await deps.store.touch(event.ownerId, new Date(deps.now()));
  }
}
