import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  configureGarminAccountPlatform,
  type GarminAccountPlan,
} from './_garminAccount.js';
import { decryptCookiePayload, openAccountTokens } from './_garminCrypto.js';
import {
  Browser,
  FakeGarmin,
  MemoryGarminStore,
  TEST_GARMIN_ENV,
  deferred,
} from './_garminTestKit.js';
import * as endpoint from './garmin.js';

const SECRET = TEST_GARMIN_ENV.GARMIN_TOKEN_SECRET;
const SESSION = 'wayline_garmin_session';
const PKCE = 'wayline_garmin_pkce';
const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';

interface SessionCookie {
  accessToken?: string;
  refreshToken?: string;
  userId?: string;
  hasCourseImport?: boolean;
  mode?: string;
  c?: string;
  v?: number;
}

let garmin: FakeGarmin;
let store: MemoryGarminStore;
let plans: Map<string, GarminAccountPlan>;

function browser(signedInAs?: string): Browser {
  const b = new Browser(endpoint);
  if (signedInAs) b.bearer = `jwt:${signedInAs}`;
  return b;
}

const FAST = { interval: 1 };

/** Installs the account seam the way the Worker does, with test identity and plans. */
function enableAccounts(refreshRereadDelaysMs = [0, 15, 15]): void {
  configureGarminAccountPlatform({
    getUserId: async (request) => {
      const match = /^Bearer jwt:(.+)$/.exec(request.headers.get('authorization') ?? '');
      return match?.[1] ?? null;
    },
    plan: async (userId) => plans.get(userId) ?? 'free',
    store,
    refreshRereadDelaysMs,
  });
}

async function sessionCookie(b: Browser): Promise<SessionCookie | null> {
  const raw = b.jar.get(SESSION);
  return raw ? decryptCookiePayload<SessionCookie>(raw, SECRET) : null;
}

async function rowTokens(userId: string): Promise<{ accessToken: string; refreshToken: string } | null> {
  const row = store.rows.get(userId);
  return row ? openAccountTokens(row.encryptedTokens, SECRET, userId) : null;
}

beforeEach(() => {
  for (const [key, value] of Object.entries(TEST_GARMIN_ENV)) vi.stubEnv(key, value);
  garmin = new FakeGarmin();
  store = new MemoryGarminStore();
  plans = new Map();
  vi.stubGlobal('fetch', garmin.fetch);
  configureGarminAccountPlatform(null);
});

afterEach(() => {
  configureGarminAccountPlatform(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('cookie-only Garmin (no account seam: Vercel, and the Worker without a service key)', () => {
  it('answers status, connect, send and disconnect exactly as before', async () => {
    const b = browser();
    const disconnectedBody = '{"configured":true,"connected":false,"hasCourseImport":false}';
    expect(await (await b.request('GET', 'status')).text()).toBe(disconnectedBody);

    const auth = await b.request('GET', 'auth?returnTo=%2Fr%2Ftest-room');
    expect(auth.status).toBe(302);
    const authorizeUrl = new URL(auth.headers.get('location') ?? '');
    expect(`${authorizeUrl.origin}${authorizeUrl.pathname}`).toBe(
      'https://connect.garmin.com/oauth2Confirm'
    );
    expect([...authorizeUrl.searchParams.keys()]).toEqual([
      'response_type',
      'client_id',
      'code_challenge',
      'code_challenge_method',
      'redirect_uri',
      'state',
    ]);
    expect(auth.headers.getSetCookie()).toHaveLength(1);
    expect(auth.headers.getSetCookie()[0]).toMatch(
      /^wayline_garmin_pkce=[A-Za-z0-9_-]+; Path=\/api\/garmin; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/
    );
    const pkce = await decryptCookiePayload<Record<string, unknown>>(b.jar.get(PKCE) ?? '', SECRET);
    expect(Object.keys(pkce ?? {})).toEqual(['state', 'verifier', 'returnTo', 'createdAt']);

    const code = garmin.authorize('garmin-1', authorizeUrl.searchParams.get('code_challenge') ?? '');
    const callback = await b.request(
      'GET',
      `callback?code=${code}&state=${authorizeUrl.searchParams.get('state')}`
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe('/r/test-room?garmin=connected');
    const setCookies = callback.headers.getSetCookie();
    expect(setCookies).toHaveLength(2);
    expect(setCookies[0]).toBe(
      'wayline_garmin_pkce=; Path=/api/garmin; Max-Age=0; HttpOnly; Secure; SameSite=Lax'
    );
    expect(setCookies[1]).toMatch(
      /^wayline_garmin_session=[A-Za-z0-9_-]+; Path=\/api\/garmin; Max-Age=77759\d\d; HttpOnly; Secure; SameSite=Lax$/
    );
    const session = await sessionCookie(b);
    expect(Object.keys(session ?? {})).toEqual([
      'accessToken',
      'refreshToken',
      'expiresAt',
      'refreshExpiresAt',
      'userId',
      'hasCourseImport',
    ]);
    expect(session).toMatchObject({ accessToken: 'at_1', refreshToken: 'rt_1', userId: 'garmin-1' });

    const status = await b.request('GET', 'status');
    const statusBody = (await status.json()) as Record<string, unknown>;
    expect(Object.keys(statusBody)).toEqual(['configured', 'connected', 'hasCourseImport', 'expiresAt']);
    expect(statusBody).toMatchObject({ configured: true, connected: true, hasCourseImport: true });
    expect(status.headers.getSetCookie()).toEqual([]);

    const sent = await b.send('Kings Park');
    expect(sent.status).toBe(200);
    expect(await sent.text()).toBe(
      '{"ok":true,"courseId":1,"courseName":"Kings Park","garminUrl":"https://connect.garmin.com/modern/course/1"}'
    );
    expect(sent.headers.getSetCookie()).toEqual([]);

    const disconnected = await b.request('POST', 'disconnect');
    expect(await disconnected.text()).toBe('{"ok":true,"disconnected":true}');
    expect(disconnected.headers.getSetCookie()).toEqual([
      'wayline_garmin_session=; Path=/api/garmin; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
    ]);
    expect(garmin.calls.deregister).toBe(1);
    expect(await (await b.request('GET', 'status')).text()).toBe(disconnectedBody);
  });

  it('refreshes in the cookie, and clears the cookie when Garmin rejects the refresh', async () => {
    const b = browser();
    garmin.expiresIn = 60; // inside the 600 s refresh lead, so the next send refreshes first
    await b.connect(garmin, 'garmin-1');
    garmin.expiresIn = 86_400;

    const sent = await b.send();
    expect(sent.status).toBe(200);
    expect(sent.headers.getSetCookie()).toHaveLength(1);
    expect(await sessionCookie(b)).toMatchObject({ accessToken: 'at_2', refreshToken: 'rt_2' });

    garmin.revokeUser('garmin-1');
    const rejected = await b.send();
    expect(rejected.status).toBe(401);
    expect(await rejected.text()).toBe(
      '{"error":"Your Garmin session expired — please reconnect Garmin.","code":"REAUTH_REQUIRED"}'
    );
    expect(b.jar.has(SESSION)).toBe(false);
  });

  it('ignores a JWT, has no POST auth, and treats a pointer cookie as not connected', async () => {
    plans.set(ALICE, 'pro');
    const signedIn = browser(ALICE);
    expect((await signedIn.request('POST', 'auth', { returnTo: '/' })).status).toBe(404);
    await signedIn.connect(garmin, 'garmin-1');
    expect(await sessionCookie(signedIn)).toMatchObject({ accessToken: 'at_1' });
    expect(await signedIn.status()).toEqual({
      configured: true,
      connected: true,
      hasCourseImport: true,
      expiresAt: expect.any(Number),
    });
    expect(store.rows.size).toBe(0);
    expect(store.reads).toBe(0);

    // A pointer issued by the Worker, replayed where the seam is absent
    enableAccounts();
    const pro = browser(ALICE);
    await pro.connect(garmin, 'garmin-2');
    expect(await sessionCookie(pro)).toMatchObject({ mode: 'account' });
    configureGarminAccountPlatform(null);
    expect(await pro.status()).toEqual({ configured: true, connected: false, hasCourseImport: false });
    expect((await pro.send()).status).toBe(401);
  });
});

describe('account-synced Garmin (Pro)', () => {
  beforeEach(() => {
    enableAccounts();
    plans.set(ALICE, 'pro');
  });

  it('leaves signed-out and free users on the cookie session', async () => {
    const anonymous = browser();
    await anonymous.connect(garmin, 'garmin-1');
    expect(await sessionCookie(anonymous)).toMatchObject({ accessToken: 'at_1' });
    expect(await anonymous.status()).toMatchObject({ connected: true, syncedToAccount: false });
    expect((await anonymous.send()).status).toBe(200);

    const free = browser(BOB);
    expect(await free.connect(garmin, 'garmin-2')).toBe('/r/test-room?garmin=connected');
    expect(await sessionCookie(free)).toMatchObject({ accessToken: 'at_2' });
    expect(await free.status()).toMatchObject({ connected: true, syncedToAccount: false });
    expect((await free.send()).status).toBe(200);
    expect(store.rows.size).toBe(0);
  });

  it('stores a Pro connection in the account and leaves only a pointer in the cookie', async () => {
    const desktop = browser(ALICE);
    expect(await desktop.connect(garmin, 'garmin-1')).toBe('/r/test-room?garmin=connected');

    const row = store.rows.get(ALICE);
    expect(row).toMatchObject({ garminUserId: 'garmin-1', permissions: ['COURSE_IMPORT'] });
    expect(row?.encryptedTokens).toMatch(/^v1\./);
    expect(row?.encryptedTokens).not.toContain('at_1');
    expect(await rowTokens(ALICE)).toMatchObject({ accessToken: 'at_1', refreshToken: 'rt_1' });

    const cookie = await sessionCookie(desktop);
    expect(cookie).toEqual({ v: 1, mode: 'account', userId: ALICE, c: expect.any(String) });
    expect(desktop.jar.has(PKCE)).toBe(false);

    expect(await desktop.status()).toEqual({
      configured: true,
      connected: true,
      hasCourseImport: true,
      expiresAt: expect.any(Number),
      syncedToAccount: true,
    });
    expect((await desktop.send()).status).toBe(200);
    expect(garmin.courses).toHaveLength(1);
  });

  it('connects a second signed-in device with no cookie and no OAuth round trip', async () => {
    await browser(ALICE).connect(garmin, 'garmin-1');

    const phone = browser(ALICE);
    expect(phone.jar.size).toBe(0);
    expect(await phone.status()).toMatchObject({ connected: true, syncedToAccount: true });
    expect(await sessionCookie(phone)).toMatchObject({ mode: 'account', userId: ALICE });

    const sent = await browser(ALICE).send('From a third device');
    expect(sent.status).toBe(200);
    expect(garmin.courses.at(-1)).toMatchObject({ user: 'garmin-1', courseName: 'From a third device' });

    // Not for another user, and not without a JWT or pointer
    expect(await browser(BOB).status()).toMatchObject({ connected: false, syncedToAccount: false });
    expect(await browser().status()).toMatchObject({ connected: false, syncedToAccount: false });
  });

  it('moves an existing cookie session into the account when a Pro user arrives with it', async () => {
    const b = browser();
    await b.connect(garmin, 'garmin-1');
    expect(await sessionCookie(b)).toMatchObject({ accessToken: 'at_1' });

    b.bearer = `jwt:${ALICE}`;
    expect(await b.status()).toMatchObject({ connected: true, syncedToAccount: true });
    expect(await sessionCookie(b)).toEqual({ v: 1, mode: 'account', userId: ALICE, c: expect.any(String) });
    expect(await rowTokens(ALICE)).toMatchObject({ accessToken: 'at_1', refreshToken: 'rt_1' });
    expect(await browser(ALICE).status()).toMatchObject({ connected: true, syncedToAccount: true });
  });

  it('keeps the most recently issued tokens when a cookie session meets an existing row', async () => {
    const old = browser();
    await old.connect(garmin, 'garmin-1'); // at_1, issued first
    await new Promise((resolve) => setTimeout(resolve, 5));
    await browser(ALICE).connect(garmin, 'garmin-1'); // at_2 in the row, issued later

    old.bearer = `jwt:${ALICE}`;
    expect(await old.status()).toMatchObject({ connected: true, syncedToAccount: true });
    expect(await sessionCookie(old)).toMatchObject({ mode: 'account' });
    expect(await rowTokens(ALICE)).toMatchObject({ accessToken: 'at_2' });
  });

  describe('refresh with rotation', () => {
    async function twoDevicesNeedingRefresh(): Promise<[Browser, Browser]> {
      garmin.expiresIn = 60; // both devices will want to refresh before sending
      const a = browser(ALICE);
      await a.connect(garmin, 'garmin-1');
      garmin.expiresIn = 86_400;
      const b = browser(ALICE);
      await b.status();
      return [a, b];
    }

    it('refreshes once and writes the new tokens with a version bump', async () => {
      const [a] = await twoDevicesNeedingRefresh();
      const before = store.rows.get(ALICE)?.tokenVersion ?? 0;
      expect((await a.send()).status).toBe(200);
      expect(store.rows.get(ALICE)?.tokenVersion).toBe(before + 1);
      expect(await rowTokens(ALICE)).toMatchObject({ accessToken: 'at_2', refreshToken: 'rt_2' });
      expect((await a.send()).status).toBe(200);
      expect(garmin.calls.refreshOk).toBe(1);
    });

    it('two devices refreshing at once both send, with exactly one winning write', async () => {
      const [a, b] = await twoDevicesNeedingRefresh();
      const [first, second] = garmin.holdRefreshes(2);

      // Both read the row (same refresh token, same version) and reach Garmin before either returns
      const sendA = a.send('from A');
      await vi.waitFor(() => expect(garmin.heldRefreshes).toBe(1), FAST);
      const sendB = b.send('from B');
      await vi.waitFor(() => expect(garmin.heldRefreshes).toBe(2), FAST);

      first!.release();
      await vi.waitFor(() => expect(store.swaps).toBe(1), FAST);
      second!.release(); // Garmin rejects: the refresh token was already rotated by A

      const [resA, resB] = await Promise.all([sendA, sendB]);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      expect(store.swaps).toBe(1);
      expect(store.lostSwaps).toBe(0);
      expect(garmin.calls.refreshOk).toBe(1);
      expect(garmin.courses.map((course) => course.courseName).sort()).toEqual(['from A', 'from B']);
      // B used the winner's tokens rather than refreshing again
      expect(garmin.courses.every((course) => course.accessToken === 'at_2')).toBe(true);
      expect(await rowTokens(ALICE)).toMatchObject({ accessToken: 'at_2', refreshToken: 'rt_2' });
      expect(await b.status()).toMatchObject({ connected: true, syncedToAccount: true });
    });

    it('waits for the winner when Garmin rejects before the winning write has landed', async () => {
      enableAccounts([0, 300, 300]);
      const [a, b] = await twoDevicesNeedingRefresh();
      const [first, second] = garmin.holdRefreshes(2);
      const sendA = a.send('from A');
      await vi.waitFor(() => expect(garmin.heldRefreshes).toBe(1), FAST);
      const sendB = b.send('from B');
      await vi.waitFor(() => expect(garmin.heldRefreshes).toBe(2), FAST);

      // A has new tokens from Garmin but its write is still in flight
      store.swapGate = deferred();
      first!.release();
      await vi.waitFor(() => expect(garmin.calls.refreshOk).toBe(1), FAST);
      const readsBefore = store.reads;
      second!.release();
      // B is rejected, re-reads, and sees the old version: it must not give up or delete the row
      await vi.waitFor(() => expect(store.reads).toBeGreaterThan(readsBefore), FAST);
      expect(garmin.calls.refreshRejected).toBeGreaterThan(0);
      expect(store.rows.has(ALICE)).toBe(true);
      store.swapGate.release();
      store.swapGate = null;

      const [resA, resB] = await Promise.all([sendA, sendB]);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      expect(store.swaps).toBe(1);
      expect(garmin.calls.refreshOk).toBe(1);
      expect(await b.status()).toMatchObject({ connected: true });
    });

    /** A's refresh wins the row; B's refresh also succeeds at Garmin, then loses the swap. */
    async function loseSwapAfterSuccessfulRefresh(): Promise<{
      a: Browser;
      b: Browser;
      resA: Response;
      sendB: Promise<Response>;
      releaseB: () => void;
    }> {
      const [a, b] = await twoDevicesNeedingRefresh();
      const [first, second] = garmin.holdRefreshes(2);
      const sendA = a.send('from A');
      await vi.waitFor(() => expect(garmin.heldRefreshes).toBe(1), FAST);
      const sendB = b.send('from B');
      await vi.waitFor(() => expect(garmin.heldRefreshes).toBe(2), FAST);
      first!.release();
      const resA = await sendA; // A: at_2 / rt_2 stored
      return { a, b, resA, sendB, releaseB: second!.release };
    }

    it('lost swap, both token sets valid: uses the stored tokens and writes nothing', async () => {
      garmin.reuse = 'both-valid';
      const { a, resA, sendB, releaseB } = await loseSwapAfterSuccessfulRefresh();
      releaseB();
      const resB = await sendB;

      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      expect(garmin.calls.refreshOk).toBe(2);
      expect(store.swaps).toBe(1);
      expect(store.lostSwaps).toBe(1);
      expect(garmin.courses.at(-1)).toMatchObject({ courseName: 'from B', accessToken: 'at_2' });
      expect(await rowTokens(ALICE)).toMatchObject({ accessToken: 'at_2', refreshToken: 'rt_2' });
      expect((await a.send()).status).toBe(200);
    });

    it('lost swap, our rotation killed the stored tokens: falls back to ours and repairs the row', async () => {
      garmin.reuse = 'last-wins';
      const { a, b, resA, sendB, releaseB } = await loseSwapAfterSuccessfulRefresh();
      const versionAfterA = store.rows.get(ALICE)!.tokenVersion;
      releaseB(); // Garmin issues at_3 / rt_3 to B and revokes at_2 / rt_2
      const resB = await sendB;

      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      expect(garmin.isAccessAlive('at_2')).toBe(false);
      expect(garmin.calls.courseUnauthorized).toBe(1); // the stored token, tried first
      expect(garmin.courses.at(-1)).toMatchObject({ courseName: 'from B', accessToken: 'at_3' });
      expect(garmin.courses.filter((course) => course.courseName === 'from B')).toHaveLength(1);
      // Repaired by one more compare-and-swap from the winner's version
      expect(store.swaps).toBe(2);
      expect(store.rows.get(ALICE)?.tokenVersion).toBe(versionAfterA + 1);
      expect(await rowTokens(ALICE)).toMatchObject({ accessToken: 'at_3', refreshToken: 'rt_3' });

      // Both devices keep working with no further refresh
      expect((await a.send()).status).toBe(200);
      expect((await b.send()).status).toBe(200);
      expect(garmin.calls.refreshOk).toBe(2);
      expect(garmin.calls.courseUnauthorized).toBe(1);
    });

    it('lost swap, Garmin revoked everything: removes the row and asks for a reconnect', async () => {
      // Reuse detection: the second refresh is answered, then the whole grant is revoked
      garmin.reuse = 'revokes-grant';
      const { a, b, sendB, releaseB } = await loseSwapAfterSuccessfulRefresh();
      releaseB();
      const resB = await sendB;

      expect(resB.status).toBe(401);
      expect(await resB.json()).toEqual({
        error: 'Your Garmin connection expired — please reconnect Garmin.',
        code: 'REAUTH_REQUIRED',
      });
      expect(garmin.calls.courseUnauthorized).toBe(2); // stored tokens, then ours: bounded
      expect(garmin.calls.refreshOk).toBe(2); // and no further refresh
      expect(store.swaps).toBe(1);
      expect(store.rows.has(ALICE)).toBe(false);
      expect(b.jar.has(SESSION)).toBe(false);
      expect(await a.status()).toMatchObject({ connected: false, syncedToAccount: false });
      expect(a.jar.has(SESSION)).toBe(false);
    });

    it('the device whose fresh tokens were killed waits for the repair instead of disconnecting', async () => {
      enableAccounts([0, 300, 300]);
      garmin.reuse = 'last-wins';
      const [a, b] = await twoDevicesNeedingRefresh();
      const [first, second] = garmin.holdRefreshes(2);
      const sendA = a.send('from A');
      await vi.waitFor(() => expect(garmin.heldRefreshes).toBe(1), FAST);
      const sendB = b.send('from B');
      await vi.waitFor(() => expect(garmin.heldRefreshes).toBe(2), FAST);

      // A refreshes and stores at_2, but its upload has not reached Garmin yet
      garmin.courseGate = deferred();
      first!.release();
      await vi.waitFor(() => expect(store.swaps).toBe(1), FAST);
      // B's refresh revokes at_2; B loses the swap and will have to repair the row
      second!.release();
      await vi.waitFor(() => expect(store.lostSwaps).toBe(1), FAST);
      store.swapGate = deferred(); // hold B's repair write
      garmin.courseGate.release();
      garmin.courseGate = null;

      // A is told 401 for tokens it was just issued; B has sent with its own and is mid-repair
      await vi.waitFor(() => {
        expect(garmin.calls.courseUnauthorized).toBe(2);
        expect(garmin.courses.map((course) => course.courseName)).toEqual(['from B']);
      }, FAST);
      expect(store.rows.has(ALICE)).toBe(true);
      store.swapGate.release();
      store.swapGate = null;

      const [resA, resB] = await Promise.all([sendA, sendB]);
      expect(resB.status).toBe(200);
      expect(resA.status).toBe(200);
      expect(store.rows.has(ALICE)).toBe(true);
      expect(garmin.courses.at(-1)).toMatchObject({ courseName: 'from A', accessToken: 'at_3' });
      expect(await rowTokens(ALICE)).toMatchObject({ accessToken: 'at_3', refreshToken: 'rt_3' });
      expect(garmin.calls.refreshOk).toBe(2);
    });

    it('keeps the connection when Garmin is down during a refresh', async () => {
      const [a] = await twoDevicesNeedingRefresh();
      garmin.refreshOutageStatus = 503;
      // The access token still has a minute to live, so the send goes through on it
      expect((await a.send()).status).toBe(200);
      expect(store.rows.has(ALICE)).toBe(true);
      expect(store.swaps).toBe(0);
      garmin.refreshOutageStatus = null;
      expect((await a.send()).status).toBe(200);
      expect(store.swaps).toBe(1);
    });

    it('removes the row when Garmin has revoked the connection, for every device', async () => {
      const [a, b] = await twoDevicesNeedingRefresh();
      garmin.revokeUser('garmin-1');
      const res = await a.send();
      expect(res.status).toBe(401);
      expect(((await res.json()) as { code: string }).code).toBe('REAUTH_REQUIRED');
      expect(store.rows.has(ALICE)).toBe(false);
      expect(garmin.calls.refreshOk).toBe(0);
      expect(await b.status()).toMatchObject({ connected: false });
    });

    it('records a revoked Course Import permission on the row', async () => {
      const a = browser(ALICE);
      await a.connect(garmin, 'garmin-1');
      garmin.coursePermission = false;
      const res = await a.send();
      expect(res.status).toBe(412);
      expect(((await res.json()) as { code: string }).code).toBe('PERMISSION_REQUIRED');
      expect(await browser(ALICE).status()).toMatchObject({ connected: true, hasCourseImport: false });
      garmin.coursePermission = true;
      expect((await a.send()).status).toBe(200);
      expect(await a.status()).toMatchObject({ hasCourseImport: true });
    });
  });

  describe('lapse (plan principle 5)', () => {
    it('moves the tokens back into the cookie of the browser holding the pointer and deletes the row', async () => {
      const desktop = browser(ALICE);
      await desktop.connect(garmin, 'garmin-1');
      const phone = browser(ALICE);
      await phone.status();
      plans.set(ALICE, 'free');

      expect(await desktop.status()).toEqual({
        configured: true,
        connected: true,
        hasCourseImport: true,
        expiresAt: expect.any(Number),
        syncedToAccount: false,
      });
      expect(store.rows.has(ALICE)).toBe(false);
      expect(await sessionCookie(desktop)).toMatchObject({
        accessToken: 'at_1',
        refreshToken: 'rt_1',
        userId: 'garmin-1',
        hasCourseImport: true,
      });
      expect((await desktop.send()).status).toBe(200);

      // One copy only: the other device is no longer connected and reconnects for free
      expect(await phone.status()).toMatchObject({ connected: false, syncedToAccount: false });
      expect(phone.jar.has(SESSION)).toBe(false);
      await phone.connect(garmin, 'garmin-1');
      expect(await sessionCookie(phone)).toMatchObject({ accessToken: 'at_2' });
      expect(store.rows.size).toBe(0);
    });

    it('happens on a send too, without losing the moved session when the request is rejected', async () => {
      const desktop = browser(ALICE);
      await desktop.connect(garmin, 'garmin-1');
      plans.set(ALICE, 'free');

      const invalid = await desktop.request('POST', 'send', { courseName: '' });
      expect(invalid.status).toBe(400);
      expect(store.rows.has(ALICE)).toBe(false);
      expect(await sessionCookie(desktop)).toMatchObject({ accessToken: 'at_1' });
      expect((await desktop.send()).status).toBe(200);
    });

    it('works for a signed-out browser whose pointer names a lapsed user', async () => {
      const desktop = browser(ALICE);
      await desktop.connect(garmin, 'garmin-1');
      desktop.bearer = null;
      // Signed out but still Pro: the pointer keeps working against the row
      expect(await desktop.status()).toMatchObject({ connected: true, syncedToAccount: true });
      expect((await desktop.send()).status).toBe(200);
      expect(store.rows.has(ALICE)).toBe(true);

      plans.set(ALICE, 'free');
      expect((await desktop.send()).status).toBe(200);
      expect(store.rows.has(ALICE)).toBe(false);
      expect(await sessionCookie(desktop)).toMatchObject({ accessToken: 'at_1' });
    });

    it('changes nothing while the plan cannot be determined', async () => {
      const desktop = browser(ALICE);
      await desktop.connect(garmin, 'garmin-1');
      plans.set(ALICE, 'unknown');
      expect(await desktop.status()).toMatchObject({ connected: true, syncedToAccount: true });
      expect((await desktop.send()).status).toBe(200);
      expect(store.rows.has(ALICE)).toBe(true);
      expect(await sessionCookie(desktop)).toMatchObject({ mode: 'account' });

      const cookieOnly = browser();
      await cookieOnly.connect(garmin, 'garmin-2');
      cookieOnly.bearer = `jwt:${BOB}`;
      plans.set(BOB, 'unknown');
      expect(await cookieOnly.status()).toMatchObject({ connected: true, syncedToAccount: false });
      expect(store.rows.has(BOB)).toBe(false);
    });

    it('re-syncs when the user upgrades again', async () => {
      const desktop = browser(ALICE);
      await desktop.connect(garmin, 'garmin-1');
      plans.set(ALICE, 'free');
      await desktop.status();
      plans.set(ALICE, 'pro');
      expect(await desktop.status()).toMatchObject({ connected: true, syncedToAccount: true });
      expect(await browser(ALICE).status()).toMatchObject({ connected: true, syncedToAccount: true });
    });
  });

  describe('binding a Garmin account to a Wayline account', () => {
    it('requires a verified user to start a bound flow', async () => {
      const anonymous = browser();
      const res = await anonymous.request('POST', 'auth', { returnTo: '/' });
      expect(res.status).toBe(401);
      expect(res.headers.getSetCookie()).toEqual([]);

      const forged = browser();
      forged.bearer = 'not-a-jwt';
      expect((await forged.request('POST', 'auth', { returnTo: '/' })).status).toBe(401);
    });

    it('seals the verified user id into the PKCE cookie and sanitises returnTo', async () => {
      const b = browser(ALICE);
      const res = await b.request('POST', 'auth', { returnTo: 'https://evil.example/' });
      expect(res.status).toBe(200);
      const { url } = (await res.json()) as { url: string };
      expect(url.startsWith('https://connect.garmin.com/oauth2Confirm?')).toBe(true);
      const pkce = await decryptCookiePayload<Record<string, unknown>>(b.jar.get(PKCE) ?? '', SECRET);
      expect(pkce).toMatchObject({ uid: ALICE, returnTo: '/' });
    });

    it('stores the connection on the user who started the flow, whoever is signed in at the callback', async () => {
      plans.set(BOB, 'pro');
      const b = browser(ALICE);
      const authorizeUrl = await b.startConnect();
      // The browser switches Wayline account while the user is at Garmin
      b.bearer = `jwt:${BOB}`;
      const code = garmin.authorize('garmin-1', authorizeUrl.searchParams.get('code_challenge')!);
      await b.finishConnect(code, authorizeUrl.searchParams.get('state')!);

      expect(store.rows.has(ALICE)).toBe(true);
      expect(store.rows.has(BOB)).toBe(false);
      expect(await sessionCookie(b)).toMatchObject({ mode: 'account', userId: ALICE });
      // Signed in as Bob, the pointer for Alice is dropped rather than used
      expect(await b.status()).toMatchObject({ connected: false, syncedToAccount: false });
      expect(b.jar.has(SESSION)).toBe(false);
      expect(store.rows.has(BOB)).toBe(false);
      expect(store.rows.has(ALICE)).toBe(true);
    });

    it("cannot finish an attacker's flow in a victim's browser", async () => {
      plans.set(BOB, 'pro');
      const attacker = browser(BOB);
      const attackerUrl = await attacker.startConnect();
      const attackerCode = garmin.authorize(
        'garmin-attacker',
        attackerUrl.searchParams.get('code_challenge')!
      );
      const attackerState = attackerUrl.searchParams.get('state')!;

      // No flow of her own: no PKCE cookie at all
      const victim = browser(ALICE);
      expect(await victim.finishConnect(attackerCode, attackerState)).toBe(
        '/?garmin=error&garmin_reason=invalid_state'
      );
      // Her own flow in progress: the state does not match her cookie
      const victimUrl = await victim.startConnect();
      expect(await victim.finishConnect(attackerCode, attackerState)).toBe(
        '/r/test-room?garmin=error&garmin_reason=invalid_state'
      );
      // Even with her own state, the attacker's code fails Garmin's PKCE check
      await victim.startConnect();
      const ownState = (await decryptCookiePayload<{ state: string }>(victim.jar.get(PKCE)!, SECRET))!
        .state;
      expect(victimUrl.searchParams.get('state')).not.toBe(ownState);
      expect(await victim.finishConnect(attackerCode, ownState)).toBe(
        '/r/test-room?garmin=error&garmin_reason=token_exchange'
      );
      expect(store.rows.size).toBe(0);
      expect(victim.jar.has(SESSION)).toBe(false);
    });

    it("cannot finish a victim's authorization in an attacker's browser or for the attacker's account", async () => {
      plans.set(BOB, 'pro');
      const victim = browser(ALICE);
      const victimUrl = await victim.startConnect();
      const victimCode = garmin.authorize(
        'garmin-victim',
        victimUrl.searchParams.get('code_challenge')!
      );
      const victimState = victimUrl.searchParams.get('state')!;

      const attacker = browser(BOB);
      await attacker.startConnect();
      expect(await attacker.finishConnect(victimCode, victimState)).toContain('invalid_state');
      expect(store.rows.size).toBe(0);
    });

    it('does not bind an unauthenticated (GET) flow, and rejects a tampered PKCE cookie', async () => {
      const b = browser(ALICE);
      b.bearer = null;
      const authorizeUrl = await b.startConnect(); // plain GET: no uid in the cookie
      b.bearer = `jwt:${ALICE}`;
      const code = garmin.authorize('garmin-1', authorizeUrl.searchParams.get('code_challenge')!);
      await b.finishConnect(code, authorizeUrl.searchParams.get('state')!);
      expect(store.rows.size).toBe(0);
      expect(await sessionCookie(b)).toMatchObject({ accessToken: 'at_1' });

      const tampered = browser(ALICE);
      const url = await tampered.startConnect();
      const raw = tampered.jar.get(PKCE)!;
      tampered.jar.set(PKCE, `${raw.slice(0, -6)}${raw.slice(-6) === 'AAAAAA' ? 'BBBBBB' : 'AAAAAA'}`);
      const code2 = garmin.authorize('garmin-2', url.searchParams.get('code_challenge')!);
      expect(await tampered.finishConnect(code2, url.searchParams.get('state')!)).toContain(
        'invalid_state'
      );
      expect(store.rows.size).toBe(0);
    });

    it('moves a Garmin account to the second Wayline account that connects it', async () => {
      plans.set(BOB, 'pro');
      const alice = browser(ALICE);
      await alice.connect(garmin, 'garmin-1');
      expect(await alice.status()).toMatchObject({ connected: true, syncedToAccount: true });

      const bob = browser(BOB);
      await bob.connect(garmin, 'garmin-1');
      expect(store.rows.has(ALICE)).toBe(false);
      expect(store.rows.get(BOB)).toMatchObject({ garminUserId: 'garmin-1' });
      expect(await bob.status()).toMatchObject({ connected: true, syncedToAccount: true });

      expect(await alice.status()).toMatchObject({ connected: false, syncedToAccount: false });
      expect(alice.jar.has(SESSION)).toBe(false);
      expect((await alice.send()).status).toBe(401);
    });

    it("cannot open a row copied onto another user's id", async () => {
      plans.set(BOB, 'pro');
      await browser(ALICE).connect(garmin, 'garmin-1');
      // Someone with database write access copies Alice's row onto Bob
      store.rows.set(BOB, { ...store.rows.get(ALICE)!, garminUserId: null });

      const bob = browser(BOB);
      expect(await bob.status()).toMatchObject({ connected: false, syncedToAccount: false });
      const res = await bob.send();
      expect(res.status).toBe(401);
      expect(garmin.courses).toHaveLength(0);
      expect(await browser(ALICE).status()).toMatchObject({ connected: true });
    });
  });

  describe('disconnect', () => {
    it('removes the row and the cookie, deregisters at Garmin, and disconnects every device', async () => {
      const desktop = browser(ALICE);
      await desktop.connect(garmin, 'garmin-1');
      const phone = browser(ALICE);
      await phone.status();

      const res = await desktop.request('POST', 'disconnect');
      expect(await res.json()).toEqual({ ok: true, disconnected: true });
      expect(store.rows.has(ALICE)).toBe(false);
      expect(desktop.jar.has(SESSION)).toBe(false);
      expect(garmin.calls.deregister).toBe(1);
      expect(garmin.isAccessAlive('at_1')).toBe(false);
      expect(await phone.status()).toMatchObject({ connected: false, syncedToAccount: false });
      expect((await phone.send()).status).toBe(401);
    });

    it('a signed-out pointer does not come back to life when the user connects again', async () => {
      const shared = browser(ALICE);
      await shared.connect(garmin, 'garmin-1');
      shared.bearer = null; // signed out of Wayline on a shared computer; pointer cookie remains

      const own = browser(ALICE);
      await own.request('POST', 'disconnect');
      await own.connect(garmin, 'garmin-1');
      expect(await own.status()).toMatchObject({ connected: true, syncedToAccount: true });

      expect(await shared.status()).toMatchObject({ connected: false, syncedToAccount: false });
      expect(shared.jar.has(SESSION)).toBe(false);
      expect((await shared.send()).status).toBe(401);
    });
  });

  describe('when the store is unreachable', () => {
    it('keeps free sends and existing cookie sessions working', async () => {
      const cookieOnly = browser();
      await cookieOnly.connect(garmin, 'garmin-1');
      cookieOnly.bearer = `jwt:${ALICE}`;
      store.unreachable = true;
      expect(await cookieOnly.status()).toMatchObject({ connected: true, syncedToAccount: false });
      expect((await cookieOnly.send()).status).toBe(200);
      expect(await sessionCookie(cookieOnly)).toMatchObject({ accessToken: 'at_1' });

      // A new Pro connection falls back to a cookie session, and is moved once the store is back
      const fresh = browser(ALICE);
      expect(await fresh.connect(garmin, 'garmin-2')).toBe('/r/test-room?garmin=connected');
      expect(await sessionCookie(fresh)).toMatchObject({ accessToken: 'at_2' });
      store.unreachable = false;
      expect(await fresh.status()).toMatchObject({ connected: true, syncedToAccount: true });
    });

    it('fails an account send without touching the pointer', async () => {
      const desktop = browser(ALICE);
      await desktop.connect(garmin, 'garmin-1');
      store.unreachable = true;
      const res = await desktop.send();
      expect(res.status).toBe(503);
      expect(((await res.json()) as { code: string }).code).toBe('SYNC_UNAVAILABLE');
      expect((await desktop.request('POST', 'disconnect')).status).toBe(503);
      expect(await sessionCookie(desktop)).toMatchObject({ mode: 'account' });
      store.unreachable = false;
      expect((await desktop.send()).status).toBe(200);
    });
  });
});
