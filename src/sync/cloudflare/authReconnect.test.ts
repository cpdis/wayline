import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuthReconnectGate } from './authReconnect';

/**
 * Drives the reconnect decision with the REAL entitlements store (src/lib/entitlements.ts), with
 * only Supabase auth and fetch replaced, to check that signing in or out mid-session reopens the
 * room socket exactly once and never loops.
 */

type Session = { access_token: string; user: { id: string } } | null;

const fake = vi.hoisted(() => {
  const state = { session: null as Session, listeners: [] as ((event: string, s: Session) => void)[] };
  return {
    state,
    client: {
      auth: {
        getSession: async () => ({ data: { session: state.session } }),
        onAuthStateChange: (cb: (event: string, s: Session) => void) => {
          state.listeners.push(cb);
          return { data: { subscription: { unsubscribe: () => {} } } };
        },
      },
    },
  };
});

vi.mock('../../lib/supabase', () => ({ supabase: fake.client, isSupabaseConfigured: true }));

const OFFER = { planCode: 'founding_999', priceUsd: 9.99, label: 'Founding Runner', interval: 'year' };
const USER: Session = { access_token: 'jwt-1', user: { id: 'user-1' } };

function emitAuth(event: string, session: Session) {
  fake.state.session = session;
  for (const listener of fake.state.listeners) listener(event, session);
}

/** /api/me/entitlements as the Worker answers it: 401 signed out, 200 with the plan signed in. */
function stubEntitlementsEndpoint() {
  const fetchMock = vi.fn(async (_url: string, init?: { headers?: Record<string, string> }) => {
    const signedIn = Boolean(init?.headers?.Authorization);
    const body = signedIn
      ? { isPro: true, planCode: 'founding_999', status: 'active', savedRouteLimit: null, activeOffer: OFFER }
      : { error: 'Sign in required', code: 'sign_in_required', activeOffer: OFFER };
    return {
      status: signedIn ? 200 : 401,
      headers: { get: () => 'application/json' },
      json: async () => body,
    };
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/**
 * A room session on the Cloudflare transport. The component's effect is evaluated on EVERY store
 * emission (more often than React would, which only re-runs it when its inputs change), so any
 * tendency to reconnect repeatedly would show up.
 */
async function openRoom(opts: { serverVerifies?: boolean; ticketed?: boolean } = {}) {
  const { serverVerifies = true, ticketed = true } = opts;
  vi.resetModules();
  const ent = await import('../../lib/entitlements');
  const gate = createAuthReconnectGate();
  // The ticket is requested with whatever Supabase session exists when the socket opens.
  const ticketFor = () => ({ ticketed, signedIn: ticketed && serverVerifies && fake.state.session !== null });
  let ticket = ticketFor();
  let reconnects = 0;
  const evaluate = () => {
    const s = ent.getBillingState();
    const reconnect = gate({
      authLoading: s.loading,
      signedIn: s.signedIn,
      synced: true,
      ticketed: ticket.ticketed,
      ticketSignedIn: ticket.signedIn,
    });
    if (reconnect) {
      reconnects += 1;
      ticket = ticketFor();
    }
  };
  ent.subscribeBilling(evaluate);
  evaluate();
  /** Lets the deferred refresh run and finish, then re-evaluates a few extra times. */
  const settle = async () => {
    await vi.advanceTimersByTimeAsync(5);
    await ent.refreshEntitlements();
    for (let i = 0; i < 3; i++) evaluate();
  };
  return { ent, settle, reconnects: () => reconnects, ticket: () => ticket };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  fake.state.session = null;
  fake.state.listeners = [];
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: vi.fn() });
  stubEntitlementsEndpoint();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('room reconnect on sign-in / sign-out (real entitlements store)', () => {
  it('signing in reconnects once, signing out reconnects once, token refreshes and focus do nothing', async () => {
    const room = await openRoom();
    emitAuth('INITIAL_SESSION', null);
    await room.settle();
    expect(room.ent.getBillingState()).toMatchObject({ loading: false, signedIn: false, billingAvailable: true });
    expect(room.reconnects()).toBe(0);

    emitAuth('SIGNED_IN', USER);
    // While the plan loads nothing happens (the store reports loading, never the old account's plan).
    expect(room.ent.getBillingState().loading).toBe(true);
    await room.settle();
    expect(room.ent.getBillingState()).toMatchObject({ signedIn: true, isPro: true });
    expect(room.reconnects()).toBe(1);
    expect(room.ticket().signedIn).toBe(true);

    emitAuth('TOKEN_REFRESHED', { ...USER!, access_token: 'jwt-2' });
    await room.settle();
    await room.ent.refreshEntitlements({ fresh: true });
    await room.settle();
    expect(room.reconnects()).toBe(1);

    emitAuth('SIGNED_OUT', null);
    await room.settle();
    expect(room.ent.getBillingState()).toMatchObject({ signedIn: false, isPro: false });
    expect(room.reconnects()).toBe(2);
    expect(room.ticket().signedIn).toBe(false);

    await room.settle();
    expect(room.reconnects()).toBe(2);
  });

  it('a page opened signed in does not reconnect at all', async () => {
    fake.state.session = USER;
    const room = await openRoom();
    emitAuth('INITIAL_SESSION', USER);
    await room.settle();
    expect(room.ent.getBillingState()).toMatchObject({ loading: false, signedIn: true });
    expect(room.reconnects()).toBe(0);
  });

  it('never loops when the server will not verify the user: one attempt, then it settles', async () => {
    const room = await openRoom({ serverVerifies: false });
    emitAuth('INITIAL_SESSION', null);
    await room.settle();
    emitAuth('SIGNED_IN', USER);
    await room.settle();
    expect(room.reconnects()).toBe(1);
    expect(room.ticket().signedIn).toBe(false);
    for (let i = 0; i < 5; i++) {
      await room.ent.refreshEntitlements({ fresh: true });
      await room.settle();
    }
    expect(room.reconnects()).toBe(1);
    // Signing out leaves an anonymous socket that already matches: nothing to do.
    emitAuth('SIGNED_OUT', null);
    await room.settle();
    expect(room.reconnects()).toBe(1);
  });

  it('a server without tickets (local dev) never reconnects', async () => {
    const room = await openRoom({ ticketed: false });
    emitAuth('INITIAL_SESSION', null);
    await room.settle();
    emitAuth('SIGNED_IN', USER);
    await room.settle();
    emitAuth('SIGNED_OUT', null);
    await room.settle();
    expect(room.reconnects()).toBe(0);
  });

  it('nothing happens while the room is still connecting, then exactly once when it has synced', () => {
    const gate = createAuthReconnectGate();
    const base = { authLoading: false, signedIn: true, ticketed: true, ticketSignedIn: false };
    expect(gate({ ...base, synced: false })).toBe(false);
    expect(gate({ ...base, authLoading: true, synced: true })).toBe(false);
    expect(gate({ ...base, synced: true })).toBe(true);
    expect(gate({ ...base, synced: true })).toBe(false);
  });
});

describe('transports without access control', () => {
  it('only the Cloudflare adapter reconnects on auth changes', () => {
    // The reconnect lives in CloudflareBridge alone; the Liveblocks and Local adapters do not read
    // the entitlements store at all, so a sign-in there changes nothing about the connection.
    const sources = import.meta.glob<string>('../*Adapter.tsx', { query: '?raw', import: 'default', eager: true });
    expect(sources['../CloudflareAdapter.tsx']).toContain('createAuthReconnectGate');
    for (const name of ['../LiveblocksAdapter.tsx', '../LocalAdapter.tsx']) {
      expect(sources[name]).toBeTypeOf('string');
      expect(sources[name]).not.toMatch(/entitlements|useEntitlements|authReconnect/);
    }
  });
});
