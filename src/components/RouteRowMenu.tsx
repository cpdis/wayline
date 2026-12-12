import { useEffect, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Copy, Link2, MoreHorizontal, Trash2 } from 'lucide-react';
import { pointVerb } from '../lib/pointer';

interface RouteRowMenuProps {
  roomId: string;
  title: string;
  onRemove: (roomId: string) => void;
  onNotify: (message: string) => void;
  /** Only on the current route's row: Duplicate copies the open document. */
  onDuplicate?: () => void;
  /** Shows the Pro badge on Duplicate. */
  duplicateLocked?: boolean;
}

/**
 * The ⋯ button and menu on a route row in the side menu: duplicate (current route only), copy
 * the link, remove from the list (tap twice). The menu is portalled to <body> and fixed to the viewport, so neither the scrolling
 * list nor a row's :active transform can move it under the finger mid-tap.
 */
/** Menu edge distance from the ⋯ button's centre: just clear of the dots, so it reads as theirs. */
const MENU_OFFSET = 12;

export function RouteRowMenu({ roomId, title, onRemove, onNotify, onDuplicate, duplicateLocked }: RouteRowMenuProps) {
  const [pos, setPos] = useState<CSSProperties | null>(null);
  const [confirm, setConfirm] = useState(false);

  useEffect(() => {
    if (!pos) return;
    const close = () => {
      setPos(null);
      setConfirm(false);
    };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (t?.closest('.route-row-menu, .app-menu-route-more')) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      close();
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [pos]);

  const copyLink = async () => {
    const url = `${window.location.origin}/r/${roomId}`;
    try {
      await navigator.clipboard.writeText(url);
      onNotify('Route link copied to clipboard');
    } catch {
      onNotify(`Route link: ${url}`);
    }
  };

  return (
    <>
      <button
        type="button"
        className={`hud-btn icon-only app-menu-route-more ${pos ? 'open' : ''}`}
        title="More actions"
        aria-label={`More actions for ${title}`}
        aria-haspopup="menu"
        aria-expanded={pos !== null}
        onClick={(e) => {
          setConfirm(false);
          if (pos) {
            setPos(null);
            return;
          }
          const rect = e.currentTarget.getBoundingClientRect();
          const right = Math.max(8, window.innerWidth - rect.right);
          setPos(
            window.innerHeight - rect.bottom < 140
              ? { right, bottom: window.innerHeight - (rect.top + rect.height / 2) + MENU_OFFSET }
              : { right, top: rect.top + rect.height / 2 + MENU_OFFSET }
          );
        }}
      >
        <MoreHorizontal size={16} />
      </button>
      {pos &&
        createPortal(
          <div className="route-row-menu" role="menu" style={pos}>
            {onDuplicate && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setPos(null);
                  onDuplicate();
                }}
              >
                <Copy size={14} />
                <span>Duplicate</span>
                {duplicateLocked && <span className="pro-badge">PRO</span>}
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setPos(null);
                void copyLink();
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
                if (!confirm) {
                  setConfirm(true);
                  return;
                }
                setPos(null);
                setConfirm(false);
                onRemove(roomId);
                onNotify(`Removed "${title}" from saved list`);
              }}
            >
              <Trash2 size={14} />
              <span>{confirm ? `${pointVerb()} again to remove` : 'Remove from list'}</span>
            </button>
          </div>,
          document.body
        )}
    </>
  );
}
