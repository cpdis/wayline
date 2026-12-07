import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decryptCookiePayload,
  encryptCookiePayload,
  generatePkcePair,
  sanitizeReturnTo,
} from './_garminCrypto.js';

describe('garminCrypto helpers', () => {
  it('generates valid RFC 7636 PKCE verifier and S256 challenge', () => {
    const { verifier, challenge } = generatePkcePair();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier.length).toBeLessThanOrEqual(128);
    expect(verifier).toMatch(/^[A-Za-z0-9\-._~]+$/);
    const expected = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
    expect(challenge).toBe(expected);
  });

  it('encrypts, decrypts, and rejects tampered cookie payloads', () => {
    const secret = 'test-secret-key-material';
    const data = { accessToken: 'tok_123', refreshToken: 'ref_456', expiresAt: 9_999_999 };
    const sealed = encryptCookiePayload(data, secret);
    expect(sealed).not.toContain('tok_123');
    expect(decryptCookiePayload<typeof data>(sealed, secret)).toEqual(data);
    expect(decryptCookiePayload<typeof data>(sealed, 'wrong-secret')).toBeNull();
    const tampered = `${sealed.slice(0, -4)}AAAA`;
    expect(decryptCookiePayload<typeof data>(tampered, secret)).toBeNull();
  });

  it('blocks open redirects in sanitizeReturnTo', () => {
    expect(sanitizeReturnTo('/r/abcd-efgh-ijkl')).toBe('/r/abcd-efgh-ijkl');
    expect(sanitizeReturnTo('/r/test?foo=bar')).toBe('/r/test?foo=bar');
    expect(sanitizeReturnTo('//evil.example/phish')).toBe('/');
    expect(sanitizeReturnTo('https://evil.example/phish')).toBe('/');
    expect(sanitizeReturnTo('/\\evil.example')).toBe('/');
    expect(sanitizeReturnTo('')).toBe('/');
  });
});
