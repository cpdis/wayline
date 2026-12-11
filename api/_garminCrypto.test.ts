import nodeCrypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decryptCookiePayload,
  encryptCookiePayload,
  generateOAuthState,
  generatePkcePair,
  openAccountTokens,
  pkceChallengeFor,
  sanitizeReturnTo,
  sealAccountTokens,
  timingSafeStringEqual,
} from './_garminCrypto.js';

/**
 * Reference copy of the original node:crypto cookie format (Vercel, pre-Web-Crypto):
 * HKDF-SHA256(secret, salt 'wayline-garmin-cookie-v1', info 'aes-256-gcm', 32 bytes),
 * AES-256-GCM, base64url(iv(12) ‖ tag(16) ‖ ciphertext). Kept frozen here so the
 * runtime implementation can change while cookies stay byte-compatible.
 */
function legacyKey(secret: string): Buffer {
  return Buffer.from(
    nodeCrypto.hkdfSync(
      'sha256',
      Buffer.from(secret, 'utf8'),
      Buffer.from('wayline-garmin-cookie-v1', 'utf8'),
      Buffer.from('aes-256-gcm', 'utf8'),
      32
    )
  );
}

function legacyEncrypt(payload: unknown, secret: string): string {
  const iv = nodeCrypto.randomBytes(12);
  const cipher = nodeCrypto.createCipheriv('aes-256-gcm', legacyKey(secret), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}

function legacyDecrypt(token: string, secret: string): unknown {
  const raw = Buffer.from(token, 'base64url');
  const decipher = nodeCrypto.createDecipheriv('aes-256-gcm', legacyKey(secret), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
}

/** Generated with the original node:crypto implementation (api/_garminCrypto.ts at 5f96bf0). */
const LEGACY_VECTORS = [
  {
    secret: 'test-secret-key-material',
    payload: {
      accessToken: 'tok_123',
      refreshToken: 'ref_456',
      expiresAt: 1767225600000,
      refreshExpiresAt: 1774915200000,
      userId: 'garmin-user-1',
      hasCourseImport: true,
    },
    token:
      'SVIp45Q3LBT30Y5dryaa7DbyD8Miv6qPwGSGy4f84ikvRyUzMk2J4dwuSVhv4AQRIGRbzgUVbarKOG48DuOsjzNfOO7sbr3LSZabWDv3jHKLymD5X2-Aquc7GQghtl4d1Jm8e9zET84ldYUaei3r7hV_JXf110syNNTu51EFXkjWmF1ymxv2y1ILvnzyMsRZKoUpya-vLcWv4Ol2yBnZCruIneUWpfyQZWuyObGA3brzfbEO0KsIAsU',
  },
  {
    secret: 'Zm9vYmFyLXJhbmRvbS1nYXJtaW4tc2VjcmV0LTMyYnl0ZXM',
    payload: {
      state: 'c3RhdGUtdmFsdWUtMTIzNDU2Nzg5MGFi',
      verifier: 'v'.repeat(64),
      returnTo: '/r/abcd-efgh?x=1',
      createdAt: 1765152000000,
    },
    token:
      'vF8-j33i0QrBH2RmmHEJus38Tc4nJEQR5jYTZlmiW18IjBvU9dOsYF9XG8kTUSMb1U34RQi8ZxVorPd1jScnIBwahjubu6u5s-2tOvg-jdH93A4CrhIMB9u0BYZKvzE5-ed1Wsq_2cCMHKQxDwRiXDjUwxdiwnE5nfA4DyrFfZ8gN60ifKKItWY5u0S7RvwnicXGXoNoP4psJ3ZrHrlqaXf7N4ZzqZRitFStVti7Xo7c0yC6uuZUG81uTqdP0b2cYxRv3Q5MrQRXU4c_qNE',
  },
  {
    secret: 'ünïcødé sëcret ✓',
    payload: { title: 'Kings Park — loop ☕', n: [1, 2, 3] },
    token:
      '6OrFRI8Yf1W2UoPtZSilVm4M5yvZcXSgtjpEfBwM1x3jKMp29FgUz_zDcozjxs8IQEgfv27GXSu90UbxKj6RQKQyyLzdkl45wRrz',
  },
];

describe('garminCrypto helpers', () => {
  it('generates valid RFC 7636 PKCE verifier and S256 challenge', async () => {
    const { verifier, challenge } = await generatePkcePair();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier.length).toBeLessThanOrEqual(128);
    expect(verifier).toMatch(/^[A-Za-z0-9\-._~]+$/);
    const expected = nodeCrypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
    expect(challenge).toBe(expected);
  });

  it('matches the RFC 7636 appendix B S256 example', async () => {
    expect(await pkceChallengeFor('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
    );
  });

  it('generates 32-char base64url OAuth state values', () => {
    const a = generateOAuthState();
    expect(a).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(generateOAuthState()).not.toBe(a);
  });

  it('compares strings in constant-length fashion', () => {
    expect(timingSafeStringEqual('abc', 'abc')).toBe(true);
    expect(timingSafeStringEqual('abc', 'abd')).toBe(false);
    expect(timingSafeStringEqual('abc', 'abcd')).toBe(false);
    expect(timingSafeStringEqual('', '')).toBe(true);
    expect(timingSafeStringEqual('é', 'é')).toBe(false);
  });

  it('encrypts, decrypts, and rejects tampered cookie payloads', async () => {
    const secret = 'test-secret-key-material';
    const data = { accessToken: 'tok_123', refreshToken: 'ref_456', expiresAt: 9_999_999 };
    const sealed = await encryptCookiePayload(data, secret);
    expect(sealed).not.toContain('tok_123');
    expect(await decryptCookiePayload<typeof data>(sealed, secret)).toEqual(data);
    expect(await decryptCookiePayload<typeof data>(sealed, 'wrong-secret')).toBeNull();
    const tampered = `${sealed.slice(0, -4)}AAAA`;
    expect(await decryptCookiePayload<typeof data>(tampered, secret)).toBeNull();
    expect(await decryptCookiePayload<typeof data>('', secret)).toBeNull();
    expect(await decryptCookiePayload<typeof data>('not*base64url', secret)).toBeNull();
    expect(await decryptCookiePayload<typeof data>(sealed.slice(0, 30), secret)).toBeNull();
  });

  it('decrypts cookies sealed by the original node:crypto implementation', async () => {
    for (const vector of LEGACY_VECTORS) {
      expect(await decryptCookiePayload(vector.token, vector.secret)).toEqual(vector.payload);
      expect(await decryptCookiePayload(vector.token, `${vector.secret}x`)).toBeNull();
    }
  });

  it('seals cookies the original node:crypto implementation can open', async () => {
    for (const vector of LEGACY_VECTORS) {
      const token = await encryptCookiePayload(vector.payload, vector.secret);
      const raw = Buffer.from(token, 'base64url');
      const plaintextBytes = Buffer.byteLength(JSON.stringify(vector.payload), 'utf8');
      expect(raw.length).toBe(12 + 16 + plaintextBytes);
      expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(legacyDecrypt(token, vector.secret)).toEqual(vector.payload);
    }
  });

  it('round-trips freshly sealed legacy cookies', async () => {
    const payload = { state: 's', verifier: 'v', returnTo: '/', createdAt: 1 };
    const token = legacyEncrypt(payload, 'another-secret');
    expect(await decryptCookiePayload(token, 'another-secret')).toEqual(payload);
  });

  it('blocks open redirects in sanitizeReturnTo', () => {
    expect(sanitizeReturnTo('/r/abcd-efgh-ijkl')).toBe('/r/abcd-efgh-ijkl');
    expect(sanitizeReturnTo('/r/test?foo=bar')).toBe('/r/test?foo=bar');
    expect(sanitizeReturnTo('//evil.example/phish')).toBe('/');
    expect(sanitizeReturnTo('https://evil.example/phish')).toBe('/');
    expect(sanitizeReturnTo('/\\evil.example')).toBe('/');
    expect(sanitizeReturnTo('/.//evil.example/phish')).toBe('/');
    expect(sanitizeReturnTo('/a/..//evil.example')).toBe('/');
    expect(sanitizeReturnTo('')).toBe('/');
  });
});

/** Independent node:crypto implementation of the `garmin_connections.encrypted_tokens` format. */
function referenceAccountKey(secret: string): Buffer {
  return Buffer.from(
    nodeCrypto.hkdfSync(
      'sha256',
      Buffer.from(secret, 'utf8'),
      Buffer.from('wayline-garmin-account-v1', 'utf8'),
      Buffer.from('garmin_connections.encrypted_tokens', 'utf8'),
      32
    )
  );
}

function referenceAccountOpen(sealed: string, secret: string, userId: string): unknown {
  const raw = Buffer.from(sealed.replace(/^v1\./, ''), 'base64url');
  const decipher = nodeCrypto.createDecipheriv(
    'aes-256-gcm',
    referenceAccountKey(secret),
    raw.subarray(0, 12)
  );
  decipher.setAAD(Buffer.from(`wayline:garmin_connections:v1:${userId}`, 'utf8'));
  decipher.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
}

describe('garminCrypto account tokens', () => {
  const secret = 'test-secret-key-material';
  const userA = '11111111-1111-4111-8111-111111111111';
  const userB = '22222222-2222-4222-8222-222222222222';
  const tokens = { accessToken: 'tok_123', refreshToken: 'ref_456', expiresAt: 1, refreshExpiresAt: 2 };

  it('round-trips and matches an independent node:crypto implementation', async () => {
    const sealed = await sealAccountTokens(tokens, secret, userA);
    expect(sealed).toMatch(/^v1\.[A-Za-z0-9_-]+$/);
    expect(sealed).not.toContain('tok_123');
    expect(await openAccountTokens(sealed, secret, userA)).toEqual(tokens);
    expect(referenceAccountOpen(sealed, secret, userA)).toEqual(tokens);
  });

  it('binds the value to the user id (a row moved to another user does not open)', async () => {
    const sealed = await sealAccountTokens(tokens, secret, userA);
    expect(await openAccountTokens(sealed, secret, userB)).toBeNull();
    expect(() => referenceAccountOpen(sealed, secret, userB)).toThrow();
    expect(await openAccountTokens(sealed, secret, userA.toUpperCase())).toEqual(tokens);
  });

  it('rejects wrong secrets, tampering and unknown versions', async () => {
    const sealed = await sealAccountTokens(tokens, secret, userA);
    expect(await openAccountTokens(sealed, 'wrong-secret', userA)).toBeNull();
    expect(await openAccountTokens(`${sealed.slice(0, -4)}AAAA`, secret, userA)).toBeNull();
    expect(await openAccountTokens(sealed.replace(/^v1\./, 'v2.'), secret, userA)).toBeNull();
    expect(await openAccountTokens(sealed.replace(/^v1\./, ''), secret, userA)).toBeNull();
    expect(await openAccountTokens('', secret, userA)).toBeNull();
  });

  it('uses a different key from the cookie key', async () => {
    // A cookie value is not a valid account value and the reverse, even ignoring the AAD.
    const cookie = await encryptCookiePayload(tokens, secret);
    expect(await openAccountTokens(`v1.${cookie}`, secret, userA)).toBeNull();
    const sealed = await sealAccountTokens(tokens, secret, userA);
    expect(await decryptCookiePayload(sealed.slice(3), secret)).toBeNull();
    expect(referenceAccountKey(secret).equals(legacyKey(secret))).toBe(false);
  });
});
