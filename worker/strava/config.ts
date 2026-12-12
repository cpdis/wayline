import type { Env } from '../env';

/**
 * Strava integration settings. The whole feature is off (every /api/strava/* path answers 404 and
 * the SPA shows nothing) unless STRAVA_ENABLED is "1" or "true" and the client id, client secret
 * and token secret are all set.
 *
 * Who may connect (a new Strava app connects only its owner, then 10 athletes after a
 * self-service upgrade, and more only after Strava's review):
 *   - STRAVA_ALLOWED_USER_IDS (comma-separated Wayline user ids): these accounts always may.
 *   - STRAVA_MAX_ATHLETES (a number): any other signed-in account may too, first come, while
 *     fewer than that many accounts are connected. Set it to the app's Strava capacity.
 *   - Only the list set: nobody else sees the feature. Neither set: everyone may connect.
 */
export interface StravaConfig {
  clientId: string;
  clientSecret: string;
  tokenSecret: string;
  redirectUri: string;
  /** Empty: webhook subscription validation is refused. */
  verifyToken: string;
  /** Null: no list (everyone, or first come when maxAthletes is set). */
  allowedUserIds: ReadonlySet<string> | null;
  /** Null: no cap. Otherwise accounts outside the list connect only while fewer are connected. */
  maxAthletes: number | null;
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
  | 'STRAVA_MAX_ATHLETES'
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
    maxAthletes: parseMax(env.STRAVA_MAX_ATHLETES),
  };
}

function parseMax(raw: string | undefined): number | null {
  const text = (raw ?? '').trim();
  if (!/^\d{1,6}$/.test(text)) return null;
  const n = Number(text);
  return n >= 1 ? n : null;
}

export function onAllowList(config: StravaConfig, userId: string): boolean {
  return config.allowedUserIds?.has(userId.toLowerCase()) ?? false;
}

/** Whether this account sees the feature at all (it may still be full: see capacityLeft). */
export function userAllowed(config: StravaConfig, userId: string): boolean {
  return config.allowedUserIds === null || config.maxAthletes !== null || onAllowList(config, userId);
}

/**
 * True when this account may start a new connection: it is on the list, there is no cap, or
 * fewer than the cap are connected. `connectedCount` is only called when the cap matters.
 */
export async function mayConnect(
  config: StravaConfig,
  userId: string,
  alreadyConnected: boolean,
  connectedCount: () => Promise<number>
): Promise<boolean> {
  if (alreadyConnected || onAllowList(config, userId)) return true;
  if (config.maxAthletes === null) return config.allowedUserIds === null;
  return (await connectedCount()) < config.maxAthletes;
}
