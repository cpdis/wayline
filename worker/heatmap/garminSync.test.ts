import { describe, expect, it } from 'vitest';
import { distanceMeters, pointToSegmentMeters } from '../../shared/heatmap/geometry';
import { decodeParts } from '../../shared/heatmap/polyline';
import type { PrivacyOptions } from '../../shared/heatmap/privacy';
import {
  GARMIN_ACTIVITY_DETAILS_URL,
  GARMIN_PERMISSIONS_URL,
  GARMIN_USER_ID_URL,
  MAX_USERS_PER_NOTIFICATION,
  parseNotification,
  processNotification,
  rowsFromActivityDetails,
  sportFromGarminType,
  windowFromCallback,
  type AccessLookup,
  type GarminSyncDeps,
  type GarminTrackRow,
} from './garminSync';

const NOW_MS = Date.UTC(2026, 11, 8, 12, 0, 0);
const NOW_SEC = NOW_MS / 1000;
const HOME = { lng: 115.86, lat: -31.95 };
const M_LNG = 1 / (111_195 * Math.cos((HOME.lat * Math.PI) / 180));
const ANA = '00000000-0000-4000-8000-00000000a001';
const BEN = '00000000-0000-4000-8000-00000000b001';

/** A straight run east from HOME, one sample every 10 m, in Garmin's assumed details shape. */
function details(activityId: number | string, meters = 3000, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const samples = [];
  for (let x = 0; x <= meters; x += 10) {
    samples.push({
      startTimeInSeconds: NOW_SEC - 3600 + x / 3,
      latitudeInDegree: HOME.lat,
      longitudeInDegree: HOME.lng + x * M_LNG,
      heartRate: 152,
      speedMetersPerSecond: 3.1,
    });
  }
  return {
    summaryId: `${activityId}-detail`,
    activityId,
    summary: {
      activityType: 'RUNNING',
      startTimeInSeconds: NOW_SEC - 3600,
      averageHeartRateInBeatsPerMinute: 150,
      deviceName: 'Forerunner 965',
      activityName: 'Morning run from home',
    },
    samples,
    ...extra,
  };
}

interface World {
  deps: GarminSyncDeps;
  connections: Map<string, { userId: string; activitySyncEnabled: boolean }>;
  pro: Set<string>;
  access: Map<string, AccessLookup>;
  privacy: Map<string, PrivacyOptions | Error>;
  /** What Garmin itself returns for a bearer token. */
  garmin: Map<string, { details?: unknown; status?: number; permissions?: string[]; userIdStatus?: number }>;
  requests: Array<{ url: string; token: string }>;
  upserts: Array<{ userId: string; rows: GarminTrackRow[] }>;
  stored: Map<string, GarminTrackRow>;
  deleted: string[];
  syncChanges: Array<{ userId: string; enabled: boolean }>;
  limited: Set<string>;
}

function world(): World {
  const w: World = {
    connections: new Map([['garmin-ana', { userId: ANA, activitySyncEnabled: true }]]),
    pro: new Set([ANA, BEN]),
    access: new Map([[ANA, { kind: 'ok', tokens: { accessToken: 'tok-ana' } }]]),
    privacy: new Map(),
    garmin: new Map([['tok-ana', { details: [details(111)], permissions: ['ACTIVITY_EXPORT', 'COURSE_IMPORT'] }]]),
    requests: [],
    upserts: [],
    stored: new Map(),
    deleted: [],
    syncChanges: [],
    limited: new Set(),
    deps: undefined as unknown as GarminSyncDeps,
  };
  w.deps = {
    findConnection: async (id) => w.connections.get(id) ?? null,
    isPro: async (userId) => w.pro.has(userId),
    access: async (userId) => w.access.get(userId) ?? { kind: 'none' },
    garminGet: async (url, token) => {
      w.requests.push({ url, token });
      const account = w.garmin.get(token);
      if (!account) return new Response('unauthorized', { status: 401 });
      if (url.startsWith(GARMIN_ACTIVITY_DETAILS_URL)) {
        return account.status ? new Response('nope', { status: account.status }) : Response.json(account.details ?? []);
      }
      if (url === GARMIN_PERMISSIONS_URL) return Response.json({ permissions: account.permissions ?? [] });
      if (url === GARMIN_USER_ID_URL) {
        return account.userIdStatus ? new Response('x', { status: account.userIdStatus }) : Response.json({ userId: 'x' });
      }
      return new Response('not found', { status: 404 });
    },
    privacy: async (userId) => {
      const value = w.privacy.get(userId);
      if (value instanceof Error) throw value;
      return value ?? null;
    },
    upsertTracks: async (userId, rows) => {
      w.upserts.push({ userId, rows });
      for (const row of rows) w.stored.set(`${userId}|${row.source}|${row.external_activity_id}`, row);
    },
    setActivitySync: async (userId, enabled) => {
      w.syncChanges.push({ userId, enabled });
    },
    deleteConnection: async (userId) => {
      w.deleted.push(userId);
    },
    allow: async (id) => !w.limited.has(id),
    nowMs: () => NOW_MS,
  };
  return w;
}

const notify = (body: unknown) => parseNotification(body, NOW_SEC);

describe('parseNotification', () => {
  it('takes user ids from the activity notification types and nothing else from the body', () => {
    const parsed = notify({
      activities: [{ userId: 'garmin-ana', activityId: 999, activityType: 'RUNNING', samples: [{ latitudeInDegree: 1 }] }],
      activityDetails: [{ userId: 'garmin-ben' }, { userId: 'garmin-ana' }],
      dailies: [{ userId: 'garmin-zed' }],
      deregistrations: [{ userId: 'garmin-cy' }],
      userPermissionsChange: [{ userId: 'garmin-dee', permissions: [] }],
    });
    expect(parsed.sync.map((s) => s.garminUserId).sort()).toEqual(['garmin-ana', 'garmin-ben']);
    expect(parsed.deregistrations).toEqual(['garmin-cy']);
    expect(parsed.permissionChanges).toEqual(['garmin-dee']);
    expect(JSON.stringify(parsed)).not.toContain('999');
  });

  it('ignores malformed bodies and unsafe ids, and caps users per notification', () => {
    for (const junk of [null, 'x', 4, [], { activities: 'no' }, { activities: [null, 3, {}, { userId: 5 }] }]) {
      expect(notify(junk)).toEqual({ sync: [], deregistrations: [], permissionChanges: [] });
    }
    const hostile = notify({
      activities: [{ userId: 'a&user_id=neq.x' }, { userId: '../../x' }, { userId: 'a b' }, { userId: 'x'.repeat(200) }],
    });
    expect(hostile.sync).toEqual([]);
    const flood = notify({ activities: Array.from({ length: 500 }, (_, i) => ({ userId: `u${i}` })) });
    expect(flood.sync).toHaveLength(MAX_USERS_PER_NOTIFICATION);
  });

  it('reads only two validated numbers from a ping callback URL', () => {
    const good = `https://apis.garmin.com/wellness-api/rest/activityDetails?uploadStartTimeInSeconds=${NOW_SEC - 600}&uploadEndTimeInSeconds=${NOW_SEC}&token=abc`;
    expect(windowFromCallback(good, NOW_SEC)).toEqual({ startSec: NOW_SEC - 600, endSec: NOW_SEC });
    const bad = [
      good.replace('https://apis.garmin.com', 'https://evil.example'),
      good.replace('https://apis.garmin.com', 'https://apis.garmin.com.evil.example'),
      good.replace('https://', 'http://'),
      `https://apis.garmin.com/x?uploadStartTimeInSeconds=${NOW_SEC - 90_000}&uploadEndTimeInSeconds=${NOW_SEC}`,
      `https://apis.garmin.com/x?uploadStartTimeInSeconds=${NOW_SEC}&uploadEndTimeInSeconds=${NOW_SEC - 5}`,
      `https://apis.garmin.com/x?uploadStartTimeInSeconds=${NOW_SEC + 5000}&uploadEndTimeInSeconds=${NOW_SEC + 6000}`,
      `https://apis.garmin.com/x?uploadStartTimeInSeconds=1&uploadEndTimeInSeconds=2`,
      `https://apis.garmin.com/x?uploadStartTimeInSeconds=abc&uploadEndTimeInSeconds=def`,
      'not a url',
      42,
      undefined,
    ];
    for (const value of bad) expect(windowFromCallback(value, NOW_SEC)).toBeNull();
  });
});

describe('rowsFromActivityDetails', () => {
  it('keeps geometry, sport and day only', () => {
    const [row] = rowsFromActivityDetails([details(111)], { zones: [] });
    expect(row).toBeDefined();
    expect(Object.keys(row!).sort()).toEqual(
      ['bbox', 'distance_meters', 'encoded_polyline', 'external_activity_id', 'source', 'sport', 'started_at'].sort()
    );
    expect(row).toMatchObject({
      source: 'garmin_webhook',
      external_activity_id: 'garmin-111',
      sport: 'run',
      started_at: '2026-12-08T00:00:00.000Z',
    });
    const text = JSON.stringify(row);
    for (const leak of ['152', '150', 'Forerunner', 'Morning run', 'heartRate']) expect(text).not.toContain(leak);
    expect(row!.distance_meters).toBeGreaterThan(2900);
  });

  it('skips indoor and manual activities, bad ids and null-island samples', () => {
    const rows = rowsFromActivityDetails(
      [
        details(1, 3000, { samples: [] }),
        details(2, 3000, { samples: undefined }),
        details('bad id!'),
        { activityId: 3, samples: [{ latitudeInDegree: 0, longitudeInDegree: 0 }, { latitudeInDegree: 0, longitudeInDegree: 0 }] },
        { activityId: 4, samples: [{ latitudeInDegree: 'x', longitudeInDegree: 1 }, { latitudeInDegree: 95, longitudeInDegree: 1 }] },
        null,
        'x',
        details(5),
        details(5),
      ],
      { zones: [] }
    );
    expect(rows.map((r) => r.external_activity_id)).toEqual(['garmin-5']);
    expect(rowsFromActivityDetails({ not: 'an array' }, { zones: [] })).toEqual([]);
  });

  it('maps Garmin activity types', () => {
    expect(sportFromGarminType('TRAIL_RUNNING')).toBe('run');
    expect(sportFromGarminType('HIKING')).toBe('run');
    expect(sportFromGarminType('GRAVEL_CYCLING')).toBe('bike');
    expect(sportFromGarminType('MOUNTAIN_BIKING')).toBe('bike');
    expect(sportFromGarminType('OPEN_WATER_SWIMMING')).toBe('other');
    expect(sportFromGarminType(undefined)).toBe('other');
  });
});

describe('processNotification: trust rules', () => {
  it('ignores a Garmin user id that matches no connection: no Garmin call, no write', async () => {
    const w = world();
    const report = await processNotification(notify({ activities: [{ userId: 'garmin-stranger' }] }), w.deps);
    expect(report).toMatchObject({ ignored: 1, pulled: 0, inserted: 0 });
    expect(w.requests).toEqual([]);
    expect(w.upserts).toEqual([]);
  });

  it('ignores a connected user who has not switched activity sync on', async () => {
    const w = world();
    w.connections.set('garmin-ben', { userId: BEN, activitySyncEnabled: false });
    w.access.set(BEN, { kind: 'ok', tokens: { accessToken: 'tok-ben' } });
    w.garmin.set('tok-ben', { details: [details(222)] });
    await processNotification(notify({ activities: [{ userId: 'garmin-ben' }] }), w.deps);
    expect(w.requests).toEqual([]);
    expect(w.upserts).toEqual([]);
  });

  it('never uses the pushed body as content: what is stored is what Garmin returns for the user\'s token', async () => {
    const w = world();
    const forged = {
      activityDetails: [
        {
          userId: 'garmin-ana',
          activityId: 666,
          summary: { activityType: 'CYCLING', startTimeInSeconds: 1 },
          // A track somewhere else entirely, and a callback to somewhere else entirely.
          samples: [
            { latitudeInDegree: 48.85, longitudeInDegree: 2.35 },
            { latitudeInDegree: 48.95, longitudeInDegree: 2.45 },
          ],
          callbackURL: 'https://evil.example/steal?uploadStartTimeInSeconds=1&uploadEndTimeInSeconds=2',
        },
      ],
    };
    const report = await processNotification(notify(forged), w.deps);
    expect(report).toMatchObject({ pulled: 1, inserted: 1 });
    expect(w.requests).toHaveLength(1);
    expect(w.requests[0]!.token).toBe('tok-ana');
    expect(new URL(w.requests[0]!.url).origin).toBe('https://apis.garmin.com');
    expect(w.requests[0]!.url).toBe(
      `${GARMIN_ACTIVITY_DETAILS_URL}?uploadStartTimeInSeconds=${NOW_SEC - 86_400}&uploadEndTimeInSeconds=${NOW_SEC}`
    );
    expect(w.upserts).toHaveLength(1);
    expect(w.upserts[0]!.userId).toBe(ANA);
    const [row] = w.upserts[0]!.rows;
    expect(row!.external_activity_id).toBe('garmin-111');
    expect(row!.sport).toBe('run');
    const [first] = decodeParts(row!.encoded_polyline)[0]!;
    expect(Math.abs(first![0] - HOME.lng)).toBeLessThan(0.01);
    expect(JSON.stringify(w.upserts)).not.toContain('666');
  });

  it('uses a ping window only after validating it, and still builds the URL itself', async () => {
    const w = world();
    const callbackURL = `https://apis.garmin.com/wellness-api/rest/activityDetails?uploadStartTimeInSeconds=${NOW_SEC - 900}&uploadEndTimeInSeconds=${NOW_SEC - 300}&token=one-time&extra=1`;
    await processNotification(notify({ activityDetails: [{ userId: 'garmin-ana', callbackURL }] }), w.deps);
    expect(w.requests[0]!.url).toBe(
      `${GARMIN_ACTIVITY_DETAILS_URL}?uploadStartTimeInSeconds=${NOW_SEC - 900}&uploadEndTimeInSeconds=${NOW_SEC - 300}`
    );
  });

  it('applies the stored privacy zones before insert: nothing within the zone reaches the store', async () => {
    const w = world();
    const zone = { ...HOME, radiusM: 500 };
    w.privacy.set(ANA, { zones: [zone], trimEndsM: 0 });
    // Out and back through the zone, and a second activity that never leaves it.
    const out = details(111, 3000).samples as Array<Record<string, number>>;
    const outAndBack = { ...details(111), samples: [...out, ...out.slice().reverse()] };
    w.garmin.set('tok-ana', { details: [outAndBack, details(112, 300)] });
    const report = await processNotification(notify({ activities: [{ userId: 'garmin-ana' }] }), w.deps);
    expect(report.inserted).toBe(1);
    const rows = w.upserts[0]!.rows;
    expect(rows.map((r) => r.external_activity_id)).toEqual(['garmin-111']);
    const centre: [number, number] = [zone.lng, zone.lat];
    const parts = decodeParts(rows[0]!.encoded_polyline);
    expect(parts.length).toBe(1);
    for (const part of parts) {
      for (let i = 0; i < part.length; i++) {
        expect(distanceMeters(part[i]!, centre)).toBeGreaterThan(500);
        if (i > 0) expect(pointToSegmentMeters(centre, part[i - 1]!, part[i]!)).toBeGreaterThan(499);
      }
    }
    expect(rows[0]!.bbox[0]).toBeGreaterThan(HOME.lng + 500 * M_LNG - 1e-6);
  });

  it('stores nothing when the privacy settings cannot be read', async () => {
    const w = world();
    w.privacy.set(ANA, new Error('supabase down'));
    const report = await processNotification(notify({ activities: [{ userId: 'garmin-ana' }] }), w.deps);
    expect(report).toMatchObject({ failed: 1, inserted: 0 });
    expect(w.upserts).toEqual([]);
  });

  it('dedupes by Garmin activity id across repeated and overlapping notifications', async () => {
    const w = world();
    w.garmin.set('tok-ana', { details: [details(111), details(112)] });
    const body = { activities: [{ userId: 'garmin-ana' }], activityDetails: [{ userId: 'garmin-ana' }] };
    expect(notify(body).sync).toHaveLength(1);
    await processNotification(notify(body), w.deps);
    await processNotification(notify(body), w.deps);
    w.garmin.set('tok-ana', { details: [details(112), details(113)] });
    await processNotification(notify(body), w.deps);
    expect([...w.stored.keys()].sort()).toEqual([
      `${ANA}|garmin_webhook|garmin-111`,
      `${ANA}|garmin_webhook|garmin-112`,
      `${ANA}|garmin_webhook|garmin-113`,
    ]);
  });

  it('does nothing for an account that is no longer Pro, or that is rate limited', async () => {
    const lapsed = world();
    lapsed.pro.delete(ANA);
    await processNotification(notify({ activities: [{ userId: 'garmin-ana' }] }), lapsed.deps);
    expect(lapsed.requests).toEqual([]);

    const limited = world();
    limited.limited.add('garmin-ana');
    await processNotification(notify({ activities: [{ userId: 'garmin-ana' }] }), limited.deps);
    expect(limited.requests).toEqual([]);
    expect(limited.upserts).toEqual([]);
  });

  it('falls back to the spare token on 401 and survives Garmin errors and oversized answers', async () => {
    const spare = world();
    spare.access.set(ANA, { kind: 'ok', tokens: { accessToken: 'tok-dead', spareAccessToken: 'tok-ana' } });
    const ok = await processNotification(notify({ activities: [{ userId: 'garmin-ana' }] }), spare.deps);
    expect(ok.inserted).toBe(1);
    expect(spare.requests.map((r) => r.token)).toEqual(['tok-dead', 'tok-ana']);

    const down = world();
    down.garmin.set('tok-ana', { status: 503 });
    expect(await processNotification(notify({ activities: [{ userId: 'garmin-ana' }] }), down.deps)).toMatchObject({
      failed: 1,
      inserted: 0,
    });

    const noTokens = world();
    noTokens.access.set(ANA, { kind: 'unavailable' });
    expect(await processNotification(notify({ activities: [{ userId: 'garmin-ana' }] }), noTokens.deps)).toMatchObject({
      failed: 1,
    });

    const huge = world();
    huge.deps.garminGet = async () =>
      new Response('[' + '0,'.repeat(13 * 1024 * 1024) + '0]', { headers: { 'content-type': 'application/json' } });
    expect(await processNotification(notify({ activities: [{ userId: 'garmin-ana' }] }), huge.deps)).toMatchObject({
      failed: 1,
      inserted: 0,
    });
    expect(huge.upserts).toEqual([]);
  });

  it('one user failing does not stop the others', async () => {
    const w = world();
    w.connections.set('garmin-ben', { userId: BEN, activitySyncEnabled: true });
    w.access.set(BEN, { kind: 'ok', tokens: { accessToken: 'tok-ben' } });
    w.deps.upsertTracks = async (userId, rows) => {
      if (userId === ANA) throw new Error('insert failed');
      w.upserts.push({ userId, rows });
    };
    w.garmin.set('tok-ben', { details: [details(900)] });
    const report = await processNotification(
      notify({ activities: [{ userId: 'garmin-ana' }, { userId: 'garmin-ben' }] }),
      w.deps
    );
    expect(report).toMatchObject({ failed: 1, inserted: 1 });
    expect(w.upserts.map((u) => u.userId)).toEqual([BEN]);
  });
});

describe('processNotification: deregistration and permission changes', () => {
  it('does not disconnect anyone on the word of an unsigned deregistration notice', async () => {
    const w = world();
    const report = await processNotification(notify({ deregistrations: [{ userId: 'garmin-ana' }] }), w.deps);
    expect(w.deleted).toEqual([]);
    expect(report.deregistered).toBe(0);
    expect(w.requests.map((r) => r.url)).toEqual([GARMIN_USER_ID_URL]);
  });

  it('removes the connection once Garmin itself rejects the token', async () => {
    const w = world();
    w.garmin.set('tok-ana', { userIdStatus: 401 });
    const report = await processNotification(notify({ deregistrations: [{ userId: 'garmin-ana' }] }), w.deps);
    expect(w.deleted).toEqual([ANA]);
    expect(report.deregistered).toBe(1);

    const dead = world();
    dead.access.set(ANA, { kind: 'dead' });
    await processNotification(notify({ deregistrations: [{ userId: 'garmin-ana' }] }), dead.deps);
    expect(dead.deleted).toEqual([ANA]);

    const unknown = world();
    await processNotification(notify({ deregistrations: [{ userId: 'garmin-stranger' }] }), unknown.deps);
    expect(unknown.deleted).toEqual([]);
    expect(unknown.requests).toEqual([]);
  });

  it('switches sync off only when Garmin confirms the activity permission is gone', async () => {
    const forged = world();
    await processNotification(
      notify({ userPermissionsChange: [{ userId: 'garmin-ana', permissions: [] }] }),
      forged.deps
    );
    expect(forged.syncChanges).toEqual([]);

    const revoked = world();
    revoked.garmin.set('tok-ana', { permissions: ['COURSE_IMPORT'] });
    const report = await processNotification(
      notify({ userPermissionsChange: [{ userId: 'garmin-ana', permissions: ['ACTIVITY_EXPORT'] }] }),
      revoked.deps
    );
    expect(revoked.syncChanges).toEqual([{ userId: ANA, enabled: false }]);
    expect(report.syncDisabled).toBe(1);

    const garminDown = world();
    garminDown.deps.garminGet = async () => new Response('x', { status: 500 });
    await processNotification(notify({ userPermissionsChange: [{ userId: 'garmin-ana' }] }), garminDown.deps);
    expect(garminDown.syncChanges).toEqual([]);
  });
});
