import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signWebhook, WEBHOOK_SECRET } from './testFixtures';
import { verifyWebhookSignature } from './webhookSignature';

const NOW_MS = Date.parse('2026-12-08T03:00:10Z');
const NOW_SEC = NOW_MS / 1000;
const BODY = JSON.stringify({ type: 'subscription.active', timestamp: '2026-12-08T03:00:06Z', data: { id: 'sub_1' } });
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

async function verify(headers: Headers, body = BODY, secret = WEBHOOK_SECRET, nowMs = NOW_MS) {
  return verifyWebhookSignature({ secret, headers, rawBody: encode(body), nowMs });
}

describe('verifyWebhookSignature', () => {
  it('accepts a valid Standard Webhooks signature and returns the webhook-id', async () => {
    const headers = await signWebhook({ secret: WEBHOOK_SECRET, id: 'evt_1', timestampSec: NOW_SEC, body: BODY });
    expect(await verify(headers)).toEqual({ ok: true, eventId: 'evt_1' });
  });

  it('matches an independent implementation (node:crypto) of the Standard Webhooks scheme', async () => {
    const key = Buffer.from(WEBHOOK_SECRET.slice('whsec_'.length), 'base64');
    const signature = createHmac('sha256', key).update(`evt_node.${NOW_SEC}.${BODY}`).digest('base64');
    const headers = new Headers({
      'webhook-id': 'evt_node',
      'webhook-timestamp': String(NOW_SEC),
      'webhook-signature': `v1,${signature}`,
    });
    expect(await verify(headers)).toEqual({ ok: true, eventId: 'evt_node' });
  });

  it("accepts Polar's pre-2026-09 scheme (key = UTF-8 bytes of the whole secret)", async () => {
    const headers = await signWebhook({
      secret: WEBHOOK_SECRET,
      id: 'evt_legacy',
      timestampSec: NOW_SEC,
      body: BODY,
      scheme: 'legacy',
    });
    expect(await verify(headers)).toEqual({ ok: true, eventId: 'evt_legacy' });
  });

  it('accepts when any of several space-separated signatures is valid (secret rotation)', async () => {
    const headers = await signWebhook({ secret: WEBHOOK_SECRET, id: 'evt_2', timestampSec: NOW_SEC, body: BODY });
    const other = await signWebhook({ secret: `whsec_${btoa('another-key')}`, id: 'evt_2', timestampSec: NOW_SEC, body: BODY });
    headers.set('webhook-signature', `${other.get('webhook-signature')} ${headers.get('webhook-signature')}`);
    expect(await verify(headers)).toEqual({ ok: true, eventId: 'evt_2' });
  });

  it('rejects a signature made with a different secret', async () => {
    const headers = await signWebhook({
      secret: `whsec_${btoa('not-the-wayline-secret')}`,
      id: 'evt_3',
      timestampSec: NOW_SEC,
      body: BODY,
    });
    expect(await verify(headers)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects a tampered body', async () => {
    const headers = await signWebhook({ secret: WEBHOOK_SECRET, id: 'evt_4', timestampSec: NOW_SEC, body: BODY });
    expect(await verify(headers, BODY.replace('sub_1', 'sub_2'))).toEqual({ ok: false, reason: 'bad_signature' });
    expect(await verify(headers, `${BODY} `)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects a tampered webhook-id or timestamp (both are signed)', async () => {
    const headers = await signWebhook({ secret: WEBHOOK_SECRET, id: 'evt_5', timestampSec: NOW_SEC, body: BODY });
    const otherId = new Headers(headers);
    otherId.set('webhook-id', 'evt_6');
    expect(await verify(otherId)).toEqual({ ok: false, reason: 'bad_signature' });
    const otherTime = new Headers(headers);
    otherTime.set('webhook-timestamp', String(NOW_SEC + 1));
    expect(await verify(otherTime)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects timestamps more than 5 minutes old or ahead, even when correctly signed', async () => {
    const stale = await signWebhook({ secret: WEBHOOK_SECRET, id: 'evt_7', timestampSec: NOW_SEC - 301, body: BODY });
    expect(await verify(stale)).toEqual({ ok: false, reason: 'stale_timestamp' });
    const future = await signWebhook({ secret: WEBHOOK_SECRET, id: 'evt_8', timestampSec: NOW_SEC + 301, body: BODY });
    expect(await verify(future)).toEqual({ ok: false, reason: 'stale_timestamp' });
    const edge = await signWebhook({ secret: WEBHOOK_SECRET, id: 'evt_9', timestampSec: NOW_SEC - 300, body: BODY });
    expect(await verify(edge)).toEqual({ ok: true, eventId: 'evt_9' });
  });

  it('rejects missing or malformed headers', async () => {
    const headers = await signWebhook({ secret: WEBHOOK_SECRET, id: 'evt_10', timestampSec: NOW_SEC, body: BODY });
    for (const name of ['webhook-id', 'webhook-timestamp', 'webhook-signature']) {
      const missing = new Headers(headers);
      missing.delete(name);
      expect(await verify(missing)).toEqual({ ok: false, reason: 'missing_headers' });
    }
    const badTime = new Headers(headers);
    badTime.set('webhook-timestamp', '2026-12-08T03:00:10Z');
    expect(await verify(badTime)).toEqual({ ok: false, reason: 'missing_headers' });
    const noVersion = new Headers(headers);
    noVersion.set('webhook-signature', headers.get('webhook-signature')!.replace('v1,', 'v2,'));
    expect(await verify(noVersion)).toEqual({ ok: false, reason: 'bad_signature' });
    const truncated = new Headers(headers);
    truncated.set('webhook-signature', headers.get('webhook-signature')!.slice(0, 20));
    expect(await verify(truncated)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects everything when the secret is empty', async () => {
    const headers = await signWebhook({ secret: WEBHOOK_SECRET, id: 'evt_11', timestampSec: NOW_SEC, body: BODY });
    expect(await verify(headers, BODY, '')).toEqual({ ok: false, reason: 'bad_signature' });
  });
});
