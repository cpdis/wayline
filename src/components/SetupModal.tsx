import React, { useEffect, useState } from 'react';
import { Check, Monitor, Moon, Sun, User, X } from 'lucide-react';
import type { UserProfile } from '../types/route';
import { COLLABORATOR_COLORS } from '../lib/config';
import type { EffectiveTheme, ThemePreference } from '../lib/theme';
import type { ConnectionState, SyncTransportMode } from '../sync/RoomContext';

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
}: SetupModalProps) {
  const [name, setName] = useState(profile.name);
  const [color, setColor] = useState(profile.color);

  useEffect(() => {
    if (!open) return;
    setName(profile.name);
    setColor(profile.color);
  }, [open, profile.name, profile.color]);

  if (!open) return null;

  const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine;
  const statusTone: 'green' | 'yellow' | 'red' = !isOnline
    ? 'red'
    : transportMode === 'liveblocks' && connectionState === 'connected'
      ? 'green'
      : 'yellow';

  const statusText =
    statusTone === 'green'
      ? 'Live sync connected'
      : statusTone === 'red'
        ? 'Offline'
        : transportMode === 'liveblocks'
          ? 'Reconnecting…'
          : 'Local multi-tab mode';

  const statusDotColor =
    statusTone === 'green'
      ? 'var(--success)'
      : statusTone === 'red'
        ? 'var(--danger)'
        : 'var(--warning)';

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    onSaveProfile({
      userId: profile.userId,
      name: name.trim() || profile.name,
      color,
    });
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-card"
        style={{ maxWidth: 400 }}
        role="dialog"
        aria-modal="true"
        aria-label="Profile & Settings"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSave}
      >
        <div className="modal-header">
          <h2>Profile &amp; Settings</h2>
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
          {/* Identity */}
          <div className="field-group">
            <div className="field-label">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <User size={14} /> Display Name &amp; Color
              </span>
            </div>
            <input
              id="profile-name-input"
              className="text-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Your name"
            />
            <div className="color-swatches" style={{ marginTop: 4 }}>
              {COLLABORATOR_COLORS.map((swatch) => (
                <button
                  key={swatch}
                  type="button"
                  className={`color-swatch ${color === swatch ? 'selected' : ''}`}
                  style={{ backgroundColor: swatch }}
                  onClick={() => setColor(swatch)}
                  aria-label={`Select cursor color ${swatch}`}
                />
              ))}
            </div>
          </div>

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
            <span style={{ fontWeight: 500, color: 'var(--ink-800)' }}>Sync Status</span>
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
        </div>

        <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
          <a
            href="/privacy"
            className="field-hint"
            style={{ textDecoration: 'none', color: 'var(--ink-500)', fontWeight: 500 }}
          >
            Privacy
          </a>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button type="button" className="hud-btn" onClick={onClose}>
              Cancel
            </button>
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
