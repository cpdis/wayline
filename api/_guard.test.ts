import { afterEach, describe, expect, it } from 'vitest';
import {
  checkRateLimit,
  configureGuardPlatform,
  getClientIp,
  guardApiRequest,
  rateLimitSubject,
  isAllowedOrigin,
  type RateLimiterBinding,
} from './_guard.js';

function req(url: string, headers: Record<string, string> = {}): Request {
  return new Request(url, { method: 'POST', headers });
}

afterEach(() => configureGuardPlatform({}));

describe('isAllowedOrigin', () => {
  it('keeps the production, Vercel preview and localhost rules', () => {
    expect(isAllowedOrigin(req('https://wayline.run/api/route', { origin: 'https://wayline.run' }))).toBe(true);
    // A Vercel deployment may call itself, but a look-alike vercel.app name proves nothing.
    expect(
      isAllowedOrigin(req('https://wayline-git-x.vercel.app/api/route', { origin: 'https://wayline-git-x.vercel.app' }))
    ).toBe(true);
    expect(isAllowedOrigin(req('https://wayline.run/api/route', { origin: 'https://wayline-evil.vercel.app' }))).toBe(false);
    expect(isAllowedOrigin(req('http://localhost:5173/api/route', { origin: 'http://localhost:5173' }))).toBe(true);
    expect(isAllowedOrigin(req('https://wayline.run/api/route', { origin: 'https://evil.example' }))).toBe(false);
    expect(isAllowedOrigin(req('https://wayline.run/api/route', { referer: 'https://evil.example/x' }))).toBe(false);
    expect(isAllowedOrigin(req('https://wayline.run/api/route'))).toBe(true);
  });

  it('allows a workers.dev page to call the same Worker only', () => {
    const self = 'https://wayline.acct.workers.dev/api/route';
    expect(isAllowedOrigin(req(self, { origin: 'https://wayline.acct.workers.dev' }))).toBe(true);
    expect(isAllowedOrigin(req(self, { referer: 'https://wayline.acct.workers.dev/r/abc' }))).toBe(true);
    expect(
      isAllowedOrigin(
        req('https://abc123-wayline.acct.workers.dev/api/route', {
          origin: 'https://abc123-wayline.acct.workers.dev',
        })
      )
    ).toBe(true);
    // Someone else's Worker with a look-alike name
    expect(isAllowedOrigin(req(self, { origin: 'https://wayline.attacker.workers.dev' }))).toBe(false);
    // A workers.dev origin calling production is still foreign
    expect(
      isAllowedOrigin(req('https://wayline.run/api/route', { origin: 'https://wayline.acct.workers.dev' }))
    ).toBe(false);
    expect(isAllowedOrigin(req(self, { origin: 'http://wayline.acct.workers.dev' }))).toBe(false);
  });
});

describe('client IP and rate limiting', () => {
  it('only trusts the edge IP header once the platform declares it', () => {
    const r = req('https://wayline.run/api/route', {
      'cf-connecting-ip': '203.0.113.9',
      'x-forwarded-for': '198.51.100.1, 10.0.0.1',
    });
    expect(getClientIp(r)).toBe('198.51.100.1');
    configureGuardPlatform({ clientIpHeader: 'cf-connecting-ip' });
    expect(getClientIp(r)).toBe('203.0.113.9');
  });

  it('uses the distributed limiter matching the effective limit, keyed per endpoint and IP', async () => {
    const calls: Array<{ limit: number; key: string }> = [];
    const binding = (limit: number, success: boolean): RateLimiterBinding => ({
      limit: async ({ key }) => {
        calls.push({ limit, key });
        return { success };
      },
    });
    configureGuardPlatform({
      clientIpHeader: 'cf-connecting-ip',
      rateLimiters: { 90: binding(90, true), 20: binding(20, false) },
    });
    const browser = req('https://wayline.run/api/route', {
      origin: 'https://wayline.run',
      'cf-connecting-ip': '203.0.113.9',
    });
    expect(await checkRateLimit(browser, 'route', 90)).toEqual({ allowed: true, retryAfterSec: 0 });
    // No Origin/Referer: stricter 20/min cap applies
    const script = req('https://wayline.run/api/route', { 'cf-connecting-ip': '203.0.113.9' });
    expect(await checkRateLimit(script, 'route', 90)).toEqual({ allowed: false, retryAfterSec: 60 });
    expect(calls).toEqual([
      { limit: 90, key: 'route:203.0.113.9' },
      { limit: 20, key: 'route:203.0.113.9' },
    ]);
    const blocked = await guardApiRequest(script, 'route', 90);
    expect(blocked?.status).toBe(429);
    expect(blocked?.headers.get('Retry-After')).toBe('60');
  });

  it('falls back to the in-memory limiter when no binding matches or the binding throws', async () => {
    configureGuardPlatform({
      rateLimiters: {
        30: {
          limit: async () => {
            throw new Error('unavailable');
          },
        },
      },
    });
    const r = req('https://wayline.run/api/discover', {
      origin: 'https://wayline.run',
      'x-forwarded-for': '192.0.2.77',
    });
    for (let i = 0; i < 30; i++) {
      expect((await checkRateLimit(r, 'discover-fallback', 30)).allowed).toBe(true);
    }
    const denied = await checkRateLimit(r, 'discover-fallback', 30);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSec).toBeGreaterThan(0);
  });
});

describe('rateLimitSubject', () => {
  it('keys IPv4 by address and IPv6 by its /64', () => {
    expect(rateLimitSubject('203.0.113.9')).toBe('203.0.113.9');
    expect(rateLimitSubject('2001:db8:aa:bb:1:2:3:4')).toBe('2001:db8:aa:bb::/64');
    expect(rateLimitSubject('2001:0db8:00aa:00bb:ffff::1')).toBe('2001:db8:aa:bb::/64');
    expect(rateLimitSubject('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(rateLimitSubject('2001:db8::1')).toBe(rateLimitSubject('2001:db8::2'));
    expect(rateLimitSubject('unknown')).toBe('unknown');
  });
});
