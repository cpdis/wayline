import React, { useState } from 'react';
import { Check, KeyRound, User, X } from 'lucide-react';
import type { ApiKeysConfig, UserProfile } from '../types/route';
import { COLLABORATOR_COLORS } from '../lib/config';

interface SetupModalProps {
  open: boolean;
  onClose: () => void;
  profile: UserProfile;
  apiKeys: ApiKeysConfig;
  onSaveProfile: (profile: UserProfile) => void;
  onSaveApiKeys: (keys: ApiKeysConfig) => void;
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
  const [liveblocksPublicKey, setLiveblocksPublicKey] = useState(apiKeys.liveblocksPublicKey);
  const [stadiaApiKey, setStadiaApiKey] = useState(apiKeys.stadiaApiKey);
  const [mapboxToken, setMapboxToken] = useState(apiKeys.mapboxToken);

  if (!open) return null;

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    onSaveProfile({
      userId: profile.userId,
      name: name.trim() || profile.name,
      color,
    });
    onSaveApiKeys({
      liveblocksPublicKey: liveblocksPublicKey.trim(),
      stadiaApiKey: stadiaApiKey.trim(),
      mapboxToken: mapboxToken.trim(),
    });
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label="Profile and Cloud Setup"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSave}
      >
        <div className="modal-header">
          <h2>Profile &amp; Cloud Setup</h2>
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

          {/* Liveblocks Cloud */}
          <div className="field-group">
            <div className="field-label">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <KeyRound size={14} /> Liveblocks Public Key
              </span>
              {liveblocksPublicKey.trim() ? (
                <span className="status-pill ok">Liveblocks Cloud Active</span>
              ) : (
                <span className="status-pill warn">Local Multi-Tab Fallback</span>
              )}
            </div>
            <input
              id="key-liveblocks-input"
              className="text-input mono"
              value={liveblocksPublicKey}
              onChange={(e) => setLiveblocksPublicKey(e.target.value)}
              placeholder="pk_dev_... or pk_prod_..."
            />
            <div className="field-hint">
              Enables real-time multiplayer across different computers &amp; networks. Free at{' '}
              <a href="https://liveblocks.io/dashboard" target="_blank" rel="noreferrer">
                liveblocks.io/dashboard
              </a>{' '}
              (or set <code>VITE_LIVEBLOCKS_PUBLIC_KEY</code> in <code>.env.local</code>).
            </div>
          </div>

          {/* Stadia Maps (Valhalla) */}
          <div className="field-group">
            <div className="field-label">
              <span>Stadia Maps API Key (Valhalla Routing + Outdoors)</span>
              {stadiaApiKey.trim() ? (
                <span className="status-pill ok">Configured</span>
              ) : (
                <span className="status-pill muted">Public Valhalla Fallback</span>
              )}
            </div>
            <input
              id="key-stadia-input"
              className="text-input mono"
              value={stadiaApiKey}
              onChange={(e) => setStadiaApiKey(e.target.value)}
              placeholder="Optional Stadia Maps API key"
            />
            <div className="field-hint">
              Powers Trail/Direct Valhalla routing, DEM elevation profiles, and Stadia Outdoors tiles.
              Free tier (200k credits/mo) at{' '}
              <a href="https://client.stadiamaps.com/dashboard/" target="_blank" rel="noreferrer">
                client.stadiamaps.com
              </a>
              .
            </div>
          </div>

          {/* Mapbox */}
          <div className="field-group">
            <div className="field-label">
              <span>Mapbox Access Token (Outdoors v12 &amp; Satellite)</span>
              {mapboxToken.trim() ? (
                <span className="status-pill ok">Configured</span>
              ) : (
                <span className="status-pill muted">OpenFreeMap / Esri Fallback</span>
              )}
            </div>
            <input
              id="key-mapbox-input"
              className="text-input mono"
              value={mapboxToken}
              onChange={(e) => setMapboxToken(e.target.value)}
              placeholder="pk.eyJ1..."
            />
            <div className="field-hint">
              Unlocks Mapbox Outdoors v12 &amp; Satellite Streets tiles. Free tier at{' '}
              <a href="https://account.mapbox.com/access-tokens/" target="_blank" rel="noreferrer">
                account.mapbox.com
              </a>
              . Keys entered here stay saved only in your browser&apos;s local storage.
            </div>
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="hud-btn" onClick={onClose}>
            Cancel
          </button>
          <button id="save-setup-btn" type="submit" className="hud-btn primary">
            <Check size={14.5} />
            <span>Save &amp; Apply</span>
          </button>
        </div>
      </form>
    </div>
  );
}
