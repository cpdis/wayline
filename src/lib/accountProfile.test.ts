import { describe, expect, it, vi } from 'vitest';
vi.mock('./supabase', () => ({ supabase: null }));
import { applyAccountProfile, readAccountProfile } from './accountProfile';

const local = { userId: 'usr_1', name: 'Swift Runner', color: '#2563EB' };

describe('account profile', () => {
  it('reads a trimmed name and a known colour', () => {
    expect(readAccountProfile({ wayline_name: '  Colin ', wayline_color: '#059669' })).toEqual({ name: 'Colin', color: '#059669' });
    expect(readAccountProfile({ wayline_name: 'Colin', wayline_color: 'red; x' })).toEqual({ name: 'Colin' });
    expect(readAccountProfile({ wayline_name: '   ' })).toBeNull();
    expect(readAccountProfile({})).toBeNull();
    expect(readAccountProfile(null)).toBeNull();
  });
  it('replaces the local name and colour, keeping id and photo', () => {
    const withPhoto = { ...local, avatar: 'abc/1' };
    expect(applyAccountProfile(withPhoto, { name: 'Colin', color: '#059669' })).toEqual({ ...withPhoto, name: 'Colin', color: '#059669' });
    expect(applyAccountProfile(local, { name: 'Colin' })).toEqual({ ...local, name: 'Colin' });
  });
  it('returns the same object when nothing changes', () => {
    expect(applyAccountProfile(local, { name: 'Swift Runner', color: '#2563EB' })).toBe(local);
  });
});
