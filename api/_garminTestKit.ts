/**
 * Test doubles for the Garmin endpoints: an in-memory Garmin (OAuth2 PKCE token endpoint with
 * refresh-token rotation, user id, permissions, deregistration, course upload), an in-memory
 * `garmin_connections` store, and a browser with a cookie jar. Imported by tests only.
 */
import {
  nextConnectionVersion,
  type GarminAccountRow,
  type GarminAccountRowInput,
  type GarminAccountStore,
} from './_garminAccount.js';
import { pkceChallengeFor } from './_garminCrypto.js';

export const TEST_GARMIN_ENV = {
  GARMIN_CLIENT_ID: 'test-client',
  GARMIN_CLIENT_SECRET: 'test-client-secret',
  GARMIN_TOKEN_SECRET: 'test-token-secret-0123456789abcdef',
  GARMIN_REDIRECT_URI: 'https://wayline.run/api/garmin/callback',
};

export interface Deferred {
  promise: Promise<void>;
  release: () => void;
}

export function deferred(): Deferred {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

interface AccessRecord {
  user: string;
  alive: boolean;
}

interface RefreshRecord {
  user: string;
  alive: boolean;
  uses: number;
  /** Tokens handed out by the most recent refresh that used this token. */
  issued: string[];
}

/**
 * What Garmin does when a refresh token is presented a second time. Garmin does not document it,
 * so the handlers must cope with all three:
 * - `reject`: single use; the second caller gets 400.
 * - `both-valid`: the second caller gets a second, independent token pair.
 * - `last-wins`: the second caller gets a new pair and the pair issued to the first is revoked.
 * - `revokes-grant`: reuse detection; the second caller is answered, then every token is revoked.
 */
export type ReusePolicy = 'reject' | 'both-valid' | 'last-wins' | 'revokes-grant';

export class FakeGarmin {
  reuse: ReusePolicy = 'reject';
  expiresIn = 86_400;
  /** When set, every refresh grant answers with this status (Garmin outage). */
  refreshOutageStatus: number | null = null;
  coursePermission = true;
  /** When set, course uploads wait for it before Garmin looks at them. */
  courseGate: Deferred | null = null;
  readonly courses: Array<{ user: string; courseName: string; accessToken: string }> = [];
  readonly calls = { refreshOk: 0, refreshRejected: 0, deregister: 0, courseUnauthorized: 0 };
  heldRefreshes = 0;

  private seq = 0;
  private codeSeq = 0;
  private readonly access = new Map<string, AccessRecord>();
  private readonly refresh = new Map<string, RefreshRecord>();
  private readonly codes = new Map<string, { user: string; challenge: string }>();
  private holds: Deferred[] = [];

  /** The user approves on Garmin's consent screen; Garmin binds the code to the PKCE challenge. */
  authorize(user: string, challenge: string): string {
    const code = `code_${++this.codeSeq}`;
    this.codes.set(code, { user, challenge });
    return code;
  }

  /** Holds the next `count` refresh grants; release each to let Garmin answer it, in any order. */
  holdRefreshes(count: number): Deferred[] {
    this.holds = Array.from({ length: count }, deferred);
    return [...this.holds];
  }

  revokeUser(user: string): void {
    for (const record of this.access.values()) if (record.user === user) record.alive = false;
    for (const record of this.refresh.values()) if (record.user === user) record.alive = false;
  }

  isAccessAlive(token: string): boolean {
    return this.access.get(token)?.alive === true;
  }

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname.endsWith('/oauth/token')) return this.token(request);
    if (pathname.endsWith('/user/id')) {
      const user = this.bearer(request);
      return user ? Response.json({ userId: user }) : new Response(null, { status: 401 });
    }
    if (pathname.endsWith('/user/permissions')) {
      const user = this.bearer(request);
      if (!user) return new Response(null, { status: 401 });
      return Response.json({ permissions: this.coursePermission ? ['COURSE_IMPORT'] : [] });
    }
    if (pathname.endsWith('/user/registration')) {
      const user = this.bearer(request);
      if (!user) return new Response(null, { status: 401 });
      this.calls.deregister += 1;
      this.revokeUser(user);
      return new Response(null, { status: 204 });
    }
    if (pathname.endsWith('/courses/v1/course')) return this.course(request);
    return new Response('unexpected Garmin call', { status: 500 });
  };

  private bearer(request: Request): string | null {
    const token = (request.headers.get('authorization') ?? '').replace(/^Bearer /, '');
    const record = this.access.get(token);
    return record?.alive ? record.user : null;
  }

  private issue(user: string): { body: Record<string, unknown>; tokens: string[] } {
    const n = ++this.seq;
    const accessToken = `at_${n}`;
    const refreshToken = `rt_${n}`;
    this.access.set(accessToken, { user, alive: true });
    this.refresh.set(refreshToken, { user, alive: true, uses: 0, issued: [] });
    return {
      tokens: [accessToken, refreshToken],
      body: {
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: this.expiresIn,
        refresh_token_expires_in: 7_775_998,
      },
    };
  }

  private kill(tokens: string[]): void {
    for (const token of tokens) {
      const record = this.access.get(token) ?? this.refresh.get(token);
      if (record) record.alive = false;
    }
  }

  private async token(request: Request): Promise<Response> {
    const params = new URLSearchParams(await request.text());
    const basic = `Basic ${btoa(`${TEST_GARMIN_ENV.GARMIN_CLIENT_ID}:${TEST_GARMIN_ENV.GARMIN_CLIENT_SECRET}`)}`;
    const authed =
      request.headers.get('authorization') === basic ||
      (params.get('client_id') === TEST_GARMIN_ENV.GARMIN_CLIENT_ID &&
        params.get('client_secret') === TEST_GARMIN_ENV.GARMIN_CLIENT_SECRET);
    if (!authed) return Response.json({ error: 'invalid_client' }, { status: 401 });

    if (params.get('grant_type') === 'authorization_code') {
      const code = params.get('code') ?? '';
      const grant = this.codes.get(code);
      this.codes.delete(code);
      const verifier = params.get('code_verifier') ?? '';
      if (!grant || (await pkceChallengeFor(verifier)) !== grant.challenge) {
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      return Response.json(this.issue(grant.user).body);
    }

    if (params.get('grant_type') === 'refresh_token') {
      const hold = this.holds.shift();
      if (hold) {
        this.heldRefreshes += 1;
        await hold.promise;
      }
      if (this.refreshOutageStatus !== null) {
        return new Response(null, { status: this.refreshOutageStatus });
      }
      const record = this.refresh.get(params.get('refresh_token') ?? '');
      const reused = Boolean(record && record.uses > 0);
      if (!record || !record.alive || (reused && this.reuse === 'reject')) {
        this.calls.refreshRejected += 1;
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      if (reused && this.reuse === 'last-wins') this.kill(record.issued);
      const issued = this.issue(record.user);
      record.uses += 1;
      record.issued = issued.tokens;
      this.calls.refreshOk += 1;
      if (reused && this.reuse === 'revokes-grant') this.revokeUser(record.user);
      return Response.json(issued.body);
    }
    return Response.json({ error: 'unsupported_grant_type' }, { status: 400 });
  }

  private async course(request: Request): Promise<Response> {
    const accessToken = (request.headers.get('authorization') ?? '').replace(/^Bearer /, '');
    if (this.courseGate) await this.courseGate.promise;
    const user = this.bearer(request);
    if (!user) {
      this.calls.courseUnauthorized += 1;
      return new Response(null, { status: 401 });
    }
    if (!this.coursePermission) return new Response(null, { status: 412 });
    const body = (await request.json()) as { courseName: string };
    this.courses.push({ user, courseName: body.courseName, accessToken });
    return Response.json({ courseId: this.courses.length, courseName: body.courseName });
  }
}

export class MemoryGarminStore implements GarminAccountStore {
  readonly rows = new Map<string, GarminAccountRow>();
  /** Successful compare-and-swaps (token rotations written). */
  swaps = 0;
  lostSwaps = 0;
  reads = 0;
  unreachable = false;
  /** When set, compare-and-swap waits for it before touching the row. */
  swapGate: Deferred | null = null;

  private check(): void {
    if (this.unreachable) throw new Error('store unreachable');
  }

  async get(userId: string): Promise<GarminAccountRow | null> {
    this.check();
    this.reads += 1;
    const row = this.rows.get(userId);
    return row ? { ...row, permissions: [...row.permissions] } : null;
  }

  async put(userId: string, row: GarminAccountRowInput): Promise<number> {
    this.check();
    if (row.garminUserId) {
      for (const [otherId, other] of this.rows) {
        if (otherId !== userId && other.garminUserId === row.garminUserId) this.rows.delete(otherId);
      }
    }
    const tokenVersion = nextConnectionVersion(this.rows.get(userId)?.tokenVersion ?? null);
    this.rows.set(userId, { ...row, permissions: [...row.permissions], tokenVersion });
    return tokenVersion;
  }

  async compareAndSwap(
    userId: string,
    expectedVersion: number,
    encryptedTokens: string
  ): Promise<boolean> {
    this.check();
    if (this.swapGate) await this.swapGate.promise;
    const row = this.rows.get(userId);
    if (!row || row.tokenVersion !== expectedVersion) {
      this.lostSwaps += 1;
      return false;
    }
    this.rows.set(userId, { ...row, encryptedTokens, tokenVersion: expectedVersion + 1 });
    this.swaps += 1;
    return true;
  }

  async setPermissions(userId: string, permissions: string[]): Promise<void> {
    this.check();
    const row = this.rows.get(userId);
    if (row) this.rows.set(userId, { ...row, permissions: [...permissions] });
  }

  async delete(userId: string, expectedVersion?: number): Promise<boolean> {
    this.check();
    const row = this.rows.get(userId);
    if (!row || (expectedVersion !== undefined && row.tokenVersion !== expectedVersion)) return false;
    this.rows.delete(userId);
    return true;
  }
}

type Handler = (request: Request) => Promise<Response>;

let nextIp = 1;

/** One browser profile: its own cookie jar, optionally signed in to Wayline. */
export class Browser {
  readonly jar = new Map<string, string>();
  /** Sent as `Authorization: Bearer …` when set. */
  bearer: string | null = null;
  private readonly ip = `203.0.113.${nextIp++ % 250}`;

  constructor(private readonly handlers: { GET: Handler; POST: Handler }) {}

  async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response> {
    const headers = new Headers({ 'x-forwarded-for': this.ip, origin: 'https://wayline.run' });
    if (this.jar.size > 0) {
      headers.set('cookie', [...this.jar].map(([name, value]) => `${name}=${value}`).join('; '));
    }
    if (this.bearer) headers.set('authorization', `Bearer ${this.bearer}`);
    if (body !== undefined) headers.set('content-type', 'application/json');
    const request = new Request(`https://wayline.run/api/garmin/${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const response = await this.handlers[method](request);
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = ''] = cookie.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (!value || /Max-Age=0\b/.test(cookie)) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return response;
  }

  async status(): Promise<Record<string, unknown>> {
    return (await (await this.request('GET', 'status')).json()) as Record<string, unknown>;
  }

  send(courseName = 'Morning loop'): Promise<Response> {
    return this.request('POST', 'send', {
      courseName,
      distance: 5000,
      elevationGain: 10,
      elevationLoss: 10,
      geoPoints: [
        { latitude: -31.95, longitude: 115.86 },
        { latitude: -31.96, longitude: 115.87 },
      ],
    });
  }

  /**
   * Starts OAuth the way the SPA does: the authenticated POST when signed in, falling back to the
   * plain GET navigation. Returns the Garmin authorization URL the browser would be sent to.
   */
  async startConnect(returnTo = '/r/test-room'): Promise<URL> {
    if (this.bearer) {
      const res = await this.request('POST', 'auth', { returnTo });
      if (res.ok) return new URL(((await res.json()) as { url: string }).url);
    }
    const res = await this.request('GET', `auth?returnTo=${encodeURIComponent(returnTo)}`);
    return new URL(res.headers.get('location') ?? '');
  }

  /** Garmin redirects the browser back with the code. Returns the final redirect target. */
  async finishConnect(code: string, state: string): Promise<string> {
    const res = await this.request(
      'GET',
      `callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`
    );
    return res.headers.get('location') ?? '';
  }

  /** The whole connect flow with `garminUser` approving at Garmin. */
  async connect(garmin: FakeGarmin, garminUser: string): Promise<string> {
    const authorizeUrl = await this.startConnect();
    const code = garmin.authorize(garminUser, authorizeUrl.searchParams.get('code_challenge') ?? '');
    return this.finishConnect(code, authorizeUrl.searchParams.get('state') ?? '');
  }
}
