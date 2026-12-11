import React, { useEffect, useRef, useState } from 'react';
import { Camera, Check, Monitor, Moon, Sun, User, X } from 'lucide-react';
import type { UserProfile } from '../types/route';
import { prepareAvatarImage, removeAvatar, uploadAvatar, useAvatarService } from '../lib/avatar';
import { COLLABORATOR_COLORS } from '../lib/config';
import type { EffectiveTheme, ThemePreference } from '../lib/theme';
import type { ConnectionState, SyncTransportMode } from '../sync/RoomContext';
import { AccountPlanSection } from './AccountPlanSection';
import { AvatarFace } from './AvatarFace';

interface SetupModalProps {
  open: boolean;
  onClose: () => void;
  profile: UserProfile;
  themePreference: ThemePreference;
  systemTheme: EffectiveTheme;
  onChangeTheme: (pref: ThemePreference) => void;
  transportMode: SyncTransportMode;
  connectionState: ConnectionState;
  onSaveProfile: (profile: UserProfile) => void;
  welcomeMode?: boolean;
}

export function SetupModal({
  open,
  onClose,
  profile,
  themePreference,
  systemTheme,
  onChangeTheme,
  transportMode,
  connectionState,
  onSaveProfile,
  welcomeMode = false,
}: SetupModalProps) {
  const [name, setName] = useState(profile.name);
  const [color, setColor] = useState(profile.color);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  // The photo is saved the moment it is picked, apart from the Save button: it lives with the
  // account, and App copies it into the profile from the same store.
  const photo = useAvatarService();
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !welcomeMode) return;
    const isCoarsePointer =
      typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
    if (isCoarsePointer) return;
    const el = nameInputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
  }, [open, welcomeMode]);

  if (!open) return null;

  const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine;
  const statusTone: 'green' | 'yellow' | 'red' = !isOnline
    ? 'red'
    : transportMode !== 'local' && connectionState === 'connected'
      ? 'green'
      : 'yellow';

  const statusText =
    statusTone === 'green'
      ? 'Connected'
      : statusTone === 'red'
        ? 'Offline'
        : transportMode !== 'local'
          ? 'Reconnecting…'
          : 'This browser only';

  const statusDotColor =
    statusTone === 'green'
      ? 'var(--success)'
      : statusTone === 'red'
        ? 'var(--danger)'
        : 'var(--warning)';

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    onSaveProfile({
      ...profile,
      name: name.trim() || profile.name,
      color,
    });
    onClose();
  };

  const handlePickPhoto = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Clear the input so picking the same file again still fires a change.
    e.target.value = '';
    if (!file || photoBusy) return;
    setPhotoBusy(true);
    setPhotoError(null);
    try {
      let image: Blob;
      try {
        image = await prepareAvatarImage(file);
      } catch {
        setPhotoError('That file could not be opened as a photo.');
        return;
      }
      const result = await uploadAvatar(image);
      if (!result.ok) setPhotoError(result.message);
    } finally {
      setPhotoBusy(false);
    }
  };

  const handleRemovePhoto = async () => {
    if (photoBusy) return;
    setPhotoBusy(true);
    setPhotoError(null);
    const result = await removeAvatar();
    if (!result.ok) setPhotoError(result.message);
    setPhotoBusy(false);
  };

  const photoRef = photo.state === 'ready' ? photo.avatar : null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-card"
        style={{ maxWidth: 400 }}
        role="dialog"
        aria-modal="true"
        aria-label={welcomeMode ? 'Welcome to Wayline' : 'Settings'}
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSave}
      >
        <div className="modal-header">
          <h2>{welcomeMode ? 'Welcome to Wayline' : 'Settings'}</h2>
          <button
            type="button"
            className="hud-btn icon-only"
            onClick={onClose}
            aria-label="Close modal"
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {welcomeMode && (
            <p className="welcome-subtitle">
              Plan running and riding routes on one map, together, in real time. Pick a name and color
              so the people you plan with can tell your cursor and comments apart.
            </p>
          )}

          {/* Identity */}
          <div className="field-group">
            <div className="field-label">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <User size={14} /> Name and color
              </span>
            </div>
            <div className="profile-name-row">
              <div
                className="profile-avatar-preview"
                style={{ backgroundColor: color }}
                aria-hidden="true"
              >
                <AvatarFace name={name || profile.name} avatar={photoRef} />
              </div>
              <input
                ref={nameInputRef}
                id="profile-name-input"
                className="text-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Your name"
                maxLength={32}
              />
            </div>
            <div className="color-swatches" style={{ marginTop: 6 }}>
              {COLLABORATOR_COLORS.map((swatch) => (
                <button
                  key={swatch}
                  type="button"
                  className={`color-swatch ${color === swatch ? 'selected' : ''}`}
                  style={{ backgroundColor: swatch }}
                  onClick={() => setColor(swatch)}
                  aria-label={`Select cursor color ${swatch}`}
                  aria-pressed={color === swatch}
                >
                  {color === swatch && <Check size={14} strokeWidth={3} aria-hidden="true" />}
                </button>
              ))}
            </div>

            {/* Profile photo: only where this host stores photos, and only for an account. */}
            {!welcomeMode && photo.state === 'ready' && (
              <div className="profile-photo-row">
                <input
                  ref={photoInputRef}
                  id="profile-photo-input"
                  type="file"
                  accept="image/*"
                  hidden
                  onChange={handlePickPhoto}
                />
                <button
                  id="profile-photo-btn"
                  type="button"
                  className="hud-btn"
                  onClick={() => photoInputRef.current?.click()}
                  disabled={photoBusy}
                >
                  <Camera size={14} />
                  <span>{photoBusy ? 'Saving…' : photoRef ? 'Change photo' : 'Add photo'}</span>
                </button>
                {photoRef && (
                  <button
                    id="profile-photo-remove-btn"
                    type="button"
                    className="hud-btn"
                    onClick={handleRemovePhoto}
                    disabled={photoBusy}
                  >
                    Remove
                  </button>
                )}
                {!photoRef && !photoError && (
                  <span className="field-hint">Shown on your avatar to people you plan with.</span>
                )}
              </div>
            )}
            {!welcomeMode && photo.state === 'signed-out' && (
              <div className="field-hint profile-photo-hint">Sign in from My routes to add a profile photo.</div>
            )}
            {photoError && (
              <div className="field-hint profile-photo-error" role="alert">
                {photoError}
              </div>
            )}
          </div>

          {!welcomeMode && (
            <>
              {/* Appearance (3-state: System / Light / Dark) */}
              <div className="field-group">
                <div className="field-label">
                  <span>Appearance</span>
                  {themePreference === 'system' && (
                    <span className="field-hint">
                      System ({systemTheme === 'dark' ? 'Dark' : 'Light'})
                    </span>
                  )}
                </div>
                <div
                  className="segmented"
                  role="radiogroup"
                  aria-label="Color theme"
                  style={{ width: '100%' }}
                >
                  {(
                    [
                      { id: 'system', label: 'System', icon: Monitor },
                      { id: 'light', label: 'Light', icon: Sun },
                      { id: 'dark', label: 'Dark', icon: Moon },
                    ] as const
                  ).map(({ id, label, icon: Icon }) => {
                    const selected = themePreference === id;
                    return (
                      <button
                        key={id}
                        id={`theme-${id}-btn`}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        className={`seg-item ${selected ? 'active' : ''}`}
                        style={{ flex: 1, justifyContent: 'center' }}
                        onClick={() => onChangeTheme(id)}
                      >
                        <Icon size={13.5} />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Wayline Pro: plan and Manage subscription / Upgrade (hidden where billing is absent) */}
              <AccountPlanSection />

              {/* Minimal green / yellow / red service status indicator */}
              <div
                className="info-box"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '10px 12px',
                }}
              >
                <span style={{ fontWeight: 500, color: 'var(--ink-800)' }}>Live collaboration</span>
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 7,
                    fontSize: 12.5,
                    fontWeight: 600,
                    color: 'var(--ink-800)',
                  }}
                >
                  <span
                    style={{
                      width: 9,
                      height: 9,
                      borderRadius: 999,
                      backgroundColor: statusDotColor,
                      boxShadow: `0 0 0 3px color-mix(in srgb, ${statusDotColor} 22%, transparent)`,
                    }}
                  />
                  {statusText}
                </span>
              </div>

            </>
          )}
        </div>

        <div className="modal-footer" style={{ justifyContent: welcomeMode ? 'flex-end' : 'space-between' }}>
          {!welcomeMode && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <a
                href="/privacy"
                className="field-hint"
                style={{ textDecoration: 'none', color: 'var(--ink-500)', fontWeight: 500 }}
              >
                Privacy
              </a>
              <a
                href="/terms"
                className="field-hint"
                style={{ textDecoration: 'none', color: 'var(--ink-500)', fontWeight: 500 }}
              >
                Terms
              </a>
            </div>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {!welcomeMode && (
              <button type="button" className="hud-btn" onClick={onClose}>
                Cancel
              </button>
            )}
            <button id="save-setup-btn" type="submit" className="hud-btn primary">
              <Check size={14.5} />
              <span>{welcomeMode ? 'Start planning' : 'Save'}</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
