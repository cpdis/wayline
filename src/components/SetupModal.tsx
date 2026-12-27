import React, { useEffect, useRef, useState } from 'react';
import { Camera, Check, LogOut, Monitor, Moon, Sun, X } from 'lucide-react';
import type { DistanceUnit, FlatSpeeds, UserProfile } from '../types/route';
import { prepareAvatarImage, removeAvatar, uploadAvatar, useAvatarService } from '../lib/avatar';
import { COLLABORATOR_COLORS } from '../lib/config';
import {
  formatDurationInput,
  formatRideSpeedInput,
  formatRunPaceInput,
  parseRideSpeed,
  parseRunPace,
} from '../lib/paceCard';
import type { EffectiveTheme, ThemePreference } from '../lib/theme';
import { AccountPlanSection } from './AccountPlanSection';
import { AvatarFace } from './AvatarFace';
import { SignInForm } from './SignInForm';

interface SetupModalProps {
  open: boolean;
  onClose: () => void;
  profile: UserProfile;
  themePreference: ThemePreference;
  systemTheme?: EffectiveTheme;
  onChangeTheme: (pref: ThemePreference) => void;
  unit: DistanceUnit;
  onChangeUnit: (unit: DistanceUnit) => void;
  flatSpeeds: FlatSpeeds;
  onChangeFlatSpeeds: (speeds: FlatSpeeds) => void;
  onSaveProfile: (profile: UserProfile) => void;
  /** Asks only for a name and colour, the first time someone shares or comments. */
  nameOnly?: boolean;
  /** Signed-in email, or null. */
  userEmail: string | null;
  /** False where this host has no accounts (no sign-in section then). */
  isCloudEnabled: boolean;
  onSendMagicLink: (email: string) => Promise<{ error: string | null }>;
  onVerifyEmailCode: (email: string, code: string) => Promise<{ error: string | null }>;
  onSignOut: () => void;
  onNotify: (message: string) => void;
}

interface FlatSpeedRowProps {
  id: string;
  label: string;
  suffix: string;
  inputMode: 'numeric' | 'decimal';
  /** The saved value, formatted for the field. */
  saved: string;
  /** Tidies the text as it is typed. */
  tidy?: (text: string) => string;
  /** Saves the text if it is valid; false when it is not. */
  onCommit: (text: string) => boolean;
}

/** Saves as you type, like the rest of Settings. Leaving the field on something invalid restores the saved value. */
function FlatSpeedRow({ id, label, suffix, inputMode, saved, tidy, onCommit }: FlatSpeedRowProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  return (
    <div className="settings-row">
      <label className="settings-row-label" htmlFor={id}>
        {label}
      </label>
      <span className="pace-input-row settings-speed-field">
        <input
          id={id}
          className="text-input mono"
          inputMode={inputMode}
          autoComplete="off"
          value={draft ?? saved}
          aria-invalid={invalid}
          onChange={(e) => {
            const text = tidy ? tidy(e.target.value) : e.target.value;
            setDraft(text);
            setInvalid(!onCommit(text));
          }}
          onBlur={() => {
            setDraft(null);
            setInvalid(false);
          }}
        />
        <span className="pace-unit-suffix">{suffix}</span>
      </span>
    </div>
  );
}

export function SetupModal({
  open,
  onClose,
  profile,
  themePreference,
  onChangeTheme,
  unit,
  onChangeUnit,
  flatSpeeds,
  onChangeFlatSpeeds,
  onSaveProfile,
  nameOnly = false,
  userEmail,
  isCloudEnabled,
  onSendMagicLink,
  onVerifyEmailCode,
  onSignOut,
  onNotify,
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
    if (!open || !nameOnly) return;
    const isCoarsePointer =
      typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
    if (isCoarsePointer) return;
    const el = nameInputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
  }, [open, nameOnly]);

  if (!open) return null;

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
  const canChangePhoto = !nameOnly && photo.state === 'ready';

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-card"
        style={{ maxWidth: 400 }}
        role="dialog"
        aria-modal="true"
        aria-label={nameOnly ? 'Your name and colour' : 'Settings'}
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSave}
      >
        <div className="modal-header">
          <h2>{nameOnly ? 'Your name and colour' : 'Settings'}</h2>
          <button
            type="button"
            className="hud-btn icon-only"
            onClick={onClose}
            aria-label="Close"
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {nameOnly && (
            <p className="welcome-subtitle">Shown to others next to your cursor and comments.</p>
          )}

          {/* Identity: photo (tap to change), name, colour */}
          <div className="field-group">
            <div className="profile-name-row">
              {canChangePhoto ? (
                <button
                  id="profile-photo-btn"
                  type="button"
                  className="profile-avatar-preview profile-avatar-btn"
                  style={{ backgroundColor: color }}
                  onClick={() => photoInputRef.current?.click()}
                  disabled={photoBusy}
                  title={photoRef ? 'Change photo' : 'Add a photo'}
                  aria-label={photoRef ? 'Change photo' : 'Add a photo'}
                >
                  <AvatarFace name={name || profile.name} avatar={photoRef} />
                  <span className="profile-avatar-badge" aria-hidden="true">
                    {photoBusy ? <span className="spinner" style={{ width: 9, height: 9, borderWidth: 1.5 }} /> : <Camera size={11} strokeWidth={2.4} />}
                  </span>
                </button>
              ) : (
                <div className="profile-avatar-preview" style={{ backgroundColor: color }} aria-hidden="true">
                  <AvatarFace name={name || profile.name} avatar={photoRef} />
                </div>
              )}
              <input
                ref={nameInputRef}
                id="profile-name-input"
                className="text-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Your name"
                aria-label="Your name"
                maxLength={32}
              />
            </div>
            {canChangePhoto && (
              <input
                ref={photoInputRef}
                id="profile-photo-input"
                type="file"
                accept="image/*"
                hidden
                onChange={handlePickPhoto}
              />
            )}
            <div className="profile-color-row">
              <div className="color-swatches" role="group" aria-label="Your colour">
                {COLLABORATOR_COLORS.map((swatch) => (
                  <button
                    key={swatch}
                    type="button"
                    className={`color-swatch ${color === swatch ? 'selected' : ''}`}
                    style={{ backgroundColor: swatch }}
                    onClick={() => setColor(swatch)}
                    aria-label={`Colour ${swatch}`}
                    aria-pressed={color === swatch}
                  >
                    {color === swatch && <Check size={14} strokeWidth={3} aria-hidden="true" />}
                  </button>
                ))}
              </div>
              {canChangePhoto && photoRef && (
                <button
                  id="profile-photo-remove-btn"
                  type="button"
                  className="settings-link-btn muted"
                  onClick={handleRemovePhoto}
                  disabled={photoBusy}
                >
                  Remove photo
                </button>
              )}
            </div>
            {photoError && (
              <div className="field-hint profile-photo-error" role="alert">
                {photoError}
              </div>
            )}
          </div>

          {!nameOnly && (
            <>
              {/* Appearance (3-state: System / Light / Dark) on one row */}
              <div className="settings-row">
                <span className="settings-row-label">Appearance</span>
                <div
                  className="segmented"
                  role="radiogroup"
                  aria-label="Appearance"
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
                        onClick={() => onChangeTheme(id)}
                      >
                        <Icon size={13.5} />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="settings-row">
                <span className="settings-row-label">Distances</span>
                <div className="segmented" role="radiogroup" aria-label="Distances">
                  {(
                    [
                      { id: 'km', label: 'Kilometres' },
                      { id: 'mi', label: 'Miles' },
                    ] as const
                  ).map(({ id, label }) => (
                    <button
                      key={id}
                      id={`unit-${id}-btn`}
                      type="button"
                      role="radio"
                      aria-checked={unit === id}
                      className={`seg-item ${unit === id ? 'active' : ''}`}
                      onClick={() => onChangeUnit(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <FlatSpeedRow
                id="run-pace-input"
                label="Run pace on the flat"
                suffix={`/${unit}`}
                inputMode="numeric"
                saved={formatRunPaceInput(flatSpeeds.runSecondsPerKm, unit)}
                tidy={formatDurationInput}
                onCommit={(text) => {
                  const runSecondsPerKm = parseRunPace(text, unit);
                  if (runSecondsPerKm === null) return false;
                  onChangeFlatSpeeds({ ...flatSpeeds, runSecondsPerKm });
                  return true;
                }}
              />
              <FlatSpeedRow
                id="ride-speed-input"
                label="Ride speed on the flat"
                suffix={unit === 'mi' ? 'mph' : 'km/h'}
                inputMode="decimal"
                saved={formatRideSpeedInput(flatSpeeds.rideKmh, unit)}
                onCommit={(text) => {
                  const rideKmh = parseRideSpeed(text, unit);
                  if (rideKmh === null) return false;
                  onChangeFlatSpeeds({ ...flatSpeeds, rideKmh });
                  return true;
                }}
              />

              {/* Account: who you're signed in as and your plan, or sign in right here. */}
              {isCloudEnabled && (
                <div className="settings-account">
                  <div className="settings-section-title">Account</div>
                  {userEmail ? (
                    <>
                      <div className="settings-account-row">
                        <span className="settings-account-email">{userEmail}</span>
                        <button
                          id="settings-sign-out-btn"
                          type="button"
                          className="settings-link-btn muted"
                          onClick={() => {
                            onSignOut();
                            onClose();
                          }}
                        >
                          <LogOut size={13} />
                          <span>Sign out</span>
                        </button>
                      </div>
                      <AccountPlanSection onLeave={onClose} />
                    </>
                  ) : (
                    <>
                      <SignInForm
                        title="Sign in"
                        hint="Your routes sync across devices and you can add a profile photo."
                        onSendMagicLink={onSendMagicLink}
                        onVerifyEmailCode={onVerifyEmailCode}
                        onNotify={onNotify}
                      />
                      <AccountPlanSection onLeave={onClose} />
                    </>
                  )}
                </div>
              )}
              {!isCloudEnabled && <AccountPlanSection onLeave={onClose} />}
            </>
          )}
        </div>

        <div className="modal-footer" style={{ justifyContent: nameOnly ? 'flex-end' : 'space-between' }}>
          {!nameOnly && (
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
            {!nameOnly && (
              <button type="button" className="hud-btn" onClick={onClose}>
                Cancel
              </button>
            )}
            <button id="save-setup-btn" type="submit" className="hud-btn primary">
              <Check size={14.5} />
              <span>Save</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
