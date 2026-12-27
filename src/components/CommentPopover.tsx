import React, { useState } from 'react';
import { Check, CheckCircle2, MoreHorizontal, Send, Trash2, X } from 'lucide-react';
import type { MapComment } from '../types/route';

interface CommentPopoverProps {
  /** Existing thread OR draft pin coordinate */
  comment: MapComment | null;
  draftCoord: { lng: number; lat: number } | null;
  screenPos: { x: number; y: number };
  onClose: () => void;
  onCreate: (lng: number, lat: number, text: string) => void;
  onReply: (commentId: string, text: string) => void;
  onToggleResolve: (commentId: string) => void;
  onDelete: (commentId: string) => void;
  /** View-only: the thread can be read, but not replied to, resolved or deleted. */
  readOnly?: boolean;
  /** Where the pin sits relative to the route, e.g. "2.4 km along the route". */
  placeLabel?: string | null;
  /** Runs before posting; true means it took over (asking for a name), so the text stays unsent. */
  onBeforePost?: () => boolean;
}

function formatTime(ts: number): string {
  const diffMin = Math.floor((Date.now() - ts) / 60000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ts).toLocaleDateString();
}

export function CommentPopover({
  comment,
  draftCoord,
  screenPos,
  onClose,
  onCreate,
  onReply,
  onToggleResolve,
  onDelete,
  readOnly = false,
  placeLabel = null,
  onBeforePost,
}: CommentPopoverProps) {
  const [text, setText] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  if (!comment && !draftCoord) return null;
  // A viewer has nothing to do with a draft pin.
  if (readOnly && !comment) return null;

  // Keep popover comfortably clear of the 30px comment pin badge & inside viewport
  const left = Math.max(14, Math.min(window.innerWidth - 324, screenPos.x + 38));
  const top = Math.max(76, Math.min(window.innerHeight - 280, screenPos.y - 34));

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed || onBeforePost?.()) return;
    if (comment) {
      onReply(comment.id, trimmed);
    } else if (draftCoord) {
      onCreate(draftCoord.lng, draftCoord.lat, trimmed);
    }
    setText('');
  };

  return (
    <div
      className="comment-popover"
      style={{ '--pop-left': `${left}px`, '--pop-top': `${top}px` } as React.CSSProperties}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="comment-popover-head">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
          <span style={{ fontSize: 12.5, fontWeight: 600, whiteSpace: 'nowrap' }}>
            {comment ? (comment.resolved ? 'Resolved comment' : 'Comment') : 'New comment'}
          </span>
          {comment && placeLabel && (
            <span style={{ fontSize: 11, color: 'var(--ink-500)', whiteSpace: 'nowrap' }}>{placeLabel}</span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, position: 'relative' }}>
          {comment && !readOnly && (
            <>
              <button
                id="comment-resolve-btn"
                type="button"
                className={`hud-btn comment-resolve-btn ${comment.resolved ? 'resolved' : ''}`}
                onClick={() => onToggleResolve(comment.id)}
              >
                {comment.resolved ? <CheckCircle2 size={13.5} /> : <Check size={13.5} />}
                <span>{comment.resolved ? 'Reopen' : 'Resolve'}</span>
              </button>
              <button
                type="button"
                className="hud-btn icon-only"
                style={{ width: 28, height: 28 }}
                onClick={() => {
                  setMenuOpen((v) => !v);
                  setConfirmDelete(false);
                }}
                aria-label="More comment actions"
                aria-expanded={menuOpen}
              >
                <MoreHorizontal size={15} />
              </button>
              {menuOpen && (
                <div className="comment-more-menu" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    className="danger"
                    onClick={() => {
                      if (!confirmDelete) {
                        setConfirmDelete(true);
                        return;
                      }
                      onDelete(comment.id);
                      onClose();
                    }}
                  >
                    <Trash2 size={13.5} />
                    <span>{confirmDelete ? 'Delete for everyone?' : 'Delete comment'}</span>
                  </button>
                </div>
              )}
            </>
          )}
          <button
            type="button"
            className="hud-btn icon-only"
            style={{ width: 28, height: 28 }}
            onClick={onClose}
            aria-label="Close"
          >
            <X size={14.5} />
          </button>
        </div>
      </div>

      {comment && (
        <div className="comment-messages">
          {comment.messages.map((m) => (
            <div key={m.id} className="comment-msg">
              <div className="comment-msg-meta">
                <span
                  className="comment-msg-dot"
                  style={{ backgroundColor: m.authorColor }}
                />
                <strong style={{ fontWeight: 600 }}>{m.authorName}</strong>
                <span style={{ color: 'var(--ink-400)', fontSize: 11 }}>
                  {formatTime(m.createdAt)}
                </span>
              </div>
              <div className="comment-msg-text">{m.text}</div>
            </div>
          ))}
        </div>
      )}

      {!readOnly && (
        <form className="comment-reply-form" onSubmit={handleSubmit}>
          <input
            className="comment-reply-input"
            autoFocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={comment ? 'Reply' : 'Add a comment'}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose();
            }}
          />
          <button
            type="submit"
            className="hud-btn primary icon-only"
            style={{ width: 32, height: 32, padding: 0 }}
            disabled={!text.trim()}
            title="Post comment"
          >
            <Send size={14} />
          </button>
        </form>
      )}
    </div>
  );
}
