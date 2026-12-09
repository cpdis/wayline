import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  configureGarminAccountPlatform,
  getGarminAccountPlatform,
  nextConnectionVersion,
} from '../../api/_garminAccount';
import { Browser, FakeGarmin, TEST_GARMIN_ENV } from '../../api/_garminTestKit';
import * as endpoint from '../../api/garmin';
import type { Env } from '../env';
import { configureGarminAccounts, createGarminStore, type AdminRest } from './garminStore';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';

type Row = Record<string, unknown>;

/**
 * The slice of PostgREST the store uses, over an in-memory `garmin_connections` with its real
 * constraints: primary key `user_id`, unique `garmin_user_id`, `eq`/`neq` filters, `Prefer:
 * return=representation`, 409 on a unique violation.
 */
class FakePostgrest {
  readonly rows: Row[] = [];
  readonly log: string[] = [];
  /** Runs once, just before the next write is applied (to interleave another writer). */
  beforeNextWrite: (() => void) | null = null;

  readonly rest: AdminRest = async (path, init = {}) => {
    const method = init.method ?? 'GET';
    const url = new URL(path, 'http://postgrest.test/rest/v1/');
    this.log.push(`${method} ${url.pathname.split('/').pop()}${url.search}`);
    if (!url.pathname.endsWith('/garmin_connections')) return new Response(null, { status: 404 });

    const filters = [...url.searchParams].filter(([key]) => key !== 'select');
    const matches = (row: Row): boolean =>
      filters.every(([column, expr]) => {
        const dot = expr.indexOf('.');
        const op = expr.slice(0, dot);
        const value = expr.slice(dot + 1);
        if (op === 'eq') return String(row[column]) === value;
        if (op === 'neq') return row[column] !== null && String(row[column]) !== value;
        throw new Error(`unsupported filter ${expr}`);
      });
    const wantsRows = new Headers(init.headers).get('Prefer') === 'return=representation';
    const reply = (rows: Row[], status: number): Response =>
      wantsRows ? Response.json(rows, { status }) : new Response(null, { status: status === 200 ? 204 : status });
    const violatesUnique = (candidate: Row, self?: Row): boolean =>
      this.rows.some(
        (row) =>
          row !== self &&
          (row.user_id === candidate.user_id ||
            (candidate.garmin_user_id !== null && row.garmin_user_id === candidate.garmin_user_id))
      );

    if (method === 'GET') return Response.json(this.rows.filter(matches));

    const hook = this.beforeNextWrite;
    this.beforeNextWrite = null;
    hook?.();

    if (method === 'POST') {
      const row: Row = {
        garmin_user_id: null,
        permissions: ['COURSE_IMPORT'],
        activity_sync_enabled: false,
        token_version: 0,
        ...(JSON.parse(String(init.body)) as Row),
      };
      if (violatesUnique(row)) return Response.json({ code: '23505' }, { status: 409 });
      this.rows.push(row);
      return reply([row], 201);
    }
    if (method === 'PATCH') {
      const patch = JSON.parse(String(init.body)) as Row;
      const targets = this.rows.filter(matches);
      for (const target of targets) {
        if (violatesUnique({ ...target, ...patch }, target)) {
          return Response.json({ code: '23505' }, { status: 409 });
        }
      }
      for (const target of targets) Object.assign(target, patch);
      return reply(targets, 200);
    }
    if (method === 'DELETE') {
      const removed = this.rows.filter(matches);
      for (const row of removed) this.rows.splice(this.rows.indexOf(row), 1);
      return reply(removed, 200);
    }
    return new Response(null, { status: 405 });
  };
}

describe('createGarminStore (PostgREST)', () => {
  let db: FakePostgrest;
  let store: ReturnType<typeof createGarminStore>;

  beforeEach(() => {
    db = new FakePostgrest();
    store = createGarminStore(db.rest);
  });

  const input = (garminUserId: string | null, encryptedTokens = 'v1.sealed') => ({
    garminUserId,
    encryptedTokens,
    permissions: ['COURSE_IMPORT'],
  });

  it('inserts, reads and maps a row', async () => {
    expect(await store.get(ALICE)).toBeNull();
    const version = await store.put(ALICE, input('garmin-1'));
    expect(version).toBe(nextConnectionVersion(null));
    expect(version).toBeGreaterThan(1_000_000);
    expect(await store.get(ALICE)).toEqual({
      garminUserId: 'garmin-1',
      encryptedTokens: 'v1.sealed',
      permissions: ['COURSE_IMPORT'],
      tokenVersion: version,
    });
    expect(db.rows[0]).toMatchObject({ user_id: ALICE, activity_sync_enabled: false });
  });

  it('swaps only at the expected version and bumps it by one', async () => {
    const version = await store.put(ALICE, input('garmin-1'));
    expect(await store.compareAndSwap(ALICE, version, 'v1.second')).toBe(true);
    expect(await store.get(ALICE)).toMatchObject({ encryptedTokens: 'v1.second', tokenVersion: version + 1 });
    // A second writer still holding the old version loses and changes nothing
    expect(await store.compareAndSwap(ALICE, version, 'v1.stale')).toBe(false);
    expect(await store.get(ALICE)).toMatchObject({ encryptedTokens: 'v1.second', tokenVersion: version + 1 });
    expect(await store.compareAndSwap(BOB, 0, 'v1.none')).toBe(false);
    expect(db.log.at(-1)).toBe(`PATCH garmin_connections?user_id=eq.${BOB}&token_version=eq.0`);
  });

  it('replaces a connection with a higher version, so a stale swap cannot land on it', async () => {
    const first = await store.put(ALICE, input('garmin-1', 'v1.first'));
    await store.compareAndSwap(ALICE, first, 'v1.rotated');
    const second = await store.put(ALICE, input('garmin-1', 'v1.reconnected'));
    expect(second).toBeGreaterThan(first + 1);
    expect(await store.compareAndSwap(ALICE, first + 1, 'v1.stale')).toBe(false);

    // Disconnect and reconnect later: the new row does not restart at 0 or at an old version
    expect(await store.delete(ALICE)).toBe(true);
    vi.useFakeTimers({ now: Date.now() + 60_000, toFake: ['Date'] });
    try {
      const third = await store.put(ALICE, input('garmin-1', 'v1.again'));
      expect(third).toBeGreaterThan(second);
      for (const stale of [0, first, first + 1, second]) {
        expect(await store.compareAndSwap(ALICE, stale, 'v1.stale')).toBe(false);
      }
      expect(await store.get(ALICE)).toMatchObject({ encryptedTokens: 'v1.again' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('moves a Garmin account to the user who connects it last', async () => {
    await store.put(ALICE, input('garmin-1'));
    await store.put(BOB, input('garmin-1', 'v1.bob'));
    expect(await store.get(ALICE)).toBeNull();
    expect(await store.get(BOB)).toMatchObject({ garminUserId: 'garmin-1', encryptedTokens: 'v1.bob' });
    expect(db.rows).toHaveLength(1);
  });

  it('retries when another account claims the Garmin user between the takeover and the insert', async () => {
    db.beforeNextWrite = () => {
      // First write is the takeover DELETE; the rival insert lands right after it
      db.beforeNextWrite = () => {
        db.rows.push({ user_id: BOB, garmin_user_id: 'garmin-1', encrypted_tokens: 'v1.bob', permissions: [], token_version: 5 });
      };
    };
    await store.put(ALICE, input('garmin-1', 'v1.alice'));
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0]).toMatchObject({ user_id: ALICE, encrypted_tokens: 'v1.alice' });
  });

  it('deletes conditionally on the version', async () => {
    const version = await store.put(ALICE, input('garmin-1'));
    expect(await store.delete(ALICE, version + 1)).toBe(false);
    expect(await store.get(ALICE)).not.toBeNull();
    expect(await store.delete(ALICE, version)).toBe(true);
    expect(await store.delete(ALICE)).toBe(false);
  });

  it('updates permissions without touching the token version', async () => {
    const version = await store.put(ALICE, input('garmin-1'));
    await store.setPermissions(ALICE, []);
    expect(await store.get(ALICE)).toMatchObject({ permissions: [], tokenVersion: version });
  });

  it('never puts an unvalidated id into a filter', async () => {
    await expect(store.get("x' or '1'='1")).rejects.toThrow('Invalid user id');
    await expect(store.delete(`${ALICE}&user_id=neq.x`)).rejects.toThrow('Invalid user id');
    expect(db.log).toEqual([]);

    await store.put(ALICE, input('weird,id&user_id=neq.0'));
    expect(db.log.some((line) => line.startsWith('DELETE'))).toBe(false);
    expect(await store.get(ALICE)).toMatchObject({ garminUserId: null });
  });

  it('rejects when Supabase is unconfigured or failing', async () => {
    await expect(createGarminStore(async () => null).get(ALICE)).rejects.toThrow('not configured');
    const failing = createGarminStore(async () => new Response('boom', { status: 500 }));
    await expect(failing.get(ALICE)).rejects.toThrow('HTTP 500');
    await expect(failing.compareAndSwap(ALICE, 1, 'x')).rejects.toThrow('HTTP 500');
    await expect(failing.delete(ALICE)).rejects.toThrow('HTTP 500');
  });
});

describe('configureGarminAccounts', () => {
  afterEach(() => configureGarminAccountPlatform(null));

  it('leaves Garmin cookie-only without the service-role key', () => {
    configureGarminAccounts({ SUPABASE_URL: 'https://x.supabase.co' } as Env);
    expect(getGarminAccountPlatform()).toBeNull();
    configureGarminAccounts({ SUPABASE_SERVICE_ROLE_KEY: 'key' } as Env);
    expect(getGarminAccountPlatform()).toBeNull();
  });

  it('installs the platform when Supabase admin access is configured', async () => {
    configureGarminAccounts({ SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'key' } as Env);
    const platform = getGarminAccountPlatform();
    expect(platform).not.toBeNull();
    expect(await platform!.getUserId(new Request('https://wayline.run/api/garmin/status'))).toBeNull();
  });
});

describe('Garmin handlers over the PostgREST store', () => {
  let db: FakePostgrest;
  let garmin: FakeGarmin;
  const plans = new Map<string, 'pro' | 'free'>();

  beforeEach(() => {
    for (const [key, value] of Object.entries(TEST_GARMIN_ENV)) vi.stubEnv(key, value);
    db = new FakePostgrest();
    garmin = new FakeGarmin();
    vi.stubGlobal('fetch', garmin.fetch);
    plans.clear();
    plans.set(ALICE, 'pro');
    configureGarminAccountPlatform({
      getUserId: async (request) =>
        /^Bearer jwt:(.+)$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? null,
      plan: async (userId) => plans.get(userId) ?? 'free',
      store: createGarminStore(db.rest),
      refreshRereadDelaysMs: [0, 10, 10],
    });
  });

  afterEach(() => {
    configureGarminAccountPlatform(null);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const signedIn = (userId: string): Browser => {
    const b = new Browser(endpoint);
    b.bearer = `jwt:${userId}`;
    return b;
  };

  it('connects, syncs to a second device, rotates with compare-and-swap, takes over and lapses', async () => {
    garmin.expiresIn = 60;
    const desktop = signedIn(ALICE);
    await desktop.connect(garmin, 'garmin-1');
    garmin.expiresIn = 86_400;
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0]).toMatchObject({ user_id: ALICE, garmin_user_id: 'garmin-1', permissions: ['COURSE_IMPORT'] });
    expect(String(db.rows[0]!.encrypted_tokens)).toMatch(/^v1\./);
    const connectedAt = Number(db.rows[0]!.token_version);

    const phone = signedIn(ALICE);
    expect(await phone.status()).toMatchObject({ connected: true, syncedToAccount: true });

    // Both devices refresh the same token at once: one write, both sends succeed
    const [first, second] = garmin.holdRefreshes(2);
    const sendA = desktop.send('A');
    await vi.waitFor(() => expect(garmin.heldRefreshes).toBe(1), { interval: 1 });
    const sendB = phone.send('B');
    await vi.waitFor(() => expect(garmin.heldRefreshes).toBe(2), { interval: 1 });
    first!.release();
    await vi.waitFor(() => expect(db.rows[0]!.token_version).toBe(connectedAt + 1), { interval: 1 });
    second!.release();
    expect((await sendA).status).toBe(200);
    expect((await sendB).status).toBe(200);
    expect(db.rows[0]!.token_version).toBe(connectedAt + 1);
    expect(garmin.calls.refreshOk).toBe(1);

    // A second Wayline account connects the same Garmin account
    plans.set(BOB, 'pro');
    const bob = signedIn(BOB);
    await bob.connect(garmin, 'garmin-1');
    expect(db.rows.map((row) => row.user_id)).toEqual([BOB]);
    expect(await desktop.status()).toMatchObject({ connected: false, syncedToAccount: false });

    // Bob's plan lapses: the tokens go back into his cookie and the row is deleted
    plans.set(BOB, 'free');
    expect(await bob.status()).toMatchObject({ connected: true, syncedToAccount: false });
    expect(db.rows).toHaveLength(0);
    expect((await bob.send('after lapse')).status).toBe(200);

    await bob.request('POST', 'disconnect');
    expect(await bob.status()).toMatchObject({ connected: false });
  });
});
