import React, { useEffect, useMemo, useRef, useState } from 'react';
import { pointVerb } from '../lib/pointer';
import type { User } from '@supabase/supabase-js';
import {
  Bike,
  Check,
  Cloud,
  CloudOff,
  Copy,
  FileUp,
  Folder,
  Footprints,
  Link2,
  LogOut,
  Mail,
  MoreHorizontal,
  Pin,
  Plus,
  RefreshCw,
  Route,
  Search,
  Tags,
  Trash2,
  X,
} from 'lucide-react';
import type { DistanceUnit, Sport } from '../types/route';
import {
  DEFAULT_LIBRARY_FILTER,
  MAX_FOLDER_LENGTH,
  OTP_CODE_LENGTH,
  distanceBuckets,
  filterSavedRoutes,
  listFolders,
  parseTagInput,
  type DistanceBucketId,
  type FolderFilter,
  type RouteLibraryFilter,
  type SavedRouteSummary,
} from '../lib/savedRoutes';
import { formatDistance, formatElevation } from '../lib/geo';
import { formatRelativeTime } from '../lib/relativeTime';
import { openUpgrade, useBilling } from '../lib/entitlements';
import { TRACK_FILE_ACCEPT } from './TrackFileDrop';

/** Per the plan's tier table, Duplicate is part of the Pro route library. Flip to make it free. */
const DUPLICATE_IS_PRO = true;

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
  onSetRouteLibrary: (roomId: string, patch: { folder?: string | null; tags?: string[] }) => void;
  /** False when the cloud table has no folder/tags columns yet (UI disabled this session). */
  libraryColumns: boolean;
  /** Omit to hide the Import entry point (view-only rooms, hosts without billing). */
  onImportFile?: (file: File) => void;
  /** Omit to hide "Duplicate" (e.g. view-only rooms). Duplicates the current room. */
  onDuplicateCurrent?: () => void;
  onSendMagicLink: (email: string) => Promise<{ error: string | null }>;
  onVerifyEmailCode: (email: string, code: string) => Promise<{ error: string | null }>;
  onSignOut: () => Promise<void>;
  onRefreshCloud: () => Promise<void>;
  onNotify: (message: string) => void;
}

const RESEND_COOLDOWN_MS = 30_000;

/** Auth errors come back as raw provider strings ("Token has expired or is invalid"). */
function friendlyCodeError(raw: string): string {
  if (/rate|too many|security purposes/i.test(raw)) return 'Too many tries. Wait a minute, then try again.';
  if (/expired|invalid|token|otp/i.test(raw)) {
    return "That code didn't work or has expired. Check the digits, or send a new code.";
  }
  if (/network|fetch|failed to/i.test(raw)) return "Couldn't reach the sign-in service. Check your connection and try again.";
  return raw;
}

function friendlySendError(raw: string): string {
  if (/rate|too many|security purposes/i.test(raw)) return 'A code was sent very recently. Wait a minute, then try again.';
  if (/invalid.*email|email.*invalid|valid email/i.test(raw)) return 'That email address doesn\'t look right.';
  if (/network|fetch|failed to/i.test(raw)) return "Couldn't reach the sign-in service. Check your connection and try again.";
  return raw;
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
  onSetRouteLibrary,
  libraryColumns,
  onImportFile,
  onDuplicateCurrent,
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
  const [filter, setFilter] = useState<RouteLibraryFilter>(DEFAULT_LIBRARY_FILTER);
  const [editingRoomId, setEditingRoomId] = useState<string | null>(null);
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const resendIn = Math.max(0, Math.ceil((resendAt - now) / 1000));
  useEffect(() => {
    if (resendAt <= Date.now()) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [resendAt]);
  const [menuRoomId, setMenuRoomId] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [menuPos, setMenuPos] = useState<React.CSSProperties>({});
  // The row menu closes on any press outside it (and on Escape), like a native menu.
  useEffect(() => {
    if (!menuRoomId) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (t?.closest('.route-row-menu, .route-more-btn')) return;
      setMenuRoomId(null);
      setConfirmRemoveId(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setMenuRoomId(null);
        setConfirmRemoveId(null);
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [menuRoomId]);
  const [folderDraft, setFolderDraft] = useState('');
  const [tagsDraft, setTagsDraft] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // Pro-only controls are hidden outright where this host has no billing (Vercel/Liveblocks,
  // an unconfigured Worker): there they could only open an upgrade prompt that cannot appear.
  const { isPro, savedRouteLimit, billingAvailable } = useBilling();
  const showDuplicate = Boolean(onDuplicateCurrent) && (!DUPLICATE_IS_PRO || isPro || billingAvailable);
  const showLibraryEditor = isPro || billingAvailable;

  const folders = useMemo(() => listFolders(routes), [routes]);
  const visibleRoutes = useMemo(
    () => filterSavedRoutes(routes, filter, unit),
    [routes, filter, unit]
  );
  const unsyncedCount = useMemo(() => routes.filter((r) => r.cloudRejected).length, [routes]);
  const filtersActive =
    filter.query.trim() !== '' ||
    filter.folder.kind !== 'all' ||
    filter.sport !== 'all' ||
    filter.distance !== 'all';

  if (!open) return null;

  const folderFilterKey = (f: FolderFilter) =>
    f.kind === 'folder' ? `folder:${f.name.toLowerCase()}` : f.kind;
  const activeFolderKey = folderFilterKey(filter.folder);

  const startEditing = (r: SavedRouteSummary) => {
    if (!isPro) {
      openUpgrade('route-library');
      return;
    }
    setEditingRoomId(r.roomId);
    setFolderDraft(r.folder ?? '');
    setTagsDraft(r.tags.join(', '));
  };

  const saveEditing = (r: SavedRouteSummary) => {
    onSetRouteLibrary(r.roomId, { folder: folderDraft, tags: parseTagInput(tagsDraft) });
    setEditingRoomId(null);
    onNotify(`Updated "${r.title}"`);
  };

  const handleDuplicate = () => {
    if (!onDuplicateCurrent) return;
    if (DUPLICATE_IS_PRO && !isPro) {
      openUpgrade('route-library');
      return;
    }
    onDuplicateCurrent();
    onClose();
  };

  const handleSendLink = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setBusy(true);
    try {
      const res = await onSendMagicLink(email);
      if (res.error) {
        setAuthError(friendlySendError(res.error));
      } else {
        const clean = email.trim().toLowerCase();
        setSentToEmail(clean);
        setCode('');
        setResendAt(Date.now() + RESEND_COOLDOWN_MS);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleResend = async () => {
    if (!sentToEmail || resendIn > 0) return;
    setAuthError(null);
    setBusy(true);
    try {
      const res = await onSendMagicLink(sentToEmail);
      if (res.error) {
        setAuthError(friendlySendError(res.error));
      } else {
        setCode('');
        setResendAt(Date.now() + RESEND_COOLDOWN_MS);
        onNotify(`New code sent to ${sentToEmail}`);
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
        setAuthError(friendlyCodeError(res.error));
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
        aria-label="My routes"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Route size={17} style={{ color: 'var(--accent)' }} />
            <h2>My routes</h2>
            {routes.length > 0 && (
              <span className="status-pill muted mono">{routes.length}</span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {onImportFile && (
              <>
                <input
                  ref={fileInputRef}
                  id="import-route-file-input"
                  type="file"
                  accept={TRACK_FILE_ACCEPT}
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (!file) return;
                    onImportFile(file);
                    onClose();
                  }}
                />
                <button
                  id="import-route-btn"
                  type="button"
                  className="hud-btn"
                  style={{ height: 30, padding: '0 9px', fontSize: 12.5 }}
                  onClick={() => fileInputRef.current?.click()}
                  title="Import a GPX, TCX or FIT file (or drop it on the map)"
                >
                  <FileUp size={14} />
                  <span className="routes-import-label">Import</span>
                  {!isPro && <span className="pro-badge">Pro</span>}
                </button>
              </>
            )}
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
              <span>
                New<span className="hide-narrow"> route</span>
              </span>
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
                        {syncing
                          ? 'Syncing routes…'
                          : !isPro && billingAvailable && savedRouteLimit !== null
                            ? `${Math.min(routes.length - unsyncedCount, savedRouteLimit)} of ${savedRouteLimit} routes synced`
                            : 'Routes synced across your devices'}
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
                <form onSubmit={handleVerifyCode} className="signin-form" noValidate>
                  <div className="signin-head">
                    <Mail size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                    <span className="signin-head-text">Code sent to {sentToEmail}</span>
                    <button
                      type="button"
                      className="hud-btn signin-link-btn"
                      onClick={() => {
                        setSentToEmail(null);
                        setAuthError(null);
                      }}
                    >
                      Change email
                    </button>
                  </div>
                  <label className="signin-label" htmlFor="otp-code-input">
                    {OTP_CODE_LENGTH}-digit code from the email
                  </label>
                  <div className="signin-row">
                    <input
                      id="otp-code-input"
                      className={`text-input mono signin-code-input ${authError ? 'invalid' : ''}`}
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={OTP_CODE_LENGTH}
                      value={code}
                      onChange={(e) => {
                        setCode(e.target.value.replace(/\D+/g, ''));
                        if (authError) setAuthError(null);
                      }}
                      placeholder={'12345678'.slice(0, OTP_CODE_LENGTH)}
                      aria-invalid={authError ? true : undefined}
                      aria-describedby={authError ? 'otp-error-text' : undefined}
                    />
                    <button
                      id="verify-otp-btn"
                      type="submit"
                      className="hud-btn primary"
                      disabled={busy || code.replace(/\s+/g, '').length < OTP_CODE_LENGTH}
                    >
                      <Check size={14} />
                      <span>{busy ? 'Verifying…' : 'Verify'}</span>
                    </button>
                  </div>
                  {authError && (
                    <div id="otp-error-text" className="signin-error" role="alert">
                      {authError}
                    </div>
                  )}
                  <div className="signin-resend">
                    <span>Didn&apos;t get it? Check spam, or</span>
                    <button
                      id="resend-otp-btn"
                      type="button"
                      className="hud-btn signin-link-btn"
                      disabled={busy || resendIn > 0}
                      onClick={() => void handleResend()}
                    >
                      {resendIn > 0 ? `send a new code in ${resendIn}s` : 'send a new code'}
                    </button>
                  </div>
                </form>
              ) : (
                <form onSubmit={handleSendLink} className="signin-form" noValidate>
                  <div className="signin-head">
                    <Cloud size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                    <span className="signin-head-text">Sync routes across phone &amp; desktop</span>
                  </div>
                  <div className="field-hint">
                    No password needed. We&apos;ll email you an {OTP_CODE_LENGTH}-digit sign-in code.
                    {!isPro && ` Free accounts sync up to ${savedRouteLimit ?? 10} routes.`}
                  </div>
                  <label className="signin-label" htmlFor="magic-link-email-input">
                    Email address
                  </label>
                  <div className="signin-row stack-narrow">
                    <input
                      id="magic-link-email-input"
                      type="email"
                      className={`text-input ${authError ? 'invalid' : ''}`}
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="you@example.com"
                      autoComplete="email"
                      aria-invalid={authError ? true : undefined}
                    />
                    <button
                      id="send-magic-link-btn"
                      type="submit"
                      className="hud-btn primary"
                      disabled={busy || !email.trim()}
                    >
                      <Mail size={14} />
                      <span>{busy ? 'Sending…' : 'Send code'}</span>
                    </button>
                  </div>
                  {authError && (
                    <div className="signin-error" role="alert">
                      {authError}
                    </div>
                  )}
                </form>
              )}
            </div>
          )}

          {/* The one place to see and manage the Wayline Pro plan (renders nothing without billing) */}

          {unsyncedCount > 0 && (
            <div className="info-box library-notice" role="status">
              <CloudOff size={14} style={{ flexShrink: 0, marginTop: 2, color: 'var(--warning)' }} />
              <div style={{ flex: 1 }}>
                <div>
                  {unsyncedCount === 1 ? '1 route is' : `${unsyncedCount} routes are`} saved on this
                  device only.{' '}
                  {isPro
                    ? 'Refresh to try syncing again.'
                    : `Free accounts sync up to ${savedRouteLimit ?? 10} routes across devices.`}
                </div>
                <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                  {!isPro && billingAvailable && (
                    <button
                      type="button"
                      className="hud-btn primary"
                      style={{ height: 28, fontSize: 12 }}
                      onClick={() => openUpgrade('route-library')}
                    >
                      Upgrade for unlimited
                    </button>
                  )}
                  {user && (
                    <button
                      type="button"
                      className="hud-btn"
                      style={{ height: 28, fontSize: 12 }}
                      onClick={() => void onRefreshCloud()}
                    >
                      <RefreshCw size={12.5} />
                      <span>Retry sync</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Saved Routes List (hidden while a sign-in code is being entered, to keep focus) */}
          {sentToEmail && !user ? null : routes.length === 0 ? (
            <div className="info-box" style={{ textAlign: 'center', padding: '24px 16px' }}>
              <div style={{ fontWeight: 600, color: 'var(--ink-950)', marginBottom: 4 }}>
                No saved routes yet
              </div>
              <div className="field-hint">
                {pointVerb()} two points on the map to start planning — Wayline automatically saves your
                routes here so you can work on them over time.
              </div>
            </div>
          ) : (
            <>
              <div className="library-toolbar">
                <div className="library-search">
                  <Search size={14} />
                  <input
                    id="routes-search-input"
                    type="search"
                    className="text-input"
                    placeholder="Search routes, folders, #tags"
                    value={filter.query}
                    onChange={(e) => setFilter((f) => ({ ...f, query: e.target.value }))}
                    aria-label="Search saved routes"
                  />
                </div>
                <div className="library-filter-bar">
                  <div className="library-chips" role="tablist" aria-label="Folders">
                    {(
                      [
                        { kind: 'all' },
                        { kind: 'pinned' },
                        ...folders.map((name) => ({ kind: 'folder' as const, name })),
                      ] as FolderFilter[]
                    ).map((f) => {
                      const key = folderFilterKey(f);
                      const label = f.kind === 'all' ? 'All' : f.kind === 'pinned' ? 'Pinned' : f.name;
                      return (
                        <button
                          key={key}
                          type="button"
                          role="tab"
                          aria-selected={activeFolderKey === key}
                          aria-label={label}
                          className={`library-chip ${activeFolderKey === key ? 'active' : ''}`}
                          onClick={(e) => {
                            // Keep the chosen chip in view so the active filter is never off-screen.
                            e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                            setFilter((cur) => ({ ...cur, folder: f }));
                          }}
                        >
                          {f.kind === 'pinned' && <Pin size={11} />}
                          <span>{label}</span>
                        </button>
                      );
                    })}
                  </div>
                  <div className="library-filter-row">
                    <select
                      className="library-select"
                      aria-label="Filter by sport"
                      value={filter.sport}
                      onChange={(e) =>
                        setFilter((f) => ({ ...f, sport: e.target.value as Sport | 'all' }))
                      }
                    >
                      <option value="all">All sports</option>
                      <option value="run">Running</option>
                      <option value="bike">Cycling</option>
                    </select>
                    <select
                      className="library-select"
                      aria-label="Filter by distance"
                      value={filter.distance}
                      onChange={(e) =>
                        setFilter((f) => ({ ...f, distance: e.target.value as DistanceBucketId }))
                      }
                    >
                      <option value="all">Any distance</option>
                      {distanceBuckets(unit).map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.label}
                        </option>
                      ))}
                    </select>
                    {filtersActive && (
                      <span className="library-result-count" role="status">
                        {visibleRoutes.length} of {routes.length} routes
                      </span>
                    )}
                    {filtersActive && (
                      <button
                        type="button"
                        className="hud-btn"
                        style={{ height: 28, padding: '0 8px', fontSize: 12 }}
                        onClick={() => setFilter(DEFAULT_LIBRARY_FILTER)}
                      >
                        Clear filters
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {visibleRoutes.length === 0 ? (
                <div className="info-box" style={{ textAlign: 'center' }}>
                  No routes match these filters.
                </div>
              ) : (
                <div className="saved-routes-list" data-testid="saved-routes-list">
                  {visibleRoutes.map((r) => {
                    const isCurrent = r.roomId === currentRoomId;
                    const isEditing = editingRoomId === r.roomId;
                    return (
                      <React.Fragment key={r.roomId}>
                        <div
                          className={`saved-route-row ${isCurrent ? 'current' : ''}`}
                          data-room-id={r.roomId}
                          onClick={() => {
                            if (!isCurrent) onSelectRoom(r.roomId);
                            onClose();
                          }}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.target !== e.currentTarget) return;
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
                              {r.updatedAt && (
                                <>
                                  <span>·</span>
                                  <span>{formatRelativeTime(r.updatedAt)}</span>
                                </>
                              )}
                            </div>
                            {(r.folder || r.tags.length > 0 || (r.cloudRejected && user)) && (
                              <div className="saved-route-meta">
                                {r.cloudRejected && user && (
                                  <span className="route-tag unsynced" title="Saved on this device only">
                                    Not synced
                                  </span>
                                )}
                                {r.folder && (
                                  <span className="route-tag folder" title="Folder">
                                    <Folder size={11} aria-hidden="true" />
                                    {r.folder}
                                  </span>
                                )}
                                {r.tags.map((t) => (
                                  <span key={t} className="route-tag">
                                    #{t}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>

                          <div
                            className="saved-route-actions"
                            onClick={(e) => e.stopPropagation()}
                            onKeyDown={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              className={`hud-btn icon-only route-pin-btn ${r.pinned ? 'pinned' : ''}`}
                              onClick={() => onTogglePin(r.roomId)}
                              title={r.pinned ? 'Unpin route' : 'Pin route to top'}
                              aria-label={r.pinned ? 'Unpin route' : 'Pin route to top'}
                              aria-pressed={r.pinned}
                            >
                              <Pin size={14} />
                            </button>
                            <button
                              type="button"
                              className={`hud-btn icon-only route-more-btn ${menuRoomId === r.roomId ? 'open' : ''}`}
                              onClick={(e) => {
                                setConfirmRemoveId(null);
                                if (menuRoomId === r.roomId) {
                                  setMenuRoomId(null);
                                  return;
                                }
                                // Fixed to the viewport so the scrolling list cannot clip it; opens
                                // upwards when the row is near the bottom of the screen.
                                const rect = e.currentTarget.getBoundingClientRect();
                                const right = Math.max(8, window.innerWidth - rect.right);
                                setMenuPos(
                                  window.innerHeight - rect.bottom < 230
                                    ? { right, bottom: window.innerHeight - rect.top + 4 }
                                    : { right, top: rect.bottom + 4 }
                                );
                                setMenuRoomId(r.roomId);
                              }}
                              title="More actions"
                              aria-label={`More actions for ${r.title}`}
                              aria-haspopup="menu"
                              aria-expanded={menuRoomId === r.roomId}
                            >
                              <MoreHorizontal size={16} />
                            </button>
                            {menuRoomId === r.roomId && (
                              <div className="route-row-menu" role="menu" style={menuPos}>
                                {showLibraryEditor && (
                                  <button
                                    type="button"
                                    role="menuitem"
                                    disabled={isPro && !libraryColumns}
                                    onClick={() => {
                                      setMenuRoomId(null);
                                      if (isEditing) setEditingRoomId(null);
                                      else startEditing(r);
                                    }}
                                  >
                                    <Tags size={14} />
                                    <span>Folder &amp; tags</span>
                                    {!isPro && <span className="pro-badge">PRO</span>}
                                  </button>
                                )}
                                {isCurrent && showDuplicate && (
                                  <button
                                    id="duplicate-route-btn"
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                      setMenuRoomId(null);
                                      handleDuplicate();
                                    }}
                                  >
                                    <Copy size={14} />
                                    <span>Duplicate</span>
                                    {DUPLICATE_IS_PRO && !isPro && <span className="pro-badge">PRO</span>}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => {
                                    setMenuRoomId(null);
                                    void handleCopyRoomLink(r.roomId);
                                  }}
                                >
                                  <Link2 size={14} />
                                  <span>Copy link</span>
                                </button>
                                <div className="route-row-menu-sep" />
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="danger"
                                  onClick={() => {
                                    if (confirmRemoveId !== r.roomId) {
                                      setConfirmRemoveId(r.roomId);
                                      return;
                                    }
                                    setMenuRoomId(null);
                                    setConfirmRemoveId(null);
                                    onRemoveRoute(r.roomId);
                                    onNotify(`Removed "${r.title}" from saved list`);
                                  }}
                                >
                                  <Trash2 size={14} />
                                  <span>{confirmRemoveId === r.roomId ? `${pointVerb()} again to remove` : 'Remove from list'}</span>
                                </button>
                              </div>
                            )}
                          </div>
                        </div>

                        {isEditing && (
                          <form
                            className="route-library-editor"
                            onSubmit={(e) => {
                              e.preventDefault();
                              saveEditing(r);
                            }}
                          >
                            <div style={{ display: 'flex', gap: 8 }}>
                              <input
                                className="text-input"
                                list="route-folder-options"
                                placeholder="Folder (e.g. Perth Long Runs)"
                                maxLength={MAX_FOLDER_LENGTH}
                                value={folderDraft}
                                onChange={(e) => setFolderDraft(e.target.value)}
                                aria-label="Folder"
                                autoFocus
                              />
                              <datalist id="route-folder-options">
                                {folders.map((f) => (
                                  <option key={f} value={f} />
                                ))}
                              </datalist>
                            </div>
                            <input
                              className="text-input"
                              placeholder="Tags, comma separated (gravel, hills)"
                              value={tagsDraft}
                              onChange={(e) => setTagsDraft(e.target.value)}
                              aria-label="Tags"
                            />
                            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                              <button
                                type="button"
                                className="hud-btn"
                                style={{ height: 28, fontSize: 12 }}
                                onClick={() => setEditingRoomId(null)}
                              >
                                Cancel
                              </button>
                              <button
                                type="submit"
                                className="hud-btn primary"
                                style={{ height: 28, fontSize: 12 }}
                              >
                                <Check size={13} />
                                <span>Save</span>
                              </button>
                            </div>
                          </form>
                        )}
                      </React.Fragment>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
