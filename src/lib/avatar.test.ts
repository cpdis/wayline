import { describe, expect, it } from 'vitest';
import type { UserProfile } from '../types/route';
import { avatarErrorMessage, avatarServiceFromResponse, withAccountAvatar } from './avatar';

const REF = `${'ab'.repeat(16)}/0123456789abcdef`;
const OTHER_REF = `${'cd'.repeat(16)}/fedcba9876543210`;

describe('avatarServiceFromResponse', () => {
  it('reads the account photo, or none', () => {
    expect(avatarServiceFromResponse(200, { avatar: REF })).toEqual({ state: 'ready', avatar: REF });
    expect(avatarServiceFromResponse(200, { avatar: null })).toEqual({ state: 'ready', avatar: null });
  });

  it('drops a ref that is not well formed rather than trusting it', () => {
    expect(avatarServiceFromResponse(200, { avatar: 'https://evil.example/a.jpg' })).toEqual({
      state: 'ready',
      avatar: null,
    });
  });

  it('knows a sign-in is needed where photos exist', () => {
    expect(avatarServiceFromResponse(401, { error: 'Sign in required', code: 'sign_in_required' })).toEqual({
      state: 'signed-out',
    });
  });

  it('treats every other answer as no photos on this host', () => {
    const unavailable = { state: 'unavailable' };
    // Vercel has no such route; a Worker without the bucket answers 503; SPA fallbacks are HTML.
    expect(avatarServiceFromResponse(404, { error: 'Not found' })).toEqual(unavailable);
    expect(avatarServiceFromResponse(503, { code: 'avatars_unconfigured' })).toEqual(unavailable);
    expect(avatarServiceFromResponse(200, null)).toEqual(unavailable);
    expect(avatarServiceFromResponse(200, {})).toEqual(unavailable);
    expect(avatarServiceFromResponse(401, { code: 'something_else' })).toEqual(unavailable);
    expect(avatarServiceFromResponse(500, { avatar: REF })).toEqual(unavailable);
  });
});

describe('withAccountAvatar', () => {
  const local: UserProfile = { userId: 'usr_1', name: 'Zoë', color: '#16A34A' };
  const withPhoto: UserProfile = { ...local, avatar: REF };

  it('applies what the server says, including a photo changed on another device', () => {
    expect(withAccountAvatar(local, { state: 'ready', avatar: REF })).toEqual(withPhoto);
    expect(withAccountAvatar(withPhoto, { state: 'ready', avatar: OTHER_REF })).toEqual({ ...local, avatar: OTHER_REF });
    expect(withAccountAvatar(withPhoto, { state: 'ready', avatar: null })).toEqual(local);
  });

  it('drops the photo on sign-out', () => {
    const result = withAccountAvatar(withPhoto, { state: 'signed-out' });
    expect(result).toEqual(local);
    expect('avatar' in result).toBe(false);
  });

  it('keeps the stored copy while the answer is unknown or photos are unavailable', () => {
    expect(withAccountAvatar(withPhoto, { state: 'unknown' })).toBe(withPhoto);
    expect(withAccountAvatar(withPhoto, { state: 'unavailable' })).toBe(withPhoto);
  });

  it('returns the same object when nothing changes, so it is safe to memoise on', () => {
    expect(withAccountAvatar(withPhoto, { state: 'ready', avatar: REF })).toBe(withPhoto);
    expect(withAccountAvatar(local, { state: 'ready', avatar: null })).toBe(local);
    expect(withAccountAvatar(local, { state: 'signed-out' })).toBe(local);
  });
});

describe('avatarErrorMessage', () => {
  it('says what to do for the refusals a person can act on', () => {
    expect(avatarErrorMessage(401)).toMatch(/sign in/i);
    expect(avatarErrorMessage(413)).toMatch(/too large/i);
    expect(avatarErrorMessage(415)).toMatch(/could not be used/i);
    expect(avatarErrorMessage(429)).toMatch(/wait/i);
    expect(avatarErrorMessage(500)).toMatch(/try again/i);
  });
});
