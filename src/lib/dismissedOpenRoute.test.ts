import { beforeEach, describe, expect, it } from 'vitest';

const store = new Map<string, string>();
Object.assign(globalThis, {
  sessionStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    clear: () => store.clear(),
  },
});

import { dismissOpenRoute, isDismissedOpenRoute, routeFingerprint } from './dismissedOpenRoute';

const fp = (waypointCount: number) =>
  routeFingerprint({ title: 'FCTC 10k', sport: 'run', waypointCount, distanceMeters: 10012.4 });

describe('dismissed open route', () => {
  beforeEach(() => sessionStorage.clear());

  it('stays dismissed while unchanged and clears on an edit', () => {
    expect(isDismissedOpenRoute('room', fp(12))).toBe(false);
    dismissOpenRoute('room', fp(12));
    expect(isDismissedOpenRoute('room', fp(12))).toBe(true);
    expect(isDismissedOpenRoute('room', fp(13))).toBe(false);
    expect(isDismissedOpenRoute('room', fp(12))).toBe(false);
  });
});
