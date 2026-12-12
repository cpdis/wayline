/**
 * Sealing for Strava secrets, on Web Crypto: AES-256-GCM under a key from
 * HKDF-SHA256(STRAVA_TOKEN_SECRET, salt, info), stored as `v1.` + base64url(iv ‖ tag ‖ ciphertext).
 *
 * Two purposes, each with its own HKDF salt so a value sealed for one never opens as the other:
 *   - account tokens (`strava_connections.encrypted_tokens`), bound to the Wayline user id as
 *     additional authenticated data, so a row copied onto another user fails to open;
 *   - the OAuth state cookie, which carries the state, the starting user id and the return path.
 *
 * Same layout and construction as the Garmin account tokens (api/_garminCrypto.ts), but separate
 * keys and a separate secret: the two integrations can be rotated or removed independently.
 */

const IV_BYTES = 12;
const TAG_BYTES = 16;
const PREFIX = 'v1.';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface Purpose {
  salt: string;
  info: string;
  cached: { secret: string; key: Promise<CryptoKey> } | null;
}

const ACCOUNT: Purpose = { salt: 'wayline-strava-account-v1', info: 'strava_connections.encrypted_tokens', cached: null };
const STATE: Purpose = { salt: 'wayline-strava-state-v1', info: 'oauth-state-cookie', cached: null };

function deriveKey(secret: string, purpose: Purpose): Promise<CryptoKey> {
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
  // A failed derivation must not be cached for the life of the isolate.
  key.catch(() => {
    if (purpose.cached?.key === key) purpose.cached = null;
  });
  return key;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function seal(payload: unknown, secret: string, purpose: Purpose, aad: string): Promise<string> {
  const key = await deriveKey(secret, purpose);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, tagLength: TAG_BYTES * 8, additionalData: encoder.encode(aad) },
      key,
      encoder.encode(JSON.stringify(payload))
    )
  );
  // Web Crypto returns ciphertext ‖ tag; the stored layout is iv ‖ tag ‖ ciphertext.
  const ciphertext = sealed.subarray(0, sealed.length - TAG_BYTES);
  const tag = sealed.subarray(sealed.length - TAG_BYTES);
  const out = new Uint8Array(IV_BYTES + TAG_BYTES + ciphertext.length);
  out.set(iv, 0);
  out.set(tag, IV_BYTES);
  out.set(ciphertext, IV_BYTES + TAG_BYTES);
  return PREFIX + toBase64Url(out);
}

async function open<T>(value: string, secret: string, purpose: Purpose, aad: string): Promise<T | null> {
  try {
    if (!value.startsWith(PREFIX)) return null;
    const raw = fromBase64Url(value.slice(PREFIX.length));
    if (!raw || raw.length <= IV_BYTES + TAG_BYTES) return null;
    const iv = raw.slice(0, IV_BYTES);
    const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const ciphertext = raw.subarray(IV_BYTES + TAG_BYTES);
    const joined = new Uint8Array(ciphertext.length + TAG_BYTES);
    joined.set(ciphertext, 0);
    joined.set(tag, ciphertext.length);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, tagLength: TAG_BYTES * 8, additionalData: encoder.encode(aad) },
      await deriveKey(secret, purpose),
      joined
    );
    return JSON.parse(decoder.decode(plain)) as T;
  } catch {
    return null;
  }
}

const accountAad = (userId: string): string => `wayline:strava_connections:v1:${userId.toLowerCase()}`;
const STATE_AAD = 'wayline:strava_oauth_state:v1';

export function sealStravaTokens<T>(payload: T, secret: string, userId: string): Promise<string> {
  return seal(payload, secret, ACCOUNT, accountAad(userId));
}

/** Null for a wrong secret, a tampered value, an unknown version, or a row sealed for another user. */
export function openStravaTokens<T>(sealed: string, secret: string, userId: string): Promise<T | null> {
  return open<T>(sealed, secret, ACCOUNT, accountAad(userId));
}

export function sealStravaState<T>(payload: T, secret: string): Promise<string> {
  return seal(payload, secret, STATE, STATE_AAD);
}

export function openStravaState<T>(sealed: string, secret: string): Promise<T | null> {
  return open<T>(sealed, secret, STATE, STATE_AAD);
}

/** 32 random bytes, base64url. */
export function randomToken(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Constant-time for equal lengths; different lengths are not secret here. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
