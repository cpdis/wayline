import { useState } from 'react';
import { Eraser, Loader2 } from 'lucide-react';
import { openUpgrade, useBilling } from '../lib/entitlements';
import { useRoomActions, useRoomDocument } from '../sync/RoomContext';

/**
 * Voting mode switch and "Clear votes", shown with the route options (moved out of the Share
 * menu: voting is about choosing between variants, not about who can open the room).
 */
export function useVotingAvailable(): boolean {
  const { voting, locked, isOwner } = useRoomDocument();
  const { billingAvailable } = useBilling();
  return voting.supported && billingAvailable && !(locked && !isOwner);
}

export function VotingControls({ onNotify }: { onNotify?: (message: string) => void }) {
  const { voting, isOwner } = useRoomDocument();
  const { setVotingEnabled, clearVotes } = useRoomActions();
  const { signedIn, isPro } = useBilling();
  const [busy, setBusy] = useState<'voting' | 'clear-votes' | null>(null);
  const canManage = signedIn && (isPro || isOwner);
  const notify = (m: string) => onNotify?.(m);

  const handleToggleVoting = async () => {
    // The organizer who turned voting on may turn it off after their plan lapses, so an "off"
    // request from any signed-in user is put to the server; everything else needs Pro (or the owner).
    if (!signedIn || (!canManage && !voting.enabled)) {
      openUpgrade('voting');
      return;
    }
    if (busy) return;
    const next = !voting.enabled;
    setBusy('voting');
    const outcome = await setVotingEnabled(next);
    setBusy(null);
    if (!outcome.ok) {
      if (outcome.code === 'pro_required') openUpgrade('voting');
      else notify(outcome.message);
      return;
    }
    notify(
      next
        ? 'Voting is on: everyone in the room can 👍 the options they like.'
        : 'Voting is off. The votes are kept in case you turn it back on.'
    );
  };

  const handleClearVotes = async () => {
    if (busy) return;
    setBusy('clear-votes');
    const outcome = await clearVotes();
    setBusy(null);
    if (!outcome.ok) {
      if (outcome.code === 'pro_required') openUpgrade('voting');
      else notify(outcome.message);
      return;
    }
    notify('Votes cleared.');
  };

  return (
    <>
      <button
        id="voting-mode-toggle"
        type="button"
        role="switch"
        aria-checked={voting.enabled}
        className={`spice-toggle-row ${voting.enabled ? 'on' : ''}`}
        disabled={busy === 'voting'}
        onClick={handleToggleVoting}
      >
        <div className="spice-toggle-copy">
          <div className="spice-toggle-title">
            Voting mode
            {!canManage && <span className="pro-badge">Pro</span>}
          </div>
          <div className="spice-toggle-sub">Everyone in the room can 👍 the route options</div>
        </div>
        {busy === 'voting' ? (
          <Loader2 size={15} className="spin-icon" />
        ) : (
          <span className={`spice-switch ${voting.enabled ? 'on' : ''}`} aria-hidden="true">
            <span className="spice-switch-thumb" />
          </span>
        )}
      </button>
      {canManage && voting.enabled && (
        <div className="spice-actions">
          <button
            id="clear-votes-btn"
            type="button"
            className="spice-option-btn"
            disabled={busy !== null || Object.keys(voting.tallies).length === 0}
            onClick={handleClearVotes}
          >
            <span className="spice-option-icon share-icon">
              {busy === 'clear-votes' ? <Loader2 size={14} className="spin-icon" /> : <Eraser size={14} />}
            </span>
            <span className="spice-option-copy">
              <span className="spice-option-title">Clear votes</span>
              <span className="spice-option-sub">Everyone starts again from zero</span>
            </span>
          </button>
        </div>
      )}
    </>
  );
}
