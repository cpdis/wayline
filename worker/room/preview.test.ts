import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../api/_previewStore.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/_previewStore.js')>();
  return { ...actual, upsertRoutePreview: vi.fn(async () => true) };
});

import { upsertRoutePreview } from '../../api/_previewStore.js';
import type { Env } from '../env';
import type { RoomLockState } from './accessPolicy';
import type { RoomIdentity } from './identity';
import { handlePreviewWrite } from './preview';
import type { RoomAccessProbe } from './routes';

const ROOM = 'room-abcd';
const OWNER = '3f0c9a52-7d1e-4b7a-9d55-0c1f6f1f2a10';
const TOKEN = 'a'.repeat(43);

function harness(probe: Omit<Partial<RoomAccessProbe>, 'state'> & { state?: Partial<RoomLockState> }, secret = 'secret') {
  const state: RoomLockState = { ownerUserId: null, locked: false, hasEditToken: false, editTokenGen: 0, ...probe.state };
  const seen: Record<string, unknown>[] = [];
  const room = {
    fetch: async (request: Request) => {
      const body = (await request.json()) as Record<string, unknown>;
      seen.push(body);
      const tokenGen = body.editToken === TOKEN && state.hasEditToken ? state.editTokenGen : null;
      return Response.json({ initialized: probe.initialized ?? true, state, tokenGen });
    },
  };
  const env = {
    ROOM_TICKET_SECRET: secret,
    ROUTE_ROOMS: { idFromName: (n: string) => n, get: () => room },
  } as unknown as Env;
  const identity: RoomIdentity = {
    getUser: async (req) => (req.headers.get('authorization') === 'Bearer owner' ? { userId: OWNER } : null),
    isPro: async () => false,
  };
  let ip = 0;
  const post = (body: Record<string, unknown>, as?: string) =>
    handlePreviewWrite(
      new Request('https://wayline.run/api/preview', {
        method: 'POST',
        headers: {
          origin: 'https://wayline.run',
          'content-type': 'application/json',
          'x-forwarded-for': `10.9.0.${++ip}`,
          ...(as ? { authorization: `Bearer ${as}` } : {}),
        },
        body: JSON.stringify({ roomId: ROOM, title: 'Loop', encodedPath: 'abc', ...body }),
      }),
      env,
      identity
    );
  return { post, seen };
}

describe('POST /api/preview authorization', () => {
  beforeEach(() => vi.mocked(upsertRoutePreview).mockClear());

  it('lets anyone write the preview of an unlocked room', async () => {
    const res = await harness({}).post({});
    expect(res.status).toBe(200);
    expect(upsertRoutePreview).toHaveBeenCalledOnce();
  });

  it('refuses a room that was never opened', async () => {
    const res = await harness({ initialized: false }).post({});
    expect(res.status).toBe(404);
    expect(upsertRoutePreview).not.toHaveBeenCalled();
  });

  it('refuses a view-only caller of a locked room', async () => {
    const h = harness({ state: { locked: true, ownerUserId: OWNER } });
    expect((await h.post({})).status).toBe(403);
    expect((await h.post({ editToken: 'b'.repeat(43) })).status).toBe(403);
    expect(upsertRoutePreview).not.toHaveBeenCalled();
  });

  it('accepts the owner and a holder of the current invite in a locked room', async () => {
    const h = harness({ state: { locked: true, ownerUserId: OWNER, hasEditToken: true, editTokenGen: 3 } });
    expect((await h.post({}, 'owner')).status).toBe(200);
    expect((await h.post({ editToken: TOKEN })).status).toBe(200);
    expect(upsertRoutePreview).toHaveBeenCalledTimes(2);
  });

  it('does not store the edit token in the preview', async () => {
    const h = harness({ state: { locked: true, ownerUserId: OWNER, hasEditToken: true, editTokenGen: 1 } });
    await h.post({ editToken: TOKEN });
    expect(JSON.stringify(vi.mocked(upsertRoutePreview).mock.calls[0]?.[0])).not.toContain(TOKEN);
  });
});
