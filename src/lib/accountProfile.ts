import type { UserProfile } from '../types/route';
import { supabase } from './supabase';

/**
 * The display name and colour travel with the account (Supabase user metadata), so signing in on
 * a new browser or tab picks up the name chosen elsewhere instead of a random "Swift Runner".
 * Metadata is user-editable and used only for display, never for access decisions.
 */
export interface AccountProfile {
  name: string;
  color?: string;
}

const NAME_KEY = 'wayline_name';
const COLOR_KEY = 'wayline_color';
const MAX_NAME = 40;

export function readAccountProfile(metadata: Record<string, unknown> | null | undefined): AccountProfile | null {
  const raw = metadata?.[NAME_KEY];
  if (typeof raw !== 'string') return null;
  const name = raw.trim().slice(0, MAX_NAME);
  if (!name) return null;
  const color = metadata?.[COLOR_KEY];
  return typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)
    ? { name, color }
    : { name };
}

/** The local profile with the account's name and colour applied, or the same object when nothing changes. */
export function applyAccountProfile(local: UserProfile, account: AccountProfile): UserProfile {
  const color = account.color ?? local.color;
  if (local.name === account.name && local.color === color) return local;
  return { ...local, name: account.name, color };
}

/** Saves the name and colour to the signed-in account. Failures are silent: the local copy still works. */
export async function saveAccountProfile(profile: Pick<UserProfile, 'name' | 'color'>): Promise<void> {
  if (!supabase) return;
  try {
    await supabase.auth.updateUser({ data: { [NAME_KEY]: profile.name.trim().slice(0, MAX_NAME), [COLOR_KEY]: profile.color } });
  } catch {
    // Offline or signed out: the next save or sign-in tries again.
  }
}

/** Fresh metadata from the server (the cached session can predate a change made on another device). */
export async function fetchAccountProfile(): Promise<AccountProfile | null | undefined> {
  if (!supabase) return undefined;
  try {
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user) return undefined;
    return readAccountProfile(data.user.user_metadata);
  } catch {
    return undefined;
  }
}
