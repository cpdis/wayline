import type { Env } from '../env';

/**
 * Strava integration settings. The whole feature is off (every /api/strava/* path answers 404 and
 * the SPA shows nothing) unless STRAVA_ENABLED is "1" or "true" and the client id, client secret
 * and token secret are all set.
 *
 * STRAVA_ALLOWED_USER_IDS (comma-separated Wayline user ids) limits it to those accounts. That is
 * how it ships first: a new Strava app connects only its owner, then 10 athletes after a
 * self-service upgrade, and more only after Strava's review. Leave it empty to open the feature
 * to every signed-in account once Strava has approved the app.
 */
export interface StravaConfig {
  clientId: string;
  clientSecret: string;
  tokenSecret: string;
  redirectUri: string;
  /** Empty: webhook subscription validation is refused. */
  verifyToken: string;
  /** Null: everyone. */
  allowedUserIds: ReadonlySet<string> | null;
}

export const DEFAULT_REDIRECT_URI = 'https://wayline.run/api/strava/callback';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type StravaEnv = Pick<
  Env,
  | 'STRAVA_ENABLED'
  | 'STRAVA_CLIENT_ID'
  | 'STRAVA_CLIENT_SECRET'
  | 'STRAVA_TOKEN_SECRET'
  | 'STRAVA_REDIRECT_URI'
  | 'STRAVA_WEBHOOK_VERIFY_TOKEN'
  | 'STRAVA_ALLOWED_USER_IDS'
>;

export function stravaEnabled(env: Pick<Env, 'STRAVA_ENABLED'>): boolean {
  const flag = (env.STRAVA_ENABLED ?? '').trim().toLowerCase();
  return flag === '1' || flag === 'true';
}

export function getStravaConfig(env: StravaEnv): StravaConfig | null {
  if (!stravaEnabled(env)) return null;
  const clientId = (env.STRAVA_CLIENT_ID ?? '').trim();
  const clientSecret = (env.STRAVA_CLIENT_SECRET ?? '').trim();
  const tokenSecret = (env.STRAVA_TOKEN_SECRET ?? '').trim();
  if (!/^\d{1,20}$/.test(clientId) || !clientSecret || tokenSecret.length < 16) return null;

  const ids = (env.STRAVA_ALLOWED_USER_IDS ?? '')
    .split(',')
    .map((id) => id.trim().toLowerCase())
    .filter((id) => UUID_RE.test(id));
  // A list that was set but holds no valid id must not silently open the feature to everyone.
  const listSet = (env.STRAVA_ALLOWED_USER_IDS ?? '').trim() !== '';

  return {
    clientId,
    clientSecret,
    tokenSecret,
    redirectUri: (env.STRAVA_REDIRECT_URI ?? '').trim() || DEFAULT_REDIRECT_URI,
    verifyToken: (env.STRAVA_WEBHOOK_VERIFY_TOKEN ?? '').trim(),
    allowedUserIds: listSet ? new Set(ids) : null,
  };
}

export function userAllowed(config: StravaConfig, userId: string): boolean {
  return config.allowedUserIds === null || config.allowedUserIds.has(userId.toLowerCase());
}
