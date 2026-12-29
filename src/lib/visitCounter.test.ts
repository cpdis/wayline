import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  countFirstRoute,
  countNewAccount,
  countSecondPerson,
  countVisit,
  isFirstSignIn,
  stopCountingThisBrowser,
} from './visitCounter';

const arrived = { sharedRoute: false, signInReturn: false };
const store = () => {
  const map = new Map<string, string>();
  return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
};
const page = { location: { search: '' }, sessionStorage: store(), localStorage: store() };
const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 204 }));
const sent = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body as string) as unknown);
const newTab = (search: string) => {
  page.location.search = search;
  page.sessionStorage = store();
};

beforeEach(() => {
  newTab('?ref=1a');
  page.localStorage = store();
  doc.visibilityState = 'visible';
  fetchMock.mockClear();
  vi.stubGlobal('window', page);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('VITE_SYNC_TRANSPORT', 'cloudflare');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('visit counter', () => {
  it('counts a visit once per tab, reloads included', () => {
    countVisit(arrived);
    countVisit(arrived);
    expect(sent()).toEqual([{ step: 'visit', ref: '1a' }]);
    newTab('');
    countVisit(arrived);
    expect(sent()[1]).toEqual({ step: 'visit', ref: '' });
  });

  it('keeps the code when the address drops it', () => {
    countVisit(arrived);
    page.location.search = '';
    countFirstRoute();
    expect(sent()[1]).toEqual({ step: 'route', ref: '1a' });
  });

  it('does not count a friend following a route link, or the way back from the sign-in email', () => {
    countVisit({ ...arrived, sharedRoute: true });
    newTab('?ref=1a');
    countVisit({ ...arrived, signInReturn: true });
    expect(sent()).toEqual([]);
    countSecondPerson('abcd-efgh-jkmn');
    expect(sent()).toEqual([{ step: 'second_person', ref: '1a', roomId: 'abcd-efgh-jkmn' }]);
  });

  it('waits until a background tab is looked at', () => {
    doc.visibilityState = 'hidden';
    countVisit(arrived);
    expect(sent()).toEqual([]);
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(sent()).toHaveLength(1);
  });

  it('counts the first route once per browser', () => {
    countFirstRoute();
    newTab('?ref=2');
    countFirstRoute();
    expect(sent()).toHaveLength(1);
  });

  it('counts an account on its first sign-in only', () => {
    const user = { email_confirmed_at: '2027-01-20T05:00:00Z', last_sign_in_at: '2027-01-20T05:00:00.3Z' };
    expect(isFirstSignIn({ ...user, last_sign_in_at: '2027-01-22T05:00:00Z' })).toBe(false);
    expect(isFirstSignIn({})).toBe(false);
    countNewAccount(user);
    countNewAccount(user);
    expect(sent()).toEqual([{ step: 'account', ref: '1a' }]);
  });

  it('sends nothing from the owner’s browser, without storage, or off Cloudflare', () => {
    stopCountingThisBrowser();
    countVisit(arrived);
    countFirstRoute();
    countSecondPerson('abcd-efgh-jkmn');
    page.localStorage = store();
    const refuse = () => {
      throw new Error('denied');
    };
    page.sessionStorage = { getItem: refuse, setItem: refuse };
    countVisit(arrived);
    newTab('');
    vi.stubEnv('VITE_SYNC_TRANSPORT', '');
    countVisit(arrived);
    expect(sent()).toEqual([]);
  });

  it('ignores a failed request', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    expect(() => countVisit(arrived)).not.toThrow();
    await Promise.resolve();
  });
});
