import React, { useMemo, useRef, useState } from 'react';
import type { User } from '@supabase/supabase-js';
import {
  Bike,
  Check,
  Cloud,
  CloudOff,
  Copy,
  FileUp,
  Footprints,
  Link2,
  LogOut,
  Mail,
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
import { openUpgrade, useBilling } from '../lib/entitlements';
import { AccountPlanSection } from './AccountPlanSection';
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
        setAuthError(res.error);
      } else {
        const clean = email.trim().toLowerCase();
        setSentToEmail(clean);
        setCode('');
        onNotify(`Sign-in code sent to ${clean}`);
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
                    Enter the {OTP_CODE_LENGTH}-digit code from your email below:
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      id="otp-code-input"
                      className="text-input mono"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={OTP_CODE_LENGTH}
                      value={code}
                      onChange={(e) => setCode(e.target.value)}
                      placeholder={'12345678'.slice(0, OTP_CODE_LENGTH)}
                      style={{ letterSpacing: '0.18em', fontWeight: 600 }}
                    />
                    <button
                      id="verify-otp-btn"
                      type="submit"
                      className="hud-btn primary"
                      style={{ height: 36, flexShrink: 0 }}
                      disabled={busy || code.replace(/\s+/g, '').length < OTP_CODE_LENGTH}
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
                    No password needed — we&apos;ll email you an {OTP_CODE_LENGTH}-digit sign-in code.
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
                      <span>{busy ? 'Sending…' : 'Send Code'}</span>
                    </button>
                  </div>
                  {authError && (
                    <div style={{ fontSize: 12, color: 'var(--danger)' }}>{authError}</div>
                  )}
                </form>
              )}
            </div>
          )}

          {/* The one place to see and manage the Wayline Pro plan (renders nothing without billing) */}
          {isCloudEnabled && user && !authLoading && <AccountPlanSection />}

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
                          onClick={() => setFilter((cur) => ({ ...cur, folder: f }))}
                        >
                          {f.kind === 'pinned' && <Pin size={11} />}
                          <span className={f.kind === 'pinned' ? 'library-chip-label-optional' : undefined}>
                            {label}
                          </span>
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
                      <button
                        type="button"
                        className="hud-btn"
                        style={{ height: 28, padding: '0 8px', fontSize: 12 }}
                        onClick={() => setFilter(DEFAULT_LIBRARY_FILTER)}
                      >
                        Clear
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
                              <span>·</span>
                              <span>{r.waypointCount} pts</span>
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
                                {r.folder && <span className="route-tag folder">{r.folder}</span>}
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
                              className={`hud-btn icon-only ${r.pinned ? 'active-accent' : ''}`}
                              style={{ width: 28, height: 28 }}
                              onClick={() => onTogglePin(r.roomId)}
                              title={r.pinned ? 'Unpin route' : 'Pin route to top'}
                            >
                              <Pin size={13.5} />
                            </button>
                            {showLibraryEditor && (
                              <button
                                type="button"
                                className={`hud-btn icon-only ${isEditing ? 'active-accent' : ''}`}
                                style={{ width: 28, height: 28 }}
                                disabled={isPro && !libraryColumns}
                                onClick={() => (isEditing ? setEditingRoomId(null) : startEditing(r))}
                                title={
                                  isPro && !libraryColumns
                                    ? 'Folders and tags are unavailable right now'
                                    : isPro
                                      ? 'Folder & tags'
                                      : 'Folder & tags (Pro)'
                                }
                              >
                                <Tags size={13.5} />
                              </button>
                            )}
                            {isCurrent && showDuplicate && (
                              <button
                                id="duplicate-route-btn"
                                type="button"
                                className="hud-btn icon-only"
                                style={{ width: 28, height: 28 }}
                                onClick={handleDuplicate}
                                title={
                                  DUPLICATE_IS_PRO && !isPro
                                    ? 'Duplicate route into a new room (Pro)'
                                    : 'Duplicate route into a new room'
                                }
                              >
                                <Copy size={13.5} />
                              </button>
                            )}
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
