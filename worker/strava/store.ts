import type { AdminRest } from '../lib/garminStore';

/**
 * `strava_connections` through service-role PostgREST. Every filter value is validated before it
 * goes into a URL: user ids must be UUIDs (they come from a verified JWT or our own sealed cookie)
 * and athlete ids positive integers.
 */

const TABLE = 'strava_connections';
const COLUMNS = 'user_id,strava_athlete_id,encrypted_tokens,token_version,scopes,data_changed_at';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface StravaRow {
  userId: string;
  athleteId: number;
  sealedTokens: string;
  tokenVersion: number;
  scopes: string;
  dataChangedAt: string;
}

export interface StravaStore {
  get(userId: string): Promise<StravaRow | null>;
  getByAthlete(athleteId: number): Promise<StravaRow | null>;
  /** Stores a fresh connection; any other Wayline account linked to the same athlete loses it. */
  put(userId: string, athleteId: number, sealedTokens: string, scopes: string): Promise<StravaRow>;
  /** Compare-and-swap on token_version; false when another refresh won. */
  swapTokens(userId: string, expectedVersion: number, sealedTokens: string): Promise<boolean>;
  remove(userId: string): Promise<void>;
  /** Number of connected accounts. */
  count(): Promise<number>;
  /** Marks the athlete's activities as changed (webhook). No-op for an unknown athlete. */
  touch(athleteId: number, at: Date): Promise<void>;
}

function userFilter(userId: string): string {
  if (!UUID_RE.test(userId)) throw new Error('Invalid user id');
  return `user_id=eq.${userId.toLowerCase()}`;
}

function athleteFilter(athleteId: number): string {
  if (!Number.isSafeInteger(athleteId) || athleteId <= 0) throw new Error('Invalid athlete id');
  return `strava_athlete_id=eq.${athleteId}`;
}

function toRow(raw: unknown): StravaRow | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const athleteId = typeof r.strava_athlete_id === 'number' ? r.strava_athlete_id : Number(r.strava_athlete_id);
  if (typeof r.user_id !== 'string' || typeof r.encrypted_tokens !== 'string' || !Number.isSafeInteger(athleteId)) {
    return null;
  }
  return {
    userId: r.user_id,
    athleteId,
    sealedTokens: r.encrypted_tokens,
    tokenVersion: typeof r.token_version === 'number' ? r.token_version : 0,
    scopes: typeof r.scopes === 'string' ? r.scopes : '',
    dataChangedAt: typeof r.data_changed_at === 'string' ? r.data_changed_at : new Date(0).toISOString(),
  };
}

export function createStravaStore(rest: AdminRest): StravaStore {
  const call = async (path: string, init?: RequestInit): Promise<Response> => {
    const res = await rest(path, init);
    if (!res) throw new Error('Supabase is not configured');
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`strava_connections answered ${res.status}`);
    }
    return res;
  };
  const rows = async (res: Response): Promise<StravaRow[]> => {
    const body = (await res.json().catch(() => [])) as unknown;
    return Array.isArray(body) ? body.map(toRow).filter((r): r is StravaRow => r !== null) : [];
  };

  return {
    async get(userId) {
      const res = await call(`${TABLE}?select=${COLUMNS}&${userFilter(userId)}&limit=1`);
      return (await rows(res))[0] ?? null;
    },

    async getByAthlete(athleteId) {
      const res = await call(`${TABLE}?select=${COLUMNS}&${athleteFilter(athleteId)}&limit=1`);
      return (await rows(res))[0] ?? null;
    },

    async put(userId, athleteId, sealedTokens, scopes) {
      // The athlete id is unique: unlink it from any other Wayline account first.
      const uid = userFilter(userId).replace('user_id=eq.', '');
      await call(`${TABLE}?${athleteFilter(athleteId)}&user_id=neq.${uid}`, { method: 'DELETE' });
      const now = new Date().toISOString();
      const res = await call(`${TABLE}?on_conflict=user_id&select=${COLUMNS}`, {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify({
          user_id: userId.toLowerCase(),
          strava_athlete_id: athleteId,
          encrypted_tokens: sealedTokens,
          token_version: 0,
          scopes: scopes.slice(0, 200),
          data_changed_at: now,
          updated_at: now,
        }),
      });
      const row = (await rows(res))[0];
      if (!row) throw new Error('strava_connections insert returned no row');
      return row;
    },

    async swapTokens(userId, expectedVersion, sealedTokens) {
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw new Error('Invalid version');
      const res = await call(`${TABLE}?${userFilter(userId)}&token_version=eq.${expectedVersion}&select=user_id`, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          encrypted_tokens: sealedTokens,
          token_version: expectedVersion + 1,
          updated_at: new Date().toISOString(),
        }),
      });
      const body = (await res.json().catch(() => [])) as unknown;
      return Array.isArray(body) && body.length === 1;
    },

    async count() {
      const res = await call(`${TABLE}?select=user_id&limit=1`, { headers: { Prefer: 'count=exact' } });
      await res.body?.cancel();
      // Content-Range: 0-0/7, or */0 when empty.
      const total = Number((res.headers.get('content-range') ?? '').split('/')[1]);
      if (!Number.isSafeInteger(total) || total < 0) throw new Error('strava_connections count unreadable');
      return total;
    },

    async remove(userId) {
      await call(`${TABLE}?${userFilter(userId)}`, { method: 'DELETE' });
    },

    async touch(athleteId, at) {
      await call(`${TABLE}?${athleteFilter(athleteId)}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ data_changed_at: at.toISOString() }),
      });
    },
  };
}
