import React, { useState } from 'react';
import { Check, CheckCircle2, Send, Trash2, X } from 'lucide-react';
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
}: CommentPopoverProps) {
  const [text, setText] = useState('');

  if (!comment && !draftCoord) return null;
  // A viewer has nothing to do with a draft pin.
  if (readOnly && !comment) return null;

  // Keep popover comfortably clear of the 30px comment pin badge & inside viewport
  const left = Math.max(14, Math.min(window.innerWidth - 324, screenPos.x + 38));
  const top = Math.max(76, Math.min(window.innerHeight - 280, screenPos.y - 34));

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed) return;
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
      style={{ left, top }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="comment-popover-head">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
          <span style={{ fontSize: 12.5, fontWeight: 600, whiteSpace: 'nowrap' }}>
            {comment ? (comment.resolved ? 'Resolved Note' : 'Route Comment') : 'New Pin Comment'}
          </span>
          {comment && (
            <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-400)', whiteSpace: 'nowrap' }}>
              {comment.lat.toFixed(4)}, {comment.lng.toFixed(4)}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          {comment && !readOnly && (
            <>
              <button
                type="button"
                className="hud-btn icon-only"
                style={{ width: 26, height: 26 }}
                onClick={() => onToggleResolve(comment.id)}
                title={comment.resolved ? 'Reopen comment' : 'Resolve comment'}
              >
                {comment.resolved ? (
                  <CheckCircle2 size={14.5} style={{ color: 'var(--success)' }} />
                ) : (
                  <Check size={14.5} />
                )}
              </button>
              <button
                type="button"
                className="hud-btn icon-only danger"
                style={{ width: 26, height: 26 }}
                onClick={() => {
                  onDelete(comment.id);
                  onClose();
                }}
                title="Delete comment"
              >
                <Trash2 size={14} />
              </button>
            </>
          )}
          <button
            type="button"
            className="hud-btn icon-only"
            style={{ width: 26, height: 26 }}
            onClick={onClose}
            title="Close"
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
            placeholder={comment ? 'Reply to thread…' : 'Leave a note about this spot…'}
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
