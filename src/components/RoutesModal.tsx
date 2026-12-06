import React, { useState } from 'react';
import type { User } from '@supabase/supabase-js';
import {
  Bike,
  Check,
  Cloud,
  Footprints,
  Link2,
  LogOut,
  Mail,
  Pin,
  Plus,
  RefreshCw,
  Route,
  Trash2,
  X,
} from 'lucide-react';
import type { DistanceUnit } from '../types/route';
import type { SavedRouteSummary } from '../lib/savedRoutes';
import { formatDistance, formatElevation } from '../lib/geo';

interface RoutesModalProps {
  open: boolean;
  onClose: () => void;
  currentRoomId: string;
  routes: SavedRouteSummary[];
  unit: DistanceUnit;
  user: User | null;
  authLoading: boolean;
  syncing: boolean;
  isCloudEnabled: boolean;
  onSelectRoom: (roomId: string) => void;
  onCreateNewRoom: () => void;
  onTogglePin: (roomId: string) => void;
  onRemoveRoute: (roomId: string) => void;
  onSendMagicLink: (email: string) => Promise<{ error: string | null }>;
  onVerifyEmailCode: (email: string, code: string) => Promise<{ error: string | null }>;
  onSignOut: () => Promise<void>;
  onRefreshCloud: () => Promise<void>;
  onNotify: (message: string) => void;
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function RoutesModal({
  open,
  onClose,
  currentRoomId,
  routes,
  unit,
  user,
  authLoading,
  syncing,
  isCloudEnabled,
  onSelectRoom,
  onCreateNewRoom,
  onTogglePin,
  onRemoveRoute,
  onSendMagicLink,
  onVerifyEmailCode,
  onSignOut,
  onRefreshCloud,
  onNotify,
}: RoutesModalProps) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sentToEmail, setSentToEmail] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  if (!open) return null;

  const handleSendLink = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setBusy(true);
    try {
      const res = await onSendMagicLink(email);
      if (res.error) {
        setAuthError(res.error);
      } else {
        const clean = email.trim().toLowerCase();
        setSentToEmail(clean);
        setCode('');
        onNotify(`Magic link & code sent to ${clean}`);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sentToEmail) return;
    setAuthError(null);
    setBusy(true);
    try {
      const res = await onVerifyEmailCode(sentToEmail, code);
      if (res.error) {
        setAuthError(res.error);
      } else {
        setSentToEmail(null);
        setEmail('');
        setCode('');
        onNotify('Signed in — your saved routes are now synced!');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleCopyRoomLink = async (roomId: string) => {
    const shareUrl = `${window.location.origin}/r/${roomId}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
      onNotify('Route link copied to clipboard');
    } catch {
      onNotify(`Route link: ${shareUrl}`);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        style={{ maxWidth: 520 }}
        role="dialog"
        aria-modal="true"
        aria-label="My Saved Routes"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Route size={17} style={{ color: 'var(--accent)' }} />
            <h2>My Routes</h2>
            {routes.length > 0 && (
              <span className="status-pill muted mono">{routes.length}</span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              id="create-new-route-btn"
              type="button"
              className="hud-btn primary"
              style={{ height: 30, padding: '0 10px', fontSize: 12.5 }}
              onClick={() => {
                onCreateNewRoom();
                onClose();
              }}
            >
              <Plus size={14} />
              <span>New Route</span>
            </button>
            <button
              type="button"
              className="hud-btn icon-only"
              onClick={onClose}
              aria-label="Close saved routes"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="modal-body" style={{ gap: 14 }}>
          {/* Optional Passwordless Cloud Sync Card */}
          {isCloudEnabled && (
            <div className="sync-card">
              {authLoading ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
                  <div className="spinner" style={{ width: 14, height: 14, borderWidth: 2 }} />
                  <span style={{ color: 'var(--ink-500)' }}>Checking cloud sync…</span>
                </div>
              ) : user ? (
                <div className="sync-signed-in-row">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 999,
                        backgroundColor: 'var(--success)',
                        boxShadow: '0 0 0 3px var(--success-soft)',
                        flexShrink: 0,
                      }}
                    />
                    <div style={{ minWidth: 0 }}>
                      <div
                        style={{
                          fontSize: 12.5,
                          fontWeight: 600,
                          color: 'var(--ink-950)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {user.email}
                      </div>
                      <div className="field-hint">
                        {syncing ? 'Syncing routes…' : 'Routes synced across your devices'}
                      </div>
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="hud-btn icon-only"
                      style={{ width: 28, height: 28 }}
                      onClick={() => void onRefreshCloud()}
                      title="Refresh synced routes"
                    >
                      <RefreshCw size={13.5} className={syncing ? 'spin-icon' : ''} />
                    </button>
                    <button
                      id="sign-out-btn"
                      type="button"
                      className="hud-btn"
                      style={{ height: 28, padding: '0 8px', fontSize: 12 }}
                      onClick={() => {
                        void onSignOut();
                        onNotify('Signed out — routes remain saved on this device');
                      }}
                    >
                      <LogOut size={13} />
                      <span>Sign out</span>
                    </button>
                  </div>
                </div>
              ) : sentToEmail ? (
                <form onSubmit={handleVerifyCode} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 600, color: 'var(--ink-950)' }}>
                      <Mail size={14} style={{ color: 'var(--accent)' }} />
                      <span>Check {sentToEmail}</span>
                    </div>
                    <button
                      type="button"
                      className="hud-btn"
                      style={{ height: 24, padding: '0 7px', fontSize: 11.5 }}
                      onClick={() => {
                        setSentToEmail(null);
                        setAuthError(null);
                      }}
                    >
                      Change
                    </button>
                  </div>
                  <div className="field-hint">
                    Tap the magic link in your email, or enter the 6-digit code below:
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      id="otp-code-input"
                      className="text-input mono"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={8}
                      value={code}
                      onChange={(e) => setCode(e.target.value)}
                      placeholder="123456"
                      style={{ letterSpacing: '0.18em', fontWeight: 600 }}
                    />
                    <button
                      id="verify-otp-btn"
                      type="submit"
                      className="hud-btn primary"
                      style={{ height: 36, flexShrink: 0 }}
                      disabled={busy || code.trim().length < 6}
                    >
                      <Check size={14} />
                      <span>{busy ? 'Verifying…' : 'Verify'}</span>
                    </button>
                  </div>
                  {authError && (
                    <div style={{ fontSize: 12, color: 'var(--danger)' }}>{authError}</div>
                  )}
                </form>
              ) : (
                <form onSubmit={handleSendLink} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 600, color: 'var(--ink-950)' }}>
                    <Cloud size={14} style={{ color: 'var(--accent)' }} />
                    <span>Sync routes across phone &amp; desktop</span>
                  </div>
                  <div className="field-hint">
                    No password needed — we&apos;ll email a 1-tap magic link and 6-digit code.
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      id="magic-link-email-input"
                      type="email"
                      className="text-input"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="you@example.com"
                      autoComplete="email"
                    />
                    <button
                      id="send-magic-link-btn"
                      type="submit"
                      className="hud-btn primary"
                      style={{ height: 36, flexShrink: 0 }}
                      disabled={busy || !email.trim()}
                    >
                      <Mail size={14} />
                      <span>{busy ? 'Sending…' : 'Send Link'}</span>
                    </button>
                  </div>
                  {authError && (
                    <div style={{ fontSize: 12, color: 'var(--danger)' }}>{authError}</div>
                  )}
                </form>
              )}
            </div>
          )}

          {/* Saved Routes List */}
          {routes.length === 0 ? (
            <div className="info-box" style={{ textAlign: 'center', padding: '24px 16px' }}>
              <div style={{ fontWeight: 600, color: 'var(--ink-950)', marginBottom: 4 }}>
                No saved routes yet
              </div>
              <div className="field-hint">
                Tap two points on the map to start planning — Wayline automatically saves your
                routes here so you can work on them over time.
              </div>
            </div>
          ) : (
            <div className="saved-routes-list">
              {routes.map((r) => {
                const isCurrent = r.roomId === currentRoomId;
                return (
                  <div
                    key={r.roomId}
                    className={`saved-route-row ${isCurrent ? 'current' : ''}`}
                    onClick={() => {
                      if (!isCurrent) onSelectRoom(r.roomId);
                      onClose();
                    }}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        if (!isCurrent) onSelectRoom(r.roomId);
                        onClose();
                      }
                    }}
                  >
                    <div className="saved-route-icon">
                      {r.sport === 'bike' ? <Bike size={15} /> : <Footprints size={15} />}
                    </div>

                    <div className="saved-route-info">
                      <div className="saved-route-title-row">
                        <span className="saved-route-title">{r.title}</span>
                        {isCurrent && <span className="status-pill ok">Current</span>}
                        {r.pinned && (
                          <Pin
                            size={11.5}
                            style={{ color: 'var(--accent)', flexShrink: 0 }}
                            aria-label="Pinned"
                          />
                        )}
                      </div>
                      <div className="saved-route-meta mono">
                        <span>{formatDistance(r.distanceMeters, unit)}</span>
                        <span>·</span>
                        <span>↗ {formatElevation(r.ascentMeters, unit)}</span>
                        <span>·</span>
                        <span>{r.waypointCount} pts</span>
                        {r.updatedAt && (
                          <>
                            <span>·</span>
                            <span>{formatRelativeTime(r.updatedAt)}</span>
                          </>
                        )}
                      </div>
                    </div>

                    <div
                      className="saved-route-actions"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className={`hud-btn icon-only ${r.pinned ? 'active-accent' : ''}`}
                        style={{ width: 28, height: 28 }}
                        onClick={() => onTogglePin(r.roomId)}
                        title={r.pinned ? 'Unpin route' : 'Pin route to top'}
                      >
                        <Pin size={13.5} />
                      </button>
                      <button
                        type="button"
                        className="hud-btn icon-only"
                        style={{ width: 28, height: 28 }}
                        onClick={() => void handleCopyRoomLink(r.roomId)}
                        title="Copy shareable route link"
                      >
                        <Link2 size={13.5} />
                      </button>
                      <button
                        type="button"
                        className="hud-btn icon-only danger"
                        style={{ width: 28, height: 28 }}
                        onClick={() => {
                          onRemoveRoute(r.roomId);
                          onNotify(`Removed "${r.title}" from saved list`);
                        }}
                        title="Remove from saved routes"
                      >
                        <Trash2 size={13.5} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
