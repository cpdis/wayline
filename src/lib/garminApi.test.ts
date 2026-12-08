import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getAccessToken = vi.fn<() => Promise<string | null>>();
vi.mock('./entitlements', () => ({ getAccessToken }));

const { disconnectGarminAccount, fetchGarminStatus, sendCourseToGarmin, startGarminConnect } =
  await import('./garminCourse');

const fetchMock = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();
const location = { href: '', pathname: '/r/abcd', search: '?x=1', origin: 'https://wayline.run' };

function headersOf(call: number): Headers {
  return new Headers(fetchMock.mock.calls[call]?.[1]?.headers);
}

beforeEach(() => {
  fetchMock.mockReset();
  getAccessToken.mockReset();
  location.href = '';
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('window', { location });
});

afterEach(() => vi.unstubAllGlobals());

describe('Garmin API calls', () => {
  it('send no Authorization header when signed out', async () => {
    getAccessToken.mockResolvedValue(null);
    fetchMock.mockImplementation(async () =>
      Response.json({ configured: true, connected: true, hasCourseImport: true })
    );
    expect(await fetchGarminStatus()).toEqual({
      configured: true,
      connected: true,
      hasCourseImport: true,
      expiresAt: undefined,
      syncedToAccount: false,
    });
    await disconnectGarminAccount();
    expect(headersOf(0).has('authorization')).toBe(false);
    expect(headersOf(1).has('authorization')).toBe(false);
  });

  it('send the Supabase JWT on status, send and disconnect when signed in', async () => {
    getAccessToken.mockResolvedValue('jwt-123');
    fetchMock.mockImplementation(async (input) =>
      String(input).endsWith('/status')
        ? Response.json({ configured: true, connected: true, hasCourseImport: true, syncedToAccount: true })
        : Response.json({ ok: true })
    );
    expect((await fetchGarminStatus()).syncedToAccount).toBe(true);
    await sendCourseToGarmin({ courseName: 'x' } as Parameters<typeof sendCourseToGarmin>[0]);
    await disconnectGarminAccount();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/garmin/status',
      '/api/garmin/send',
      '/api/garmin/disconnect',
    ]);
    for (let i = 0; i < 3; i++) expect(headersOf(i).get('authorization')).toBe('Bearer jwt-123');
    expect(headersOf(1).get('content-type')).toBe('application/json');
  });

  it('still works when the token cannot be read', async () => {
    getAccessToken.mockRejectedValue(new Error('storage unavailable'));
    fetchMock.mockImplementation(async () => Response.json({ configured: true }));
    expect((await fetchGarminStatus()).configured).toBe(true);
    expect(headersOf(0).has('authorization')).toBe(false);
  });
});

describe('startGarminConnect', () => {
  it('navigates straight to the plain link when signed out', async () => {
    getAccessToken.mockResolvedValue(null);
    await startGarminConnect();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(location.href).toBe('/api/garmin/auth?returnTo=%2Fr%2Fabcd%3Fx%3D1');
  });

  it('starts an account-bound flow when signed in', async () => {
    getAccessToken.mockResolvedValue('jwt-123');
    fetchMock.mockImplementation(async () =>
      Response.json({ url: 'https://connect.garmin.com/oauth2Confirm?state=abc' })
    );
    await startGarminConnect();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/garmin/auth');
    expect(init?.method).toBe('POST');
    expect(headersOf(0).get('authorization')).toBe('Bearer jwt-123');
    expect(JSON.parse(String(init?.body))).toEqual({ returnTo: '/r/abcd?x=1' });
    expect(location.href).toBe('https://connect.garmin.com/oauth2Confirm?state=abc');
  });

  it('falls back to the plain link when the bound start is unavailable or odd', async () => {
    getAccessToken.mockResolvedValue('jwt-123');
    const plain = '/api/garmin/auth?returnTo=%2Fr%2Fabcd%3Fx%3D1';

    fetchMock.mockImplementation(async () => Response.json({ error: 'Not found' }, { status: 404 }));
    await startGarminConnect();
    expect(location.href).toBe(plain);

    location.href = '';
    fetchMock.mockImplementation(async () => Response.json({ url: 'https://evil.example/' }));
    await startGarminConnect();
    expect(location.href).toBe(plain);

    location.href = '';
    fetchMock.mockRejectedValue(new Error('offline'));
    await startGarminConnect();
    expect(location.href).toBe(plain);
  });
});
