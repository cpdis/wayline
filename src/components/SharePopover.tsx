import { useEffect, useRef, useState } from 'react';
import { Eye, Link2, Loader2, Lock, RefreshCw, UserPlus } from 'lucide-react';
import { openUpgrade, useBilling } from '../lib/entitlements';
import {
  selectSlowOthers,
  slowPeersEqual,
  usePresence,
  useRoomActions,
  useRoomDocument,
  type RoomAccessOutcome,
} from '../sync/RoomContext';

interface ShareControlProps {
  /** The existing share flow (publishes the preview, native share sheet on touch, else clipboard). */
  onCopyShareLink: () => void;
  onNotify?: (message: string) => void;
  /** Called once a link has been copied. */
  onShared?: () => void;
}

type Busy = 'lock' | 'view' | 'invite' | 'reset' | null;

/** Small "View only" marker shown wherever editing controls are hidden. */
export function ViewOnlyBadge({ className = '' }: { className?: string }) {
  return (
    <span
      className={`view-only-badge ${className}`}
      title="You can view and export this route, not edit it."
    >
      <Eye size={13} />
      <span>View only</span>
    </span>
  );
}

/**
 * The Share button. On transports that cannot lock (Liveblocks, Local) it is exactly the old
 * button: one click copies the room link. On the Cloudflare transport it opens a popover with
 * the room link for everyone, and the lock, view link and co-edit invite for the room's Pro owner.
 */
export function ShareControl({ onCopyShareLink, onNotify, onShared }: ShareControlProps) {
  const { accessControl, role, locked, isOwner, meta } = useRoomDocument();
  const { lockRoom, unlockRoom, getViewLink, getEditInviteLink, setChaosMode } = useRoomActions();
  const others = usePresence(selectSlowOthers, slowPeersEqual);
  // Chaos needs company, so it shows once someone else is here (or while it is on).
  const showChaos = role === 'edit' && (meta.chaosMode || others.length > 0);
  const { signedIn, isPro, billingAvailable } = useBilling();

  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const notify = (message: string) => onNotify?.(message);

  /** A lapsed owner keeps the controls: they may always unlock their own room. */
  const canManage = signedIn && (isPro || isOwner);
  const lockedBySomeoneElse = locked && !isOwner;
  // Locking is Pro. Where this host has no billing it could only lead to an upgrade prompt that
  // cannot open, so the popover is skipped (one click copies the link, as on Liveblocks) unless
  // the room is locked or owned: an owner can always unlock, and guests see why they cannot edit.
  const showAccess = accessControl && (billingAvailable || locked || isOwner);
  const withPopover = showAccess || showChaos;
  const showViewLink = showAccess && canManage && !lockedBySomeoneElse && !locked;

  // Keyed by the action that fetched it, which changes with the room, so a link never outlives its room.
  const [fetchedViewLink, setFetchedViewLink] = useState<{ from: typeof getViewLink; link: string } | null>(null);
  const viewLink = fetchedViewLink?.from === getViewLink ? fetchedViewLink.link : null;
  useEffect(() => {
    if (!open || !showViewLink || viewLink) return;
    let live = true;
    void getViewLink().then((link) => {
      if (live && link) setFetchedViewLink({ from: getViewLink, link });
    });
    return () => {
      live = false;
    };
  }, [open, showViewLink, viewLink, getViewLink]);

  const reportFailure = (outcome: Extract<RoomAccessOutcome, { ok: false }>) => {
    if (outcome.code === 'pro_required') {
      openUpgrade('view-only-links');
      return;
    }
    notify(outcome.message);
  };

  const copy = async (text: string, done: string) => {
    try {
      await navigator.clipboard.writeText(text);
      notify(done);
      onShared?.();
    } catch {
      notify('Could not copy. Your browser blocked it.');
    }
  };

  const handleToggleLock = async () => {
    if (!canManage) {
      openUpgrade('view-only-links');
      return;
    }
    if (busy) return;
    setBusy('lock');
    const outcome = await (locked ? unlockRoom() : lockRoom());
    setBusy(null);
    if (!outcome.ok) {
      reportFailure(outcome);
      return;
    }
    notify(locked ? 'Anyone with the link can edit.' : 'Only people you invite can edit.');
  };

  const handleCopyViewLink = async () => {
    if (busy) return;
    setBusy('view');
    // Usually fetched when the popover opened, so the copy stays inside the tap (Safari needs that).
    const link = viewLink ?? (await getViewLink());
    if (link) await copy(link, 'View-only link copied');
    else notify('Could not create a view-only link. Please try again.');
    setBusy(null);
  };

  const handleCopyInvite = async (reset: boolean) => {
    if (busy) return;
    setBusy(reset ? 'reset' : 'invite');
    const outcome = await getEditInviteLink({ reset });
    if (!outcome.ok) {
      setBusy(null);
      reportFailure(outcome);
      return;
    }
    await copy(
      outcome.url,
      reset
        ? 'New edit invite copied. The old one no longer works.'
        : 'Edit invite copied'
    );
    setBusy(null);
  };

  const button = (
    <button
      id="collab-link-btn"
      type="button"
      className={`hud-btn ${open ? 'active' : ''}`}
      aria-haspopup={withPopover ? 'menu' : undefined}
      aria-expanded={withPopover ? open : undefined}
      onClick={withPopover ? () => setOpen((v) => !v) : onCopyShareLink}
      title={withPopover ? 'Share this route' : 'Copy the link to this route'}
    >
      {locked ? <Lock size={14.5} /> : <Link2 size={15} />}
      <span className="hide-sm">Share</span>
    </button>
  );

  if (!withPopover) return button;

  return (
    <div className="collab-wrap" ref={wrapRef}>
      {button}
      {open && (
        <div className="spice-popover collab-popover" role="menu" aria-label="Share this route">
          {showAccess && (
          <>
          <div className="spice-section-head">
            <span>Who can edit</span>
          </div>
          {lockedBySomeoneElse ? (
            <div className="collab-note" id="collab-locked-note">
              <Lock size={13} />
              <span>
                {role === 'edit'
                  ? 'Only invited people can edit. You have an invite.'
                  : 'Only invited people can edit. You can view and export.'}
              </span>
            </div>
          ) : (
            <div role="radiogroup" aria-label="Who can edit" className="collab-access-group" id="lock-room-toggle">
              {(
                [
                  { value: false, title: 'Anyone with the link', sub: null },
                  { value: true, title: 'Only people you invite', sub: 'Everyone else can view and export' },
                ] as const
              ).map((opt) => {
                const selected = locked === opt.value;
                return (
                  <button
                    key={String(opt.value)}
                    id={opt.value ? 'collab-access-invited' : 'collab-access-anyone'}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={`layer-radio-row collab-access-row ${selected ? 'selected' : ''}`}
                    disabled={busy === 'lock'}
                    onClick={() => {
                      if (!selected) void handleToggleLock();
                    }}
                  >
                    {busy === 'lock' && !selected ? (
                      <Loader2 size={15} className="spin-icon" />
                    ) : (
                      <span className="layer-radio-dot" aria-hidden="true" />
                    )}
                    <span className="collab-access-copy">
                      <span className="collab-access-title">
                        {opt.title}
                        {opt.value && !canManage && <span className="pro-badge">Pro</span>}
                      </span>
                      {opt.sub && <span className="collab-access-sub">{opt.sub}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          <div className="spice-divider" />
          </>
          )}

          <button
            id="collab-copy-link-btn"
            type="button"
            className="spice-option-btn"
            onClick={() => {
              setOpen(false);
              onCopyShareLink();
            }}
          >
            <span className="spice-option-icon collab-icon">
              <Link2 size={14} />
            </span>
            <span className="spice-option-copy">
              <span className="spice-option-title">Copy link</span>
            </span>
          </button>

          {showViewLink && (
            <button
              id="collab-copy-view-btn"
              type="button"
              className="spice-option-btn"
              disabled={busy === 'view'}
              onClick={handleCopyViewLink}
            >
              <span className="spice-option-icon collab-icon">
                <Eye size={14} />
              </span>
              <span className="spice-option-copy">
                <span className="spice-option-title">Copy view-only link</span>
              </span>
            </button>
          )}

          {showAccess && canManage && isOwner && locked && (
            <>
              <button
                id="collab-copy-invite-btn"
                type="button"
                className="spice-option-btn"
                disabled={!isPro || busy !== null}
                onClick={() => handleCopyInvite(false)}
              >
                <span className="spice-option-icon collab-icon">
                  {busy === 'invite' ? <Loader2 size={14} className="spin-icon" /> : <UserPlus size={14} />}
                </span>
                <span className="spice-option-copy">
                  <span className="spice-option-title">Copy edit invite</span>
                </span>
              </button>
              <button
                id="collab-reset-invite-btn"
                type="button"
                className="spice-option-btn"
                disabled={!isPro || busy !== null}
                onClick={() => handleCopyInvite(true)}
              >
                <span className="spice-option-icon collab-icon">
                  {busy === 'reset' ? <Loader2 size={14} className="spin-icon" /> : <RefreshCw size={14} />}
                </span>
                <span className="spice-option-copy">
                  <span className="spice-option-title">Reset edit invite</span>
                  <span className="spice-option-sub">The old invite stops working</span>
                </span>
              </button>
            </>
          )}

          {showChaos && (
            <>
              <div className="spice-divider" />
              <button
                id="chaos-mode-btn"
                type="button"
                role="switch"
                aria-checked={meta.chaosMode}
                className={`spice-toggle-row ${meta.chaosMode ? 'on' : ''}`}
                onClick={() => setChaosMode(!meta.chaosMode)}
              >
                <div className="spice-toggle-copy">
                  <div className="spice-toggle-title">Chaos</div>
                  <div className="spice-toggle-sub">Everyone draws on Main together</div>
                </div>
                <span className={`spice-switch ${meta.chaosMode ? 'on' : ''}`} aria-hidden="true">
                  <span className="spice-switch-thumb" />
                </span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
