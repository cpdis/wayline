import { describe, expect, it } from 'vitest';
import { ROOM_TICKET_TTL_MS } from '../../shared/protocol';
import {
  fromBase64Url,
  newTicketClaims,
  randomToken,
  signTicket,
  toBase64Url,
  verifyTicket,
  type TicketClaims,
} from './ticket';

const SECRET = 'unit-test-secret';
const NOW = 1_800_000_000_000;

const claims = (extra: Partial<TicketClaims> = {}): TicketClaims => ({
  roomId: 'room-abcd',
  userId: 'usr_abc123',
  verified: true,
  role: 'edit',
  isOwner: true,
  tokenGen: 2,
  viewOnly: false,
  creatorHash: 'c'.repeat(64),
  ticketId: 'ticket-id-0123456789',
  expiresAt: NOW + ROOM_TICKET_TTL_MS,
  ...extra,
});

/** Re-signs an arbitrary payload with the real secret, to test claim validation behind a valid MAC. */
async function forge(payload: unknown, secret = SECRET): Promise<string> {
  const body = `v1.${toBase64Url(new TextEncoder().encode(JSON.stringify(payload)))}`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return `${body}.${toBase64Url(new Uint8Array(mac))}`;
}

describe('room tickets', () => {
  it('round-trips every claim', async () => {
    const ticket = await signTicket(claims(), SECRET);
    expect(await verifyTicket(ticket, SECRET, 'room-abcd', NOW)).toEqual({ ok: true, claims: claims() });
    const anon = claims({ verified: false, isOwner: false, role: 'view', tokenGen: null, viewOnly: true, creatorHash: null });
    expect(await verifyTicket(await signTicket(anon, SECRET), SECRET, 'room-abcd', NOW)).toEqual({ ok: true, claims: anon });
  });

  it('is URL-safe and reasonably small', async () => {
    const ticket = await signTicket(claims(), SECRET);
    expect(ticket).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(ticket.length).toBeLessThan(600);
    expect(encodeURIComponent(ticket)).toBe(ticket);
  });

  it('lasts exactly 60 seconds', async () => {
    const fresh = newTicketClaims({ roomId: 'room-abcd', userId: 'usr_abc123', verified: false, role: 'edit', isOwner: false, tokenGen: null, viewOnly: false, creatorHash: null }, NOW);
    expect(fresh.expiresAt).toBe(NOW + 60_000);
    const ticket = await signTicket(fresh, SECRET);
    expect((await verifyTicket(ticket, SECRET, 'room-abcd', NOW + 59_999)).ok).toBe(true);
    expect(await verifyTicket(ticket, SECRET, 'room-abcd', NOW + 60_000)).toEqual({ ok: false, reason: 'expired' });
    expect(await verifyTicket(ticket, SECRET, 'room-abcd', NOW + 3_600_000)).toEqual({ ok: false, reason: 'expired' });
  });

  it('gives every ticket a distinct id', () => {
    const base = { roomId: 'room-abcd', userId: 'usr_abc123', verified: false, role: 'edit' as const, isOwner: false, tokenGen: null, viewOnly: false, creatorHash: null };
    const ids = new Set(Array.from({ length: 200 }, () => newTicketClaims(base, NOW).ticketId));
    expect(ids.size).toBe(200);
  });

  it('is bound to its room', async () => {
    const ticket = await signTicket(claims(), SECRET);
    expect(await verifyTicket(ticket, SECRET, 'room-other', NOW)).toEqual({ ok: false, reason: 'wrong_room' });
    expect(await verifyTicket(ticket, SECRET, 'room-abc', NOW)).toEqual({ ok: false, reason: 'wrong_room' });
  });

  it('rejects any tampering with the payload or the signature', async () => {
    const ticket = await signTicket(claims({ role: 'view', isOwner: false, verified: false }), SECRET);
    const [version, payload, mac] = ticket.split('.') as [string, string, string];

    // Flip a claim (view → edit, owner) and keep the old signature.
    const decoded = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)!)) as Record<string, unknown>;
    const escalated = toBase64Url(new TextEncoder().encode(JSON.stringify({ ...decoded, ro: 'edit', o: 1, v: 1 })));
    expect(await verifyTicket(`${version}.${escalated}.${mac}`, SECRET, 'room-abcd', NOW)).toEqual({ ok: false, reason: 'bad_signature' });

    // Every single-character change to the signature fails.
    for (let i = 0; i < mac.length; i++) {
      const flipped = mac.slice(0, i) + (mac[i] === 'A' ? 'B' : 'A') + mac.slice(i + 1);
      const result = await verifyTicket(`${version}.${payload}.${flipped}`, SECRET, 'room-abcd', NOW);
      expect(result.ok).toBe(false);
    }
    // Extending the expiry is tampering too.
    const extended = toBase64Url(new TextEncoder().encode(JSON.stringify({ ...decoded, e: NOW + 10 * 60_000 })));
    expect((await verifyTicket(`${version}.${extended}.${mac}`, SECRET, 'room-abcd', NOW)).ok).toBe(false);
  });

  it('rejects a ticket signed with another secret', async () => {
    const ticket = await signTicket(claims(), 'not-the-secret');
    expect(await verifyTicket(ticket, SECRET, 'room-abcd', NOW)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('never verifies against an empty secret, and refuses to sign with one', async () => {
    await expect(signTicket(claims(), '')).rejects.toThrow();
    const ticket = await signTicket(claims(), SECRET);
    expect(await verifyTicket(ticket, '', 'room-abcd', NOW)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('rejects malformed tickets', async () => {
    const good = await signTicket(claims(), SECRET);
    const [, payload, mac] = good.split('.') as [string, string, string];
    for (const bad of ['', 'v1', 'v1..', `v2.${payload}.${mac}`, `${payload}.${mac}`, `v1.${payload}`, `v1.${payload}.${mac}.x`, `v1.${payload}.!!!`, `v1.${payload}.${mac.slice(0, 20)}`, 'x'.repeat(5000)]) {
      const result = await verifyTicket(bad, SECRET, 'room-abcd', NOW);
      expect(result.ok, bad.slice(0, 40)).toBe(false);
    }
  });

  it('validates claims even behind a valid signature', async () => {
    const wire = { r: 'room-abcd', u: 'usr_abc123', v: 1, ro: 'edit', o: 0, g: null, vo: 0, ch: null, j: 'ticket-id-0123456789', e: NOW + 30_000 };
    expect((await verifyTicket(await forge(wire), SECRET, 'room-abcd', NOW)).ok).toBe(true);
    const bad: Record<string, unknown>[] = [
      { ...wire, ro: 'admin' },
      { ...wire, u: 'x' },
      { ...wire, u: 42 },
      { ...wire, g: -1 },
      { ...wire, g: '3' },
      { ...wire, ch: 'nothex' },
      { ...wire, j: 'short' },
      { ...wire, e: '9999999999999' },
      { ...wire, e: NOW + 24 * 3600_000 },
      { ...wire, r: 'a!b' },
    ];
    for (const payload of bad) {
      const result = await verifyTicket(await forge(payload), SECRET, 'room-abcd', NOW);
      expect(result.ok, JSON.stringify(payload)).toBe(false);
    }
    expect((await verifyTicket(await forge('just a string'), SECRET, 'room-abcd', NOW)).ok).toBe(false);
    expect((await verifyTicket(await forge(null), SECRET, 'room-abcd', NOW)).ok).toBe(false);
  });
});

describe('token helpers', () => {
  it('randomToken is 32 random bytes, base64url', () => {
    const a = randomToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fromBase64Url(a)?.byteLength).toBe(32);
    expect(new Set(Array.from({ length: 100 }, () => randomToken())).size).toBe(100);
  });

  it('base64url round-trips and rejects other alphabets', () => {
    const bytes = new Uint8Array([0, 255, 254, 62, 63, 1]);
    expect(Array.from(fromBase64Url(toBase64Url(bytes))!)).toEqual(Array.from(bytes));
    expect(fromBase64Url('a+b/')).toBe(null);
    expect(fromBase64Url('a=')).toBe(null);
  });
});
