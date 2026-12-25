/**
 * Garmin OAuth cookie crypto on Web Crypto, so the same code runs on Vercel (Node) and Cloudflare
 * Workers (workerd). Cookie format is frozen: base64url(iv(12) ‖ tag(16) ‖ ciphertext), AES-256-GCM
 * with a key from HKDF-SHA256(secret, salt, info). Cross-implementation vectors live in the test.
 *
 * Account-synced tokens (the `garmin_connections` table, Pro) use the same primitives with a
 * separate key (different HKDF salt and info) and the Wayline user id as additional authenticated
 * data, so a cookie can never be replayed as a database value (or the reverse) and a row copied
 * onto another user fails to open.
 */

const HKDF_SALT = 'wayline-garmin-cookie-v1';
const HKDF_INFO = 'aes-256-gcm';
const ACCOUNT_HKDF_SALT = 'wayline-garmin-account-v1';
const ACCOUNT_HKDF_INFO = 'garmin_connections.encrypted_tokens';
const ACCOUNT_TOKEN_PREFIX = 'v1.';
const ACCOUNT_AAD_PREFIX = 'wayline:garmin_connections:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface KeyPurpose {
  salt: string;
  info: string;
  cached: { secret: string; key: Promise<CryptoKey> } | null;
}

const COOKIE_KEY: KeyPurpose = { salt: HKDF_SALT, info: HKDF_INFO, cached: null };
const ACCOUNT_KEY: KeyPurpose = { salt: ACCOUNT_HKDF_SALT, info: ACCOUNT_HKDF_INFO, cached: null };

function deriveKey(secret: string, purpose: KeyPurpose = COOKIE_KEY): Promise<CryptoKey> {
  if (purpose.cached && purpose.cached.secret === secret) return purpose.cached.key;
  const key = crypto.subtle
    .importKey('raw', encoder.encode(secret), 'HKDF', false, ['deriveKey'])
    .then((ikm) =>
      crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(purpose.salt), info: encoder.encode(purpose.info) },
        ikm,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      )
    );
  purpose.cached = { secret, key };
  key.catch(() => {
    if (purpose.cached?.key === key) purpose.cached = null;
  });
  return key;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> | null {
  const trimmed = value.replace(/=+$/, '');
  if (!/^[A-Za-z0-9_-]*$/.test(trimmed) || trimmed.length % 4 === 1) return null;
  const binary = atob(trimmed.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function randomBase64Url(byteLength: number): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function pkceChallengeFor(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(verifier));
  return bytesToBase64Url(new Uint8Array(digest));
}

export async function generatePkcePair(): Promise<{ verifier: string; challenge: string }> {
  // 48 random bytes -> 64 base64url chars (RFC 7636 requires 43..128 chars)
  const verifier = randomBase64Url(48);
  return { verifier, challenge: await pkceChallengeFor(verifier) };
}

export function generateOAuthState(): string {
  return randomBase64Url(24);
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const bytesA = encoder.encode(a);
  const bytesB = encoder.encode(b);
  if (bytesA.length !== bytesB.length) return false;
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) diff |= bytesA[i]! ^ bytesB[i]!;
  return diff === 0;
}

function gcmParams(iv: Uint8Array<ArrayBuffer>, aad?: Uint8Array<ArrayBuffer>) {
  return aad
    ? { name: 'AES-GCM', iv, tagLength: TAG_BYTES * 8, additionalData: aad }
    : { name: 'AES-GCM', iv, tagLength: TAG_BYTES * 8 };
}

/** Seals JSON as base64url(iv ‖ tag ‖ ciphertext). */
async function seal(
  payload: unknown,
  key: CryptoKey,
  aad?: Uint8Array<ArrayBuffer>
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  // Web Crypto returns ciphertext ‖ tag; the stored layout is iv ‖ tag ‖ ciphertext.
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(gcmParams(iv, aad), key, encoder.encode(JSON.stringify(payload)))
  );
  const ciphertext = sealed.subarray(0, sealed.length - TAG_BYTES);
  const tag = sealed.subarray(sealed.length - TAG_BYTES);
  const out = new Uint8Array(IV_BYTES + TAG_BYTES + ciphertext.length);
  out.set(iv, 0);
  out.set(tag, IV_BYTES);
  out.set(ciphertext, IV_BYTES + TAG_BYTES);
  return bytesToBase64Url(out);
}

async function open<T>(
  token: string,
  key: Promise<CryptoKey>,
  aad?: Uint8Array<ArrayBuffer>
): Promise<T | null> {
  try {
    const raw = base64UrlToBytes(token);
    if (!raw || raw.length <= IV_BYTES + TAG_BYTES) return null;
    const iv = raw.slice(0, IV_BYTES);
    const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const ciphertext = raw.subarray(IV_BYTES + TAG_BYTES);
    const sealed = new Uint8Array(ciphertext.length + TAG_BYTES);
    sealed.set(ciphertext, 0);
    sealed.set(tag, ciphertext.length);
    const decrypted = await crypto.subtle.decrypt(gcmParams(iv, aad), await key, sealed);
    return JSON.parse(decoder.decode(decrypted)) as T;
  } catch {
    return null;
  }
}

export async function encryptCookiePayload<T>(payload: T, secret: string): Promise<string> {
  return seal(payload, await deriveKey(secret));
}

export async function decryptCookiePayload<T>(token: string, secret: string): Promise<T | null> {
  return open<T>(token, deriveKey(secret));
}

function accountAad(userId: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(`${ACCOUNT_AAD_PREFIX}${userId.toLowerCase()}`);
}

/**
 * Seals a `garmin_connections.encrypted_tokens` value: `v1.` + base64url(iv ‖ tag ‖ ciphertext),
 * AES-256-GCM under the account key, bound to `userId` (the row's primary key) as AAD.
 */
export async function sealAccountTokens<T>(
  payload: T,
  secret: string,
  userId: string
): Promise<string> {
  const key = await deriveKey(secret, ACCOUNT_KEY);
  return `${ACCOUNT_TOKEN_PREFIX}${await seal(payload, key, accountAad(userId))}`;
}

/** Null for a wrong secret, a tampered value, an unknown version, or a row sealed for another user. */
export async function openAccountTokens<T>(
  sealed: string,
  secret: string,
  userId: string
): Promise<T | null> {
  if (!sealed.startsWith(ACCOUNT_TOKEN_PREFIX)) return null;
  return open<T>(
    sealed.slice(ACCOUNT_TOKEN_PREFIX.length),
    deriveKey(secret, ACCOUNT_KEY),
    accountAad(userId)
  );
}

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

export function serializeCookie(
  name: string,
  value: string,
  options: {
    maxAge: number;
    path?: string;
    secure?: boolean;
    httpOnly?: boolean;
    sameSite?: 'Lax' | 'Strict' | 'None';
  }
): string {
  const parts = [`${name}=${value}`];
  parts.push(`Path=${options.path ?? '/api/garmin'}`);
  parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  if (options.httpOnly !== false) parts.push('HttpOnly');
  if (options.secure !== false) parts.push('Secure');
  parts.push(`SameSite=${options.sameSite ?? 'Lax'}`);
  return parts.join('; ');
}

export function clearCookie(name: string, secure = true): string {
  return serializeCookie(name, '', {
    maxAge: 0,
    path: '/api/garmin',
    secure,
    httpOnly: true,
    sameSite: 'Lax',
  });
}

/**
 * Validates an internal redirect path to prevent open redirects.
 * Only relative paths starting with a single "/" are accepted.
 */
export function sanitizeReturnTo(raw: string | null | undefined): string {
  if (!raw || typeof raw !== 'string') return '/';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return '/';
  }
  if (/[\r\n]/.test(trimmed)) return '/';
  try {
    const parsed = new URL(trimmed, 'https://wayline.run');
    if (parsed.origin !== 'https://wayline.run') return '/';
    // Dot segments can collapse to a protocol-relative path: "/.//evil.example" → "//evil.example".
    if (parsed.pathname.startsWith('//')) return '/';
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return '/';
  }
}
