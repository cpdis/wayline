import { describe, expect, it } from 'vitest';
import type { Env } from '../env';
import { garminActivitySyncEnabled, handleHeatmapRequest } from './routes';

const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext;

/** An Env with nothing configured: any Supabase, Garmin or rate-limit use would throw. */
function bareEnv(extra: Partial<Env> = {}): Env {
  return { ...extra } as Env;
}

const call = (path: string, env: Env, init?: RequestInit) =>
  handleHeatmapRequest(new Request(`https://wayline.run${path}`, init), env, ctx);

describe('heatmap routes', () => {
  it('reads the flag strictly', () => {
    expect(garminActivitySyncEnabled({})).toBe(false);
    for (const off of ['', '0', 'false', 'no', 'off', ' ']) {
      expect(garminActivitySyncEnabled({ GARMIN_ACTIVITY_SYNC_ENABLED: off })).toBe(false);
    }
    for (const on of ['1', 'true', 'TRUE', ' 1 ']) {
      expect(garminActivitySyncEnabled({ GARMIN_ACTIVITY_SYNC_ENABLED: on })).toBe(true);
    }
  });

  it('answers 404 for every Garmin sync endpoint while the flag is off, touching nothing', async () => {
    for (const env of [bareEnv(), bareEnv({ GARMIN_ACTIVITY_SYNC_ENABLED: '0' })]) {
      for (const [path, method] of [
        ['/api/garmin/activity', 'POST'],
        ['/api/garmin/activity', 'GET'],
        ['/api/garmin/activity/', 'POST'],
        ['/api/heatmap/garmin-sync', 'GET'],
        ['/api/heatmap/garmin-sync', 'POST'],
      ] as const) {
        const res = await call(path, env, {
          method,
          body: method === 'POST' ? JSON.stringify({ activities: [{ userId: 'u1' }], enabled: true }) : undefined,
        });
        expect(res?.status).toBe(404);
        expect(await res?.json()).toEqual({ error: 'Not found' });
      }
    }
  });

  it('leaves other paths to the rest of the router, including the room router\'s prefix', async () => {
    for (const path of ['/api/garmin/webhook', '/api/garmin/status', '/api/rooms/abcd/heatmap', '/api/heatmap', '/api/rooms-heatmap']) {
      expect(await call(path, bareEnv())).toBeNull();
    }
  });

  it('requires sign-in for the crew heatmap', async () => {
    const res = await call('/api/rooms-heatmap/room-crew', bareEnv(), { headers: { Origin: 'https://wayline.run' } });
    expect(res?.status).toBe(401);
    const noOrigin = await call('/api/rooms-heatmap/room-crew', bareEnv(), { headers: { Origin: 'https://evil.example' } });
    expect(noOrigin?.status).toBe(403);
    const post = await call('/api/rooms-heatmap/room-crew', bareEnv(), { method: 'POST' });
    expect(post?.status).toBe(405);
  });
});
