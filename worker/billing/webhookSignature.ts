import type { WebhookVerification } from './provider';

/**
 * Standard Webhooks signature verification with Web Crypto (no dependency).
 *
 * Facts relied on (https://polar.sh/docs/integrate/webhooks/delivery, read 2026-12-08, and the
 * Standard Webhooks spec):
 *   - Headers: `webhook-id` (stable across retries and redeliveries, so it is the idempotency key),
 *     `webhook-timestamp` (Unix seconds of this attempt), `webhook-signature` (`v1,<base64>`;
 *     the spec allows several space-separated signatures during secret rotation).
 *   - Signed content: `${id}.${timestamp}.${rawBody}`, HMAC-SHA256.
 *   - Key, for endpoint secrets generated on or after 2026-09-08: Standard Webhooks, i.e. the
 *     base64-decoded part of the secret after `whsec_`. For older secrets Polar used the UTF-8
 *     bytes of the whole `whsec_...` string. Polar's SDKs try both; so does this.
 *   - Timestamps more than 5 minutes from the receiver's clock are rejected (replay window).
 *
 * `crypto.subtle.verify` does the comparison in constant time.
 */

export const WEBHOOK_TOLERANCE_SEC = 5 * 60;
const SECRET_PREFIX = 'whsec_';
const HMAC = { name: 'HMAC', hash: 'SHA-256' } as const;
const encoder = new TextEncoder();

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/** HMAC keys a secret may stand for: Standard Webhooks first, then Polar's pre-2026-09 scheme. */
export function webhookKeyCandidates(secret: string): Uint8Array<ArrayBuffer>[] {
  const trimmed = secret.trim();
  if (!trimmed) return [];
  const keys: Uint8Array<ArrayBuffer>[] = [];
  const encoded = trimmed.startsWith(SECRET_PREFIX) ? trimmed.slice(SECRET_PREFIX.length) : trimmed;
  const standard = base64ToBytes(encoded);
  if (standard && standard.length > 0) keys.push(standard);
  keys.push(encoder.encode(trimmed));
  return keys;
}

export function signedContent(id: string, timestamp: string, rawBody: Uint8Array): Uint8Array<ArrayBuffer> {
  const prefix = encoder.encode(`${id}.${timestamp}.`);
  const content = new Uint8Array(prefix.length + rawBody.length);
  content.set(prefix, 0);
  content.set(rawBody, prefix.length);
  return content;
}

export async function verifyWebhookSignature(input: {
  secret: string;
  headers: Headers;
  rawBody: Uint8Array;
  nowMs: number;
  toleranceSec?: number;
}): Promise<WebhookVerification> {
  const id = input.headers.get('webhook-id')?.trim() ?? '';
  const timestamp = input.headers.get('webhook-timestamp')?.trim() ?? '';
  const signatureHeader = input.headers.get('webhook-signature')?.trim() ?? '';
  if (!id || id.length > 256 || !/^\d{1,12}$/.test(timestamp) || !signatureHeader) {
    return { ok: false, reason: 'missing_headers' };
  }

  const tolerance = input.toleranceSec ?? WEBHOOK_TOLERANCE_SEC;
  const skewSec = Math.abs(input.nowMs / 1000 - Number(timestamp));
  if (skewSec > tolerance) return { ok: false, reason: 'stale_timestamp' };

  const signatures: Uint8Array<ArrayBuffer>[] = [];
  for (const part of signatureHeader.split(/\s+/).slice(0, 8)) {
    const comma = part.indexOf(',');
    if (comma === -1 || part.slice(0, comma) !== 'v1') continue;
    const bytes = base64ToBytes(part.slice(comma + 1));
    if (bytes && bytes.length === 32) signatures.push(bytes);
  }
  if (signatures.length === 0) return { ok: false, reason: 'bad_signature' };

  const content = signedContent(id, timestamp, input.rawBody);
  let valid = false;
  for (const keyBytes of webhookKeyCandidates(input.secret)) {
    const key = await crypto.subtle.importKey('raw', keyBytes, HMAC, false, ['verify']);
    for (const signature of signatures) {
      // No early exit: every candidate is checked whatever the outcome.
      if (await crypto.subtle.verify('HMAC', key, signature, content)) valid = true;
    }
  }
  return valid ? { ok: true, eventId: id } : { ok: false, reason: 'bad_signature' };
}
