import { beforeEach, describe, expect, it } from 'vitest';
import { clearCrewCache, CREW_CACHE_TTL_MS, crewHeatmap, sanitizeCrewPayload, type CrewDeps } from './crew';

const USER = '00000000-0000-4000-8000-00000000a001';

function deps(overrides: Partial<CrewDeps> = {}): CrewDeps & { aggregated: number; clock: { now: number } } {
  const clock = { now: 1_000_000 };
  const state = {
    aggregated: 0,
    clock,
    isSharer: async () => true,
    hasOwnTracks: async () => true,
    isInRoom: async () => true,
    aggregate: async () => {
      state.aggregated += 1;
      return { sharers: 3, contributors: 3, truncated: false, tracks: [{ s: 'run', p: '_p~iF~ps|U_ulLnnqC' }] };
    },
    now: () => clock.now,
    ...overrides,
  };
  return state;
}

beforeEach(() => clearCrewCache());

describe('sanitizeCrewPayload', () => {
  it('keeps only sport and geometry, whatever else the database returns', () => {
    const payload = sanitizeCrewPayload({
      sharers: 2,
      contributors: 2,
      truncated: false,
      owner: USER,
      tracks: [
        { s: 'run', p: '_p~iF~ps|U', user_id: USER, started_at: '2026-01-01', id: 'row-1' },
        { s: 'bike', p: 'abc;def' },
        { s: 'swim', p: 'abc' },
        { s: 'run', p: '' },
        { s: 'run', p: 'has space' },
        { s: 'run', p: 42 },
        { s: 'run', p: '<script>' },
        null,
        'x',
      ],
    });
    expect(payload).toEqual({
      sharers: 2,
      contributors: 2,
      truncated: false,
      tracks: [
        { s: 'run', p: '_p~iF~ps|U' },
        { s: 'bike', p: 'abc;def' },
      ],
    });
    expect(JSON.stringify(payload)).not.toContain(USER);
    expect(JSON.stringify(payload)).not.toContain('2026');
  });

  it('enforces the response caps itself and reports truncation', () => {
    const many = { sharers: 1, contributors: 1, truncated: false, tracks: Array.from({ length: 3500 }, () => ({ s: 'run', p: 'abcd' })) };
    const capped = sanitizeCrewPayload(many);
    expect(capped.tracks).toHaveLength(3000);
    expect(capped.truncated).toBe(true);

    const big = 'a'.repeat(60_000);
    const heavy = sanitizeCrewPayload({ sharers: 1, contributors: 1, tracks: Array.from({ length: 100 }, () => ({ s: 'run', p: big })) });
    expect(heavy.tracks.length).toBe(53);
    expect(heavy.truncated).toBe(true);
    expect(sanitizeCrewPayload({ tracks: [{ s: 'run', p: 'a'.repeat(70_000) }] }).tracks).toEqual([]);
  });

  it('turns garbage into an empty payload', () => {
    const empty = { sharers: 0, contributors: 0, truncated: false, tracks: [] };
    for (const junk of [null, undefined, 'x', 7, [], { tracks: 'nope', sharers: -4, contributors: Number.NaN }]) {
      expect(sanitizeCrewPayload(junk)).toEqual(empty);
    }
  });
});

describe('crewHeatmap', () => {
  it('serves the merged tracks to a member of the share set', async () => {
    const result = await crewHeatmap('room-crew', USER, deps());
    expect(result).toEqual({
      status: 200,
      payload: { sharers: 3, contributors: 3, truncated: false, tracks: [{ s: 'run', p: '_p~iF~ps|U_ulLnnqC' }] },
    });
  });

  it('refuses someone who knows the room id but does not share there, without aggregating', async () => {
    const d = deps({ isSharer: async () => false });
    const result = await crewHeatmap('room-crew', USER, d);
    expect(result).toMatchObject({ status: 403, code: 'not_sharing' });
    expect(d.aggregated).toBe(0);
  });

  it('refuses a sharer with no tracks of their own, without aggregating', async () => {
    const d = deps({ hasOwnTracks: async () => false });
    expect(await crewHeatmap('room-crew', USER, d)).toMatchObject({ status: 403, code: 'not_sharing' });
    expect(d.aggregated).toBe(0);
  });

  it('refuses a sharer who is not in the room right now, without aggregating', async () => {
    const d = deps({ isInRoom: async () => false });
    expect(await crewHeatmap('room-crew', USER, d)).toMatchObject({ status: 403, code: 'not_in_room' });
    expect(d.aggregated).toBe(0);
  });

  it('rejects malformed room ids before touching the database', async () => {
    let asked = 0;
    const d = deps({
      isSharer: async () => {
        asked += 1;
        return true;
      },
    });
    for (const bad of ['', 'abc', 'room id', 'room&user_id=eq.x', '../x', 'a'.repeat(65)]) {
      expect(await crewHeatmap(bad, USER, d)).toMatchObject({ status: 400 });
    }
    expect(asked).toBe(0);
  });

  it('caches the aggregation per room briefly, but checks membership every time', async () => {
    const d = deps();
    let sharer = true;
    d.isSharer = async () => sharer;
    await crewHeatmap('room-crew', USER, d);
    await crewHeatmap('room-crew', USER, d);
    await crewHeatmap('room-two', USER, d);
    expect(d.aggregated).toBe(2);

    // Someone who stops sharing is locked out at once, cache or not.
    sharer = false;
    expect(await crewHeatmap('room-crew', USER, d)).toMatchObject({ status: 403 });
    sharer = true;

    d.clock.now += CREW_CACHE_TTL_MS + 1;
    await crewHeatmap('room-crew', USER, d);
    expect(d.aggregated).toBe(3);
  });

  it('answers 503 when the database is unreachable and caches nothing', async () => {
    const down = deps({
      aggregate: async () => {
        throw new Error('boom');
      },
    });
    expect(await crewHeatmap('room-crew', USER, down)).toMatchObject({ status: 503 });
    const membershipDown = deps({
      isSharer: async () => {
        throw new Error('boom');
      },
    });
    expect(await crewHeatmap('room-crew', USER, membershipDown)).toMatchObject({ status: 503 });
    const up = deps();
    expect(await crewHeatmap('room-crew', USER, up)).toMatchObject({ status: 200 });
    expect(up.aggregated).toBe(1);
  });
});
