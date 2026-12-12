import { refreshTokens, StravaHttpError, type FetchLike, type StravaTokens } from './api';
import type { StravaConfig } from './config';
import { openStravaTokens, sealStravaTokens } from './crypto';
import type { StravaRow, StravaStore } from './store';

/** Refresh when less than this is left (Strava access tokens live 6 hours). */
const REFRESH_MARGIN_MS = 5 * 60_000;
const SWAP_ATTEMPTS = 3;

export type AccessResult =
  | { kind: 'ok'; accessToken: string; row: StravaRow }
  /** No connection, or Strava no longer accepts it (the row has been removed). */
  | { kind: 'none' }
  /** Strava or the database did not answer; try later. */
  | { kind: 'unavailable' };

/**
 * A usable access token for this user, refreshing it if it is close to expiry.
 *
 * Strava invalidates the previous refresh token as soon as it issues a new one, so two requests
 * refreshing at once would leave one of them holding a dead token. The write is a compare-and-swap
 * on token_version; the loser re-reads the row and uses the winner's tokens.
 */
export async function getAccessToken(
  config: StravaConfig,
  store: StravaStore,
  userId: string,
  fetchFn: FetchLike = fetch,
  now: () => number = Date.now
): Promise<AccessResult> {
  for (let attempt = 0; attempt < SWAP_ATTEMPTS; attempt++) {
    let row: StravaRow | null;
    try {
      row = await store.get(userId);
    } catch {
      return { kind: 'unavailable' };
    }
    if (!row) return { kind: 'none' };

    const tokens = await openStravaTokens<StravaTokens>(row.sealedTokens, config.tokenSecret, userId);
    if (!tokens || typeof tokens.refreshToken !== 'string') {
      // Sealed under another secret or for another user: unusable, so drop it.
      await store.remove(userId).catch(() => undefined);
      return { kind: 'none' };
    }
    if (tokens.expiresAt - now() > REFRESH_MARGIN_MS) return { kind: 'ok', accessToken: tokens.accessToken, row };

    let next: StravaTokens;
    try {
      const fresh = await refreshTokens(config, tokens.refreshToken, fetchFn);
      next = { accessToken: fresh.accessToken, refreshToken: fresh.refreshToken, expiresAt: fresh.expiresAt };
    } catch (err) {
      if (err instanceof StravaHttpError && (err.status === 400 || err.status === 401)) {
        // Revoked at Strava (or the refresh token was replaced by a racing request: re-read once).
        const again = await store.get(userId).catch(() => null);
        if (again && again.tokenVersion !== row.tokenVersion) continue;
        await store.remove(userId).catch(() => undefined);
        return { kind: 'none' };
      }
      return { kind: 'unavailable' };
    }

    try {
      const sealed = await sealStravaTokens(next, config.tokenSecret, userId);
      if (await store.swapTokens(userId, row.tokenVersion, sealed)) {
        return { kind: 'ok', accessToken: next.accessToken, row: { ...row, sealedTokens: sealed, tokenVersion: row.tokenVersion + 1 } };
      }
    } catch {
      // The new access token works even if it could not be saved; the next call refreshes again.
      return { kind: 'ok', accessToken: next.accessToken, row };
    }
    // Lost the race: loop and use the winner's tokens.
  }
  return { kind: 'unavailable' };
}
