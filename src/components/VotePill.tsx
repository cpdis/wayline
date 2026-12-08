/**
 * The 👍 count beside a route option while Voting Mode is on. A sibling of the tab, not a child,
 * so pressing it can never select the variant (and a button is never nested in the Main button).
 * Reached with Tab, toggled with Enter or Space, and announced as a pressed/unpressed toggle.
 */
export function VotePill({
  variantId,
  label,
  count,
  mine,
  leading,
  onToggle,
}: {
  variantId: string;
  label: string;
  count: number;
  mine: boolean;
  leading: boolean;
  onToggle: (variantId: string, on: boolean) => void;
}) {
  const votes = `${count} ${count === 1 ? 'vote' : 'votes'}`;
  return (
    <button
      type="button"
      className={`vote-pill ${mine ? 'mine' : ''} ${leading ? 'leading' : ''}`}
      data-vote-for={variantId}
      aria-pressed={mine}
      aria-label={`${mine ? 'Remove your vote for' : 'Vote for'} ${label}. ${votes}${leading ? ', currently leading' : ''}.`}
      title={`${mine ? 'You voted for' : 'Vote for'} ${label} · ${votes}${leading ? ' · leading' : ''}`}
      onClick={(e) => {
        e.stopPropagation();
        onToggle(variantId, !mine);
      }}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <span aria-hidden="true">👍</span>
      <span className="vote-count mono">{count}</span>
    </button>
  );
}
