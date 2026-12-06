import React, { useEffect, useState } from 'react';
import { Check, ChevronDown, ChevronRight, KeyRound, ShieldCheck, User, X } from 'lucide-react';
import type { ApiKeysConfig, UserProfile } from '../types/route';
import { COLLABORATOR_COLORS, getBuiltInKeyStatus, loadCustomApiKeys } from '../lib/config';

interface SetupModalProps {
  open: boolean;
  onClose: () => void;
  profile: UserProfile;
  apiKeys: ApiKeysConfig;
  onSaveProfile: (profile: UserProfile) => void;
  onSaveApiKeys: (customOverrides: ApiKeysConfig) => void;
}

export function SetupModal({
  open,
  onClose,
  profile,
  apiKeys,
  onSaveProfile,
  onSaveApiKeys,
}: SetupModalProps) {
  const [name, setName] = useState(profile.name);
  const [color, setColor] = useState(profile.color);

  // Only edit user-entered localStorage overrides — never expose built-in production keys
  const builtIn = getBuiltInKeyStatus();
  const [customLiveblocks, setCustomLiveblocks] = useState('');
  const [customStadia, setCustomStadia] = useState('');
  const [customMapbox, setCustomMapbox] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(profile.name);
    setColor(profile.color);
    const custom = loadCustomApiKeys();
    setCustomLiveblocks(custom.liveblocksPublicKey);
    setCustomStadia(custom.stadiaApiKey);
    setCustomMapbox(custom.mapboxToken);
    // Expand custom keys automatically only if no built-in Liveblocks key is configured (local dev)
    setShowAdvanced(
      !builtIn.liveblocks ||
        Boolean(custom.liveblocksPublicKey || custom.stadiaApiKey || custom.mapboxToken)
    );
  }, [open, profile.name, profile.color, builtIn.liveblocks]);

  if (!open) return null;

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    onSaveProfile({
      userId: profile.userId,
      name: name.trim() || profile.name,
      color,
    });
    onSaveApiKeys({
      liveblocksPublicKey: customLiveblocks.trim(),
      stadiaApiKey: customStadia.trim(),
      mapboxToken: customMapbox.trim(),
    });
    onClose();
  };

  const hasLiveblocks = Boolean(customLiveblocks.trim() || builtIn.liveblocks);
  const hasStadia = Boolean(customStadia.trim() || builtIn.stadia);
  const hasMapbox = Boolean(customMapbox.trim() || builtIn.mapbox);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label="Profile and Settings"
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
                <User size={14} /> Your Display Name &amp; Cursor Color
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

          <hr style={{ border: 0, borderTop: '1px solid var(--border-hairline)', margin: 0 }} />

          {/* Built-in Services Status (no keys exposed) */}
          <div className="field-group">
            <div className="field-label">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <ShieldCheck size={14} /> Connected Services
              </span>
            </div>
            <div className="info-box" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>Real-time Multiplayer</span>
                <span className={`status-pill ${hasLiveblocks ? 'ok' : 'warn'}`}>
                  {hasLiveblocks ? 'Liveblocks Cloud' : 'Local Multi-Tab'}
                </span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>Trail &amp; Road Routing</span>
                <span className={`status-pill ${hasStadia ? 'ok' : 'muted'}`}>
                  {hasStadia ? 'Stadia Valhalla' : 'Public Valhalla'}
                </span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>Outdoors &amp; Satellite Maps</span>
                <span className={`status-pill ${hasMapbox || hasStadia ? 'ok' : 'muted'}`}>
                  {hasMapbox ? 'Mapbox + Stadia' : hasStadia ? 'Stadia Maps' : 'OpenFreeMap'}
                </span>
              </div>
              {builtIn.liveblocks && (
                <div style={{ fontSize: 11.5, color: 'var(--ink-500)', paddingTop: 2 }}>
                  Everything is pre-configured for this site — friends don&apos;t need any accounts
                  or API keys to collaborate.
                </div>
              )}
            </div>
          </div>

          {/* Optional Advanced API Key Overrides (collapsed by default on hosted site) */}
          <div className="field-group">
            <button
              type="button"
              className="hud-btn"
              style={{
                justifyContent: 'flex-start',
                padding: '0 4px',
                height: 26,
                fontSize: 12,
                color: 'var(--ink-500)',
              }}
              onClick={() => setShowAdvanced((v) => !v)}
            >
              {showAdvanced ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <KeyRound size={13} />
              <span>Advanced: Override API keys locally</span>
            </button>

            {showAdvanced && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 6 }}>
                <div className="field-group">
                  <div className="field-label">
                    <span>Liveblocks Public Key Override</span>
                    {apiKeys.liveblocksPublicKey && !customLiveblocks && (
                      <span className="status-pill muted">Using site default</span>
                    )}
                  </div>
                  <input
                    id="key-liveblocks-input"
                    className="text-input mono"
                    value={customLiveblocks}
                    onChange={(e) => setCustomLiveblocks(e.target.value)}
                    placeholder={
                      builtIn.liveblocks
                        ? 'Leave blank to use site default'
                        : 'pk_dev_... or pk_prod_...'
                    }
                  />
                </div>

                <div className="field-group">
                  <div className="field-label">
                    <span>Stadia Maps API Key Override</span>
                    {apiKeys.stadiaApiKey && !customStadia && (
                      <span className="status-pill muted">Using site default</span>
                    )}
                  </div>
                  <input
                    id="key-stadia-input"
                    className="text-input mono"
                    value={customStadia}
                    onChange={(e) => setCustomStadia(e.target.value)}
                    placeholder={
                      builtIn.stadia ? 'Leave blank to use site default' : 'Optional Stadia key'
                    }
                  />
                </div>

                <div className="field-group">
                  <div className="field-label">
                    <span>Mapbox Access Token Override</span>
                    {apiKeys.mapboxToken && !customMapbox && (
                      <span className="status-pill muted">Using site default</span>
                    )}
                  </div>
                  <input
                    id="key-mapbox-input"
                    className="text-input mono"
                    value={customMapbox}
                    onChange={(e) => setCustomMapbox(e.target.value)}
                    placeholder={
                      builtIn.mapbox ? 'Leave blank to use site default' : 'Optional pk.eyJ1...'
                    }
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="hud-btn" onClick={onClose}>
            Cancel
          </button>
          <button id="save-setup-btn" type="submit" className="hud-btn primary">
            <Check size={14.5} />
            <span>Save</span>
          </button>
        </div>
      </form>
    </div>
  );
}
