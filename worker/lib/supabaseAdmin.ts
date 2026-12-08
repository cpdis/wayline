import type { Env } from '../env';

/**
 * Service-role PostgREST call. Server-only: bypasses RLS, so never forward client-controlled
 * paths or filters without validation. Returns null when Supabase is not configured.
 */
export async function adminRest(
  env: Pick<Env, 'SUPABASE_URL' | 'SUPABASE_SERVICE_ROLE_KEY'>,
  path: string,
  init: RequestInit = {}
): Promise<Response | null> {
  const base = (env.SUPABASE_URL ?? '').trim().replace(/\/+$/, '');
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
