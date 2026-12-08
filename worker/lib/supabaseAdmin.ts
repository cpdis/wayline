import type { Env } from '../env';

type AdminEnv = Pick<Env, 'SUPABASE_URL' | 'SUPABASE_SERVICE_ROLE_KEY'>;

/** `SUPABASE_URL` without trailing slashes, or '' when unset. */
export function supabaseBaseUrl(env: Pick<Env, 'SUPABASE_URL'>): string {
  return (env.SUPABASE_URL ?? '').trim().replace(/\/+$/, '');
}

/**
 * Service-role PostgREST call. Server-only: bypasses RLS, so never forward client-controlled
 * paths or filters without validation. Returns null when Supabase is not configured.
 */
export async function adminRest(
  env: AdminEnv,
  path: string,
  init: RequestInit = {}
): Promise<Response | null> {
  const base = supabaseBaseUrl(env);
  const key = (env.SUPABASE_SERVICE_ROLE_KEY ?? '').trim();
  if (!base || !key) return null;
  const headers = new Headers(init.headers);
  headers.set('apikey', key);
  headers.set('Authorization', `Bearer ${key}`);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return fetch(`${base}/rest/v1/${path.replace(/^\/+/, '')}`, {
    ...init,
    headers,
    signal: init.signal ?? AbortSignal.timeout(8_000),
  });
}

/**
 * Service-role call of a Postgres function (`POST /rest/v1/rpc/<fn>`). `fn` must be a literal
 * function name, never client input. Returns null when Supabase is not configured.
 */
export function adminRpc(
  env: AdminEnv,
  fn: string,
  args: Record<string, unknown>
): Promise<Response | null> {
  return adminRest(env, `rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) });
}
