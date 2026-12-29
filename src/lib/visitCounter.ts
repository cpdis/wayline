/**
 * The visit counter, browser side (worker/visits). Each step is sent at most once and carries only
 * the campaign code from the address (`?ref=1a`), never who or where. The code and "already
 * counted" marks stay in this browser so a reload is not a second visit. Every failure is silent.
 */
import type { VisitStep } from '../../shared/visits';

/** For this tab: the code it arrived with, and whether its visit was counted. */
const TAB_REF = 'wayline:visit_ref';
const TAB_VISITED = 'wayline:visit_counted';
/** For this browser: one mark per step that can only happen once, and the owner's opt-out. */
const DONE_PREFIX = 'wayline:counted:';
const UNCOUNTED = 'wayline:uncounted';

type Store = Pick<Storage, 'getItem' | 'setItem'>;

function read(store: () => Store, key: string): string | null {
  try {
    return store().getItem(key);
  } catch {
    return null;
  }
}

/** False when the browser refuses storage; the caller then does not count rather than repeat. */
function write(store: () => Store, key: string, value: string): boolean {
  try {
    store().setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

const tab = () => window.sessionStorage;
const browser = () => window.localStorage;

/** The tab's code: the address wins, then what the tab arrived with. */
export function currentRef(): string {
  const fromUrl = new URLSearchParams(window.location.search).get('ref')?.trim().slice(0, 40);
  if (fromUrl) {
    write(tab, TAB_REF, fromUrl);
    return fromUrl;
  }
  return read(tab, TAB_REF) ?? '';
}

function send(step: VisitStep, extra: { roomId?: string } = {}): void {
  try {
    void fetch('/api/count', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ step, ref: currentRef(), ...extra }),
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    // Counting never gets in the way.
  }
}

function enabled(): boolean {
  return import.meta.env.VITE_SYNC_TRANSPORT === 'cloudflare' && read(browser, UNCOUNTED) === null;
}

/** The owner's browser, marked when it opens the numbers, is left out of them from then on. */
export function stopCountingThisBrowser(): void {
  write(browser, UNCOUNTED, '1');
}

/** Sends a step that a browser can only do once. */
function sendOnce(step: 'route' | 'account'): void {
  if (!enabled() || read(browser, DONE_PREFIX + step) !== null) return;
  if (write(browser, DONE_PREFIX + step, '1')) send(step);
}

export interface Arrival {
  /** The address names a route this browser has neither made nor opened before. */
  sharedRoute: boolean;
  /** Back from the sign-in email: the visit was counted in the tab that asked for it. */
  signInReturn: boolean;
}

/**
 * Counts this tab's visit, once it is on screen. Someone following a link to another person's
 * route is not a visit from the campaign; they count as that route's second person instead.
 */
export function countVisit(arrival: Arrival): void {
  currentRef();
  if (!enabled() || read(tab, TAB_VISITED) !== null) return;
  if (!write(tab, TAB_VISITED, '1')) return;
  if (arrival.sharedRoute || arrival.signInReturn) return;
  if (document.visibilityState === 'visible') {
    send('visit');
    return;
  }
  const onVisible = () => {
    if (document.visibilityState !== 'visible') return;
    document.removeEventListener('visibilitychange', onVisible);
    send('visit');
  };
  document.addEventListener('visibilitychange', onVisible);
}

/** This browser's first drawn route (two points or more, in a route it started). */
export function countFirstRoute(): void {
  sendOnce('route');
}

/** The Worker adds this once per route, however many people open it. */
export function countSecondPerson(roomId: string): void {
  if (enabled()) send('second_person', { roomId });
}

interface SignedInUser {
  email_confirmed_at?: string;
  last_sign_in_at?: string;
}

/** A first sign-in confirms the email and signs in at the same moment; later ones only sign in. */
export function isFirstSignIn(user: SignedInUser): boolean {
  const confirmed = Date.parse(user.email_confirmed_at ?? '');
  const signedIn = Date.parse(user.last_sign_in_at ?? '');
  return Math.abs(signedIn - confirmed) < 60_000;
}

export function countNewAccount(user: SignedInUser): void {
  if (isFirstSignIn(user)) sendOnce('account');
}
