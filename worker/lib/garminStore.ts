import {
  configureGarminAccountPlatform,
  nextConnectionVersion,
  type GarminAccountPlan,
  type GarminAccountRow,
  type GarminAccountRowInput,
  type GarminAccountStore,
} from '../../api/_garminAccount';
import type { Env } from '../env';
import { getAuthedUser, getEntitlements, lookupSubscription } from './auth';
import { adminRest } from './supabaseAdmin';

/** Service-role PostgREST call; null when Supabase is not configured (adminRest's contract). */
export type AdminRest = (path: string, init?: RequestInit) => Promise<Response | null>;

const TABLE = 'garmin_connections';
const ROW_COLUMNS = 'garmin_user_id,encrypted_tokens,permissions,token_version';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Garmin user ids are opaque; anything outside this alphabet is stored as null, never in a filter. */
const GARMIN_USER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const PUT_ATTEMPTS = 3;

interface DbRow {
  garmin_user_id: string | null;
  encrypted_tokens: string;
  permissions: string[] | null;
  token_version: number;
}

function userFilter(userId: string): string {
  // Ids come from a verified JWT or our own sealed cookie; still never put a non-UUID in a filter
  if (!UUID_RE.test(userId)) throw new Error('Invalid user id');
  return `user_id=eq.${userId.toLowerCase()}`;
}

async function call(rest: AdminRest, path: string, init?: RequestInit): Promise<Response> {
  const res = await rest(path, init);
  if (!res) throw new Error('Supabase is not configured');
  return res;
}

async function expectOk(res: Response, what: string): Promise<Response> {
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`garmin_connections ${what} failed (HTTP ${res.status})`);
  }
  return res;
}

const RETURN_ROWS = { Prefer: 'return=representation' };

/**
 * `garmin_connections` over service-role PostgREST. RLS has no client policies on this table, so
 * the Worker is the only reader and writer. Callers must pass user ids they have verified.
 */
export function createGarminStore(rest: AdminRest): GarminAccountStore {
  const get = async (userId: string): Promise<GarminAccountRow | null> => {
    const res = await expectOk(
      await call(rest, `${TABLE}?${userFilter(userId)}&select=${ROW_COLUMNS}`),
      'read'
    );
    const row = ((await res.json()) as DbRow[])[0];
    if (!row) return null;
    return {
      garminUserId: row.garmin_user_id,
      encryptedTokens: row.encrypted_tokens,
      permissions: row.permissions ?? [],
      tokenVersion: row.token_version,
    };
  };

  /** Number of rows a filtered PATCH/DELETE touched (it returns them with `return=representation`). */
  const affected = async (res: Response, what: string): Promise<number> =>
    ((await (await expectOk(res, what)).json()) as unknown[]).length;

  return {
    get,

    async put(userId: string, row: GarminAccountRowInput): Promise<number> {
      const filter = userFilter(userId);
      const garminUserId =
        row.garminUserId && GARMIN_USER_ID_RE.test(row.garminUserId) ? row.garminUserId : null;
      const values = {
        garmin_user_id: garminUserId,
        encrypted_tokens: row.encryptedTokens,
        permissions: row.permissions,
        updated_at: new Date().toISOString(),
      };

      // PostgREST has no multi-statement transaction, so this is a short optimistic loop: every
      // step is conditional, and a lost race (unique violation, or a version that moved) retries.
      for (let attempt = 0; attempt < PUT_ATTEMPTS; attempt++) {
        if (garminUserId) {
          // The Garmin account moves: whichever Wayline account held it is disconnected
          await expectOk(
            await call(
              rest,
              `${TABLE}?garmin_user_id=eq.${garminUserId}&user_id=neq.${userId.toLowerCase()}`,
              { method: 'DELETE' }
            ),
            'takeover'
          );
        }

        const existing = await get(userId);
        const version = nextConnectionVersion(existing?.tokenVersion ?? null);
        if (existing) {
          const res = await call(rest, `${TABLE}?${filter}&token_version=eq.${existing.tokenVersion}`, {
            method: 'PATCH',
            headers: RETURN_ROWS,
            body: JSON.stringify({ ...values, token_version: version }),
          });
          if (res.status === 409) await res.body?.cancel();
          else if ((await affected(res, 'replace')) === 1) return version;
        } else {
          const res = await call(rest, TABLE, {
            method: 'POST',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({ user_id: userId.toLowerCase(), ...values, token_version: version }),
          });
          if (res.status !== 409) {
            await expectOk(res, 'insert');
            return version;
          }
          await res.body?.cancel();
        }
      }
      throw new Error('garmin_connections write kept conflicting');
    },

    async compareAndSwap(userId, expectedVersion, encryptedTokens): Promise<boolean> {
      const res = await call(rest, `${TABLE}?${userFilter(userId)}&token_version=eq.${expectedVersion}`, {
        method: 'PATCH',
        headers: RETURN_ROWS,
        body: JSON.stringify({
          encrypted_tokens: encryptedTokens,
          token_version: expectedVersion + 1,
          updated_at: new Date().toISOString(),
        }),
      });
      return (await affected(res, 'swap')) === 1;
    },

    async setPermissions(userId, permissions): Promise<void> {
      await expectOk(
        await call(rest, `${TABLE}?${userFilter(userId)}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ permissions }),
        }),
        'permissions update'
      );
    },

    async delete(userId, expectedVersion): Promise<boolean> {
      const versionFilter =
        expectedVersion === undefined ? '' : `&token_version=eq.${expectedVersion}`;
      const res = await call(rest, `${TABLE}?${userFilter(userId)}${versionFilter}`, {
        method: 'DELETE',
        headers: RETURN_ROWS,
      });
      return (await affected(res, 'delete')) > 0;
    },
  };
}

let configuredFor: Env | null = null;

/**
 * Turns on account-synced Garmin connections (Pro) for the shared api/garmin.ts. Without the
 * Supabase service-role key the platform stays unset and Garmin is cookie-only, as on Vercel.
 * Cheap and idempotent; call at the top of every fetch next to configureWorkerPlatform.
 */
export function configureGarminAccounts(env: Env): void {
  if (configuredFor === env) return;
  configuredFor = env;
  if (!env.SUPABASE_URL?.trim() || !env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
    configureGarminAccountPlatform(null);
    return;
  }
  configureGarminAccountPlatform({
    getUserId: async (request) => (await getAuthedUser(request, env))?.userId ?? null,
    // A lapse moves tokens out of the account and deletes the row, so only a definite answer may
    // count as `free`: a failed subscription lookup is `unknown` and changes nothing.
    plan: async (userId): Promise<GarminAccountPlan> => {
      try {
        const lookup = await lookupSubscription(userId, env);
        if (!lookup.ok) return 'unknown';
        return (await getEntitlements(userId, env)).isPro ? 'pro' : 'free';
      } catch {
        return 'unknown';
      }
    },
    store: createGarminStore((path, init) => adminRest(env, path, init)),
  });
}
