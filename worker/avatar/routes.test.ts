import { describe, expect, it } from 'vitest';
import { AVATAR_MAX_BYTES, isAvatarRef } from '../../shared/avatar';
import { jpegHeader } from '../../shared/avatarTestKit';
import type { Env } from '../env';
import { avatarOwnerId, handleAvatarRequest, type AvatarDeps } from './routes';

const ORIGIN = 'https://wayline.run';
const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';

interface Stored {
  bytes: Uint8Array;
  httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>;
  etag: string;
}

/** The slice of R2 the routes use, in memory. */
function fakeBucket() {
  const objects = new Map<string, Stored>();
  let writes = 0;
  const meta = (key: string, o: Stored) => ({
    key,
    size: o.bytes.byteLength,
    httpEtag: `"${o.etag}"`,
    httpMetadata: o.httpMetadata,
    customMetadata: o.customMetadata,
  });
  const bucket = {
    async head(key: string) {
      const o = objects.get(key);
      return o ? meta(key, o) : null;
    },
    async get(key: string, options?: { onlyIf?: Headers }) {
      const o = objects.get(key);
      if (!o) return null;
      if (options?.onlyIf?.get('if-none-match') === `"${o.etag}"`) return meta(key, o);
      return { ...meta(key, o), body: new Blob([o.bytes]).stream() };
    },
    async put(key: string, value: Uint8Array, options?: Pick<Stored, 'httpMetadata' | 'customMetadata'>) {
      writes += 1;
      objects.set(key, { bytes: value, ...options, etag: `etag-${writes}` });
      return null;
    },
    async delete(key: string) {
      objects.delete(key);
    },
  };
  return { bucket: bucket as unknown as R2Bucket, objects };
}

/** Signs in whoever the `x-test-user` header names. */
const deps: AvatarDeps = {
  getUser: async (request) => {
    const userId = request.headers.get('x-test-user');
    return userId ? { userId } : null;
  },
};

let nextIp = 1;
function call(
  env: Env,
  method: string,
  path: string,
  init: { user?: string; body?: Uint8Array; headers?: Record<string, string> } = {}
): Promise<Response | null> {
  const headers = new Headers({
    Origin: ORIGIN,
    // A fresh address per call, so the per-IP limiter never trips across tests.
    'x-forwarded-for': `10.0.${Math.floor(nextIp / 250)}.${nextIp++ % 250}`,
    ...init.headers,
  });
  if (init.user) headers.set('x-test-user', init.user);
  return handleAvatarRequest(new Request(`${ORIGIN}${path}`, { method, headers, body: init.body }), env, deps);
}

function setup() {
  const { bucket, objects } = fakeBucket();
  return { env: { AVATARS: bucket } as unknown as Env, objects };
}

async function upload(env: Env, user: string, body: Uint8Array): Promise<string> {
  const res = await call(env, 'PUT', '/api/avatar', { user, body });
  expect(res?.status).toBe(200);
  const { avatar } = (await res!.json()) as { avatar: string };
  expect(isAvatarRef(avatar)).toBe(true);
  return avatar;
}

/** A JPEG header padded with image-data bytes up to `size`. */
function jpegOfSize(size: number, width = 256, height = 256): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(jpegHeader(width, height));
  return bytes;
}

describe('avatar routes', () => {
  it('leaves other paths alone and answers 503 without the bucket', async () => {
    const { env } = setup();
    expect(await call(env, 'GET', '/api/avatars')).toBeNull();
    expect(await call(env, 'GET', '/api/route')).toBeNull();

    const res = await call({} as Env, 'GET', '/api/avatar', { user: USER_A });
    expect(res?.status).toBe(503);
    expect(await res!.json()).toMatchObject({ code: 'avatars_unconfigured' });
  });

  it('requires sign-in to read, write or remove your own photo', async () => {
    const { env, objects } = setup();
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const res = await call(env, method, '/api/avatar', method === 'PUT' ? { body: jpegHeader(256, 256) } : {});
      expect(res?.status).toBe(401);
      expect(await res!.json()).toMatchObject({ code: 'sign_in_required' });
    }
    expect(objects.size).toBe(0);
    expect((await call(env, 'POST', '/api/avatar', { user: USER_A }))?.status).toBe(405);
  });

  it('stores a photo, reports it, and serves it publicly, revalidated on every use', async () => {
    const { env } = setup();
    expect(await (await call(env, 'GET', '/api/avatar', { user: USER_A }))!.json()).toEqual({ avatar: null });

    const image = jpegOfSize(2048);
    const ref = await upload(env, USER_A, image);
    expect(await (await call(env, 'GET', '/api/avatar', { user: USER_A }))!.json()).toEqual({ avatar: ref });

    // No sign-in on the read: room guests see it too.
    const res = await call(env, 'GET', `/api/avatar/${ref}`);
    expect(res?.status).toBe(200);
    expect(res!.headers.get('content-type')).toBe('image/jpeg');
    expect(res!.headers.get('cache-control')).toBe('private, no-cache');
    expect(res!.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(new Uint8Array(await res!.arrayBuffer())).toEqual(image);

    const etag = res!.headers.get('etag')!;
    const again = await call(env, 'GET', `/api/avatar/${ref}`, { headers: { 'If-None-Match': etag } });
    expect(again?.status).toBe(304);
    expect(again!.headers.get('cache-control')).toBe('private, no-cache');
    expect(await again!.text()).toBe('');

    // After removal, a browser revalidating its cached copy gets a 404, not a 304.
    await call(env, 'DELETE', '/api/avatar', { user: USER_A });
    const gone = await call(env, 'GET', `/api/avatar/${ref}`, { headers: { 'If-None-Match': etag } });
    expect(gone?.status).toBe(404);
    expect(gone!.headers.get('cache-control')).toBe('no-store');
  });

  it('keeps one photo per account and retires the old ref on replace', async () => {
    const { env, objects } = setup();
    const first = await upload(env, USER_A, jpegOfSize(1024));
    const second = await upload(env, USER_A, jpegOfSize(1500));
    expect(second).not.toBe(first);
    expect(second.split('/')[0]).toBe(first.split('/')[0]);
    expect(objects.size).toBe(1);

    expect((await call(env, 'GET', `/api/avatar/${first}`))?.status).toBe(404);
    expect((await call(env, 'GET', `/api/avatar/${second}`))?.status).toBe(200);
    // The same bytes again give the same ref.
    expect(await upload(env, USER_A, jpegOfSize(1500))).toBe(second);
  });

  it('keeps accounts apart and does not put the account id in the ref', async () => {
    const { env, objects } = setup();
    const a = await upload(env, USER_A, jpegOfSize(1024));
    const b = await upload(env, USER_B, jpegOfSize(1024));
    expect(objects.size).toBe(2);
    expect(a.split('/')[0]).not.toBe(b.split('/')[0]);
    expect(a).not.toContain(USER_A.replaceAll('-', '').slice(0, 12));
    expect(await avatarOwnerId(USER_A.toUpperCase())).toBe(await avatarOwnerId(USER_A));

    const res = await call(env, 'DELETE', '/api/avatar', { user: USER_A });
    expect(await res!.json()).toEqual({ avatar: null });
    expect((await call(env, 'GET', `/api/avatar/${a}`))?.status).toBe(404);
    expect((await call(env, 'GET', `/api/avatar/${b}`))?.status).toBe(200);
    expect(await (await call(env, 'GET', '/api/avatar', { user: USER_A }))!.json()).toEqual({ avatar: null });
  });

  it('rejects what is not a small JPEG, whatever the Content-Type claims', async () => {
    const { env, objects } = setup();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    for (const body of [png, svg, new Uint8Array(0)]) {
      const res = await call(env, 'PUT', '/api/avatar', {
        user: USER_A,
        body,
        headers: { 'Content-Type': 'image/jpeg' },
      });
      expect(res?.status).toBe(415);
      expect(await res!.json()).toMatchObject({ code: 'unsupported_image' });
    }

    const tooManyBytes = await call(env, 'PUT', '/api/avatar', { user: USER_A, body: jpegOfSize(AVATAR_MAX_BYTES + 1) });
    expect(tooManyBytes?.status).toBe(413);
    expect(await tooManyBytes!.json()).toMatchObject({ code: 'too_large' });

    // A few bytes that declare a canvas big enough to hurt every browser that decodes it.
    const tooManyPixels = await call(env, 'PUT', '/api/avatar', { user: USER_A, body: jpegOfSize(900, 60000, 60000) });
    expect(tooManyPixels?.status).toBe(413);
    expect(await tooManyPixels!.json()).toMatchObject({ code: 'too_many_pixels' });

    expect(objects.size).toBe(0);
    expect((await call(env, 'PUT', '/api/avatar', { user: USER_A, body: jpegOfSize(AVATAR_MAX_BYTES) }))?.status).toBe(200);
  });

  it('answers 404 for refs that are malformed or unknown, and only GET reads', async () => {
    const { env } = setup();
    const ref = await upload(env, USER_A, jpegOfSize(1024));
    const [owner, version] = ref.split('/') as [string, string];
    for (const path of [
      `/api/avatar/${owner}`,
      `/api/avatar/${owner}/${version}/extra`,
      `/api/avatar/${owner.toUpperCase()}/${version}`,
      `/api/avatar/${owner}/${'0'.repeat(16)}`,
      `/api/avatar/${'f'.repeat(32)}/${version}`,
      `/api/avatar/..%2F${owner}/${version}`,
    ]) {
      expect((await call(env, 'GET', path))?.status, path).toBe(404);
    }
    expect((await call(env, 'DELETE', `/api/avatar/${ref}`, { user: USER_A }))?.status).toBe(405);
  });

  it('refuses other sites and rate-limits uploads per address', async () => {
    const { env } = setup();
    const foreign = await call(env, 'PUT', '/api/avatar', {
      user: USER_A,
      body: jpegOfSize(1024),
      headers: { Origin: 'https://evil.example' },
    });
    expect(foreign?.status).toBe(403);

    const statuses: number[] = [];
    for (let i = 0; i < 22; i++) {
      const res = await call(env, 'PUT', '/api/avatar', {
        user: USER_A,
        body: jpegOfSize(1024),
        headers: { 'x-forwarded-for': '203.0.113.7' },
      });
      statuses.push(res!.status);
    }
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(20)).toEqual([429, 429]);
  });
});
