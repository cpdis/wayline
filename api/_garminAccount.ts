/**
 * Account-synced Garmin connections (Wayline Pro, plan A6.1): the storage seam, the sealed row
 * format and the refresh-with-rotation algorithm. Platform-neutral; api/garmin.ts wires it into
 * the HTTP handlers.
 *
 * Nothing here runs unless a platform is installed with configureGarminAccountPlatform. Only the
 * Cloudflare Worker does that (worker/lib/garminStore.ts); Vercel has no service-role key, never
 * calls it, and so keeps the cookie-only behaviour.
 */
import { openAccountTokens, sealAccountTokens } from './_garminCrypto.js';

export interface GarminTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  refreshExpiresAt: number;
}

/** One `public.garmin_connections` row, as the handlers need it. */
export interface GarminAccountRow {
  garminUserId: string | null;
  encryptedTokens: string;
  permissions: string[];
  tokenVersion: number;
}

export interface GarminAccountRowInput {
  garminUserId: string | null;
  encryptedTokens: string;
  permissions: string[];
}

/** Storage for `garmin_connections`. Every method rejects when the store cannot be reached. */
export interface GarminAccountStore {
  get(userId: string): Promise<GarminAccountRow | null>;
  /**
   * Creates or replaces the user's connection and returns its token version, which is always
   * greater than any version the user's row had before (see nextConnectionVersion). A Garmin
   * account belongs to one Wayline account: any other user's row for `garminUserId` is deleted.
   */
  put(userId: string, row: GarminAccountRowInput): Promise<number>;
  /**
   * `UPDATE … SET encrypted_tokens, token_version = expected + 1 WHERE user_id AND token_version =
   * expected`. False when no row matched (another writer won, or the row is gone).
   */
  compareAndSwap(userId: string, expectedVersion: number, encryptedTokens: string): Promise<boolean>;
  setPermissions(userId: string, permissions: string[]): Promise<void>;
  /** Deletes the row; with `expectedVersion`, only at that version. True when a row was deleted. */
  delete(userId: string, expectedVersion?: number): Promise<boolean>;
}

/**
 * `unknown` means the entitlement lookup failed. It must never be reported as `free`: free
 * triggers the lapse path, which deletes the row and disconnects the user's other devices.
 */
export type GarminAccountPlan = 'pro' | 'free' | 'unknown';

export interface GarminAccountPlatform {
  /** Wayline user id proven by `Authorization: Bearer <supabase jwt>`; null when absent or invalid. */
  getUserId(request: Request): Promise<string | null>;
  plan(userId: string): Promise<GarminAccountPlan>;
  store: GarminAccountStore;
  /** Waits between re-reads after Garmin rejects a refresh (tests shorten these). */
  refreshRereadDelaysMs?: number[];
}

let platform: GarminAccountPlatform | null = null;

/** Installs (or with null, removes) account storage for this isolate. Vercel never calls this. */
export function configureGarminAccountPlatform(next: GarminAccountPlatform | null): void {
  platform = next;
}

export function getGarminAccountPlatform(): GarminAccountPlatform | null {
  return platform;
}

/**
 * What the browser cookie holds for an account-synced connection: a pointer, not tokens. `c` is
 * the connection id sealed inside the row, so a pointer stops working when its connection is
 * disconnected or replaced, even if the user later connects again.
 */
export interface AccountPointer {
  v: 1;
  mode: 'account';
  userId: string;
  c: string;
}

export function isAccountPointer(value: unknown): value is AccountPointer {
  if (!value || typeof value !== 'object') return false;
  const p = value as Partial<AccountPointer>;
  return p.v === 1 && p.mode === 'account' && typeof p.userId === 'string' && typeof p.c === 'string';
}

/** Plaintext of `encrypted_tokens`. */
interface SealedConnection extends GarminTokens {
  connId: string;
}

/** A row opened for use. */
export interface AccountConnection {
  userId: string;
  version: number;
  connId: string;
  tokens: GarminTokens;
  garminUserId: string | null;
  hasCourseImport: boolean;
}

const COURSE_IMPORT = 'COURSE_IMPORT';
const VERSION_EPOCH_SEC = Date.UTC(2026, 0, 1) / 1000;
const DEFAULT_REREAD_DELAYS_MS = [0, 250, 750];

/**
 * Token version for a created or replaced connection. Compare-and-swap on a counter that restarts
 * at 0 has an ABA hole: a device that read the old row at version 0 could swap its stale tokens
 * into a row created after a disconnect. New connections therefore start at seconds since 2026,
 * which is above any version an earlier row for the user reached unless that row was rewritten
 * more than once a second over its whole life (versions grow by one per refresh, about once a
 * day). Fits a Postgres integer until 2094.
 */
export function nextConnectionVersion(existingVersion: number | null, now = Date.now()): number {
  const timeBased = Math.max(0, Math.floor(now / 1000) - VERSION_EPOCH_SEC);
  return Math.max(timeBased, (existingVersion ?? -1) + 1);
}

export function permissionsFor(hasCourseImport: boolean): string[] {
  return hasCourseImport ? [COURSE_IMPORT] : [];
}

function isTokens(value: Partial<GarminTokens>): value is GarminTokens {
  return (
    typeof value.accessToken === 'string' &&
    typeof value.refreshToken === 'string' &&
    typeof value.expiresAt === 'number' &&
    typeof value.refreshExpiresAt === 'number'
  );
}

function pickTokens(tokens: GarminTokens): GarminTokens {
  return {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: tokens.expiresAt,
    refreshExpiresAt: tokens.refreshExpiresAt,
  };
}

function sealConnection(
  tokens: GarminTokens,
  connId: string,
  secret: string,
  userId: string
): Promise<string> {
  const payload: SealedConnection = { ...pickTokens(tokens), connId };
  return sealAccountTokens(payload, secret, userId);
}

/** Null when the user has no row, or the row cannot be opened with this secret for this user. */
export async function loadConnection(
  store: GarminAccountStore,
  secret: string,
  userId: string
): Promise<AccountConnection | null> {
  const row = await store.get(userId);
  if (!row) return null;
  const sealed = await openAccountTokens<Partial<SealedConnection>>(row.encryptedTokens, secret, userId);
  const connId = sealed?.connId;
  if (!sealed || !isTokens(sealed) || typeof connId !== 'string') return null;
  return {
    userId,
    version: row.tokenVersion,
    connId,
    tokens: pickTokens(sealed),
    garminUserId: row.garminUserId,
    hasCourseImport: row.permissions.includes(COURSE_IMPORT),
  };
}

/** Stores a new connection (fresh OAuth grant, or a cookie session moving into the account). */
export async function createConnection(
  store: GarminAccountStore,
  secret: string,
  userId: string,
  input: { tokens: GarminTokens; garminUserId: string | null; hasCourseImport: boolean }
): Promise<AccountConnection> {
  const connId = crypto.randomUUID();
  const tokens = pickTokens(input.tokens);
  const version = await store.put(userId, {
    garminUserId: input.garminUserId,
    encryptedTokens: await sealConnection(tokens, connId, secret, userId),
    permissions: permissionsFor(input.hasCourseImport),
  });
  return {
    userId,
    version,
    connId,
    tokens,
    garminUserId: input.garminUserId,
    hasCourseImport: input.hasCourseImport,
  };
}

/** Writes `tokens` over the connection only if the row is still at `conn.version`. */
export async function swapTokens(
  store: GarminAccountStore,
  secret: string,
  conn: AccountConnection,
  tokens: GarminTokens
): Promise<AccountConnection | null> {
  const sealed = await sealConnection(tokens, conn.connId, secret, conn.userId);
  if (!(await store.compareAndSwap(conn.userId, conn.version, sealed))) return null;
  return { ...conn, tokens: pickTokens(tokens), version: conn.version + 1 };
}

export type GarminRefreshResult =
  | ({ ok: true } & GarminTokens)
  | { ok: false; status: number };

export type RefreshOutcome =
  /**
   * `conn` is what the row holds now. `spare` is set only when our own refresh succeeded at Garmin
   * but another writer got to the row first: tokens Garmin issued to us that are stored nowhere.
   */
  | { kind: 'ok'; conn: AccountConnection; spare?: GarminTokens }
  /** The row was deleted meanwhile (disconnect, lapse, or moved to another Wayline account). */
  | { kind: 'gone' }
  /** Garmin rejected the refresh token and nobody else rotated it: the user must reconnect. */
  | { kind: 'dead' }
  /** Garmin could not be reached or answered 5xx/429; nothing is known about the tokens. */
  | { kind: 'unavailable' };

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

/**
 * Refreshes an account connection whose refresh token Garmin rotates on every use.
 *
 * Every signed-in device shares one row, so two devices can decide to refresh at the same moment
 * holding the same refresh token R0. The row is the single source of truth and is only ever
 * advanced by compare-and-swap on `token_version`:
 *
 *   read (R0, v) → refresh at Garmin → UPDATE … WHERE token_version = v SET token_version = v + 1
 *
 * This function calls Garmin at most once and writes at most once. What happens next depends on
 * how Garmin treated the second use of R0, which we cannot know in advance, so each outcome has a
 * fixed rule:
 *
 * 1. Our refresh succeeded and our swap won. Normal case: use our tokens.
 *
 * 2. Garmin rejected our refresh (4xx). Either the tokens are dead, or the other device used R0
 *    first. Its write may still be in flight (it holds new tokens but has not swapped yet), so we
 *    re-read the row a bounded number of times with short waits. If the version moved, the other
 *    device won: use its tokens, write nothing, do not refresh again. If it never moves, the
 *    connection is `dead`. We do not delete on the first rejection: deleting while the winner's
 *    swap is in flight would make that swap fail and strand both devices.
 *
 * 3. Our refresh succeeded but our swap lost. Garmin accepted R0 twice (or the row was replaced
 *    by a new connection), so two token sets exist and Garmin may have invalidated either one:
 *    ours by theirs, or theirs by ours. We never overwrite a winner. We return the stored tokens
 *    as `conn` and ours as `spare`; the caller tries the stored access token first and falls back
 *    to the spare only if Garmin answers 401. If the spare is the one that works, the stored
 *    tokens are provably dead, and the caller repairs the row with one more compare-and-swap from
 *    the winner's version (see sendWithAccount in api/garmin.ts). If neither works, Garmin
 *    revoked the whole grant and the caller removes the row and asks the user to reconnect.
 *    Stored-first is deliberate: trying ours first could succeed while the row keeps tokens we
 *    never tested, leaving the next device to find out. The device on the other side of this
 *    race (its stored tokens were killed by our rotation) waits briefly for that repair before
 *    it concludes the connection is dead.
 *
 * 4. The row disappeared (`gone`): someone disconnected, the plan lapsed, or the Garmin account
 *    moved to another Wayline account. A refresh must not resurrect it.
 */
export async function refreshConnection(
  deps: {
    store: GarminAccountStore;
    secret: string;
    refreshAtGarmin: (refreshToken: string) => Promise<GarminRefreshResult>;
    rereadDelaysMs?: number[];
  },
  current: AccountConnection
): Promise<RefreshOutcome> {
  if (Date.now() >= current.tokens.refreshExpiresAt - 60_000) return { kind: 'dead' };

  let refreshed: GarminRefreshResult;
  try {
    refreshed = await deps.refreshAtGarmin(current.tokens.refreshToken);
  } catch {
    return { kind: 'unavailable' };
  }

  if (refreshed.ok) {
    const mine = pickTokens(refreshed);
    const swapped = await swapTokens(deps.store, deps.secret, current, mine);
    if (swapped) return { kind: 'ok', conn: swapped };
    const winner = await loadConnection(deps.store, deps.secret, current.userId);
    if (!winner) return { kind: 'gone' };
    return { kind: 'ok', conn: winner, spare: mine };
  }

  const rejected =
    refreshed.status >= 400 &&
    refreshed.status < 500 &&
    refreshed.status !== 408 &&
    refreshed.status !== 429;
  if (!rejected) return { kind: 'unavailable' };

  const newer = await waitForNewerConnection(deps, current);
  if (newer === 'gone') return { kind: 'gone' };
  return newer ? { kind: 'ok', conn: newer } : { kind: 'dead' };
}

/**
 * Re-reads the row a bounded number of times, with short waits, for another device's write to
 * land. Returns the newer connection, `gone` if the row was deleted, or null if it never changed.
 */
export async function waitForNewerConnection(
  deps: { store: GarminAccountStore; secret: string; rereadDelaysMs?: number[] },
  current: AccountConnection
): Promise<AccountConnection | 'gone' | null> {
  for (const delay of deps.rereadDelaysMs ?? DEFAULT_REREAD_DELAYS_MS) {
    await sleep(delay);
    const latest = await loadConnection(deps.store, deps.secret, current.userId);
    if (!latest) return 'gone';
    if (latest.version !== current.version) return latest;
  }
  return null;
}
