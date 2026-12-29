import { OWNER_KEY_HEADER, OWNER_KEY_PATTERN, type VisitCounts } from '../../shared/visits';
import { getAccessToken } from './entitlements';

/** The key in an address such as `/<key>`, or null when the address cannot be the owner's page. */
export function ownerKeyFromUrl(): string | null {
  if (typeof window === 'undefined') return null;
  const key = window.location.pathname.replace(/^\//, '').replace(/\/$/, '');
  return OWNER_KEY_PATTERN.test(key) ? key : null;
}

export type VisitsAnswer =
  | VisitCounts
  /** Everyone but the owner. Without a session nothing is asked. */
  | 'missing'
  /** The server knows the owner but could not read the numbers. */
  | 'failed'
  /** No usable answer, so whether this is the owner is unknown. */
  | 'offline';

export async function loadVisits(key: string, days: number): Promise<VisitsAnswer> {
  try {
    const token = await getAccessToken();
    if (!token) return 'missing';
    const res = await fetch(`/api/visits?days=${days}`, {
      headers: { Authorization: `Bearer ${token}`, [OWNER_KEY_HEADER]: key },
      cache: 'no-store',
    });
    if (res.ok) return (await res.json()) as VisitCounts;
    return res.status === 404 ? 'missing' : res.status === 503 ? 'failed' : 'offline';
  } catch {
    return 'offline';
  }
}
