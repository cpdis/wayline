import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { isMenuOpen } from '../lib/openMenu';

interface CoachmarkPopoverProps {
  targetId: string;
  align: 'left' | 'right';
  icon: ReactNode;
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
  onDismiss: () => void;
}

const VIEWPORT_MARGIN = 12;
const TARGET_GAP = 12;
const DEFAULT_WIDTH = 276;

export function CoachmarkPopover({
  targetId,
  align,
  icon,
  title,
  description,
  actionLabel,
  onAction,
  onDismiss,
}: CoachmarkPopoverProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const caretRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const positionPopover = () => {
      const popover = popoverRef.current;
      const caret = caretRef.current;
      const target = document.getElementById(targetId);
      if (!popover || !target) return;

      const rect = target.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        popover.style.visibility = 'hidden';
        return;
      }

      const viewportW = window.innerWidth;
      const width = popover.offsetWidth || Math.min(DEFAULT_WIDTH, viewportW - VIEWPORT_MARGIN * 2);
      const desiredLeft = align === 'left' ? rect.left - 4 : rect.right - width + 4;
      const maxLeft = Math.max(VIEWPORT_MARGIN, viewportW - width - VIEWPORT_MARGIN);
      const left = Math.round(Math.min(Math.max(VIEWPORT_MARGIN, desiredLeft), maxLeft));
      const top = Math.round(rect.bottom + TARGET_GAP);

      const targetCenterX = rect.left + rect.width / 2;
      const caretX = Math.round(
        Math.min(Math.max(18, targetCenterX - left), Math.max(18, width - 18))
      );

      popover.style.top = `${top}px`;
      popover.style.left = `${left}px`;
      popover.style.visibility = 'visible';
      if (caret) {
        caret.style.left = `${caretX}px`;
      }
    };

    positionPopover();

    const target = document.getElementById(targetId);
    const topHud = document.querySelector('.top-hud');

    window.addEventListener('resize', positionPopover, { passive: true });
    window.visualViewport?.addEventListener('resize', positionPopover);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(positionPopover);
      if (target) ro.observe(target);
      if (topHud) ro.observe(topHud);
      if (popoverRef.current) ro.observe(popoverRef.current);
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onDismiss();
      }
    };
    window.addEventListener('keydown', onKeyDown);

    // A menu that opens takes over from the tip, which would otherwise cover part of it.
    const menuObserver = new MutationObserver(() => {
      if (isMenuOpen()) onDismiss();
    });
    menuObserver.observe(document.body, { childList: true, subtree: true });

    return () => {
      menuObserver.disconnect();
      window.removeEventListener('resize', positionPopover);
      window.visualViewport?.removeEventListener('resize', positionPopover);
      window.removeEventListener('keydown', onKeyDown);
      ro?.disconnect();
    };
  }, [align, onDismiss, targetId]);

  return (
    <div
      ref={popoverRef}
      className="coachmark-popover"
      role="dialog"
      aria-label={title}
      style={{ top: 64, left: VIEWPORT_MARGIN, visibility: 'hidden' }}
    >
      <div ref={caretRef} className="coachmark-caret" style={{ left: 24 }} aria-hidden="true" />

      <div className="coachmark-header">
        <span className="coachmark-icon" aria-hidden="true">
          {icon}
        </span>
        <div className="coachmark-title">{title}</div>
        <button
          type="button"
          className="coachmark-close"
          onClick={onDismiss}
          aria-label="Dismiss tip"
        >
          <X size={14} />
        </button>
      </div>

      <p className="coachmark-body">{description}</p>

      <div className="coachmark-footer">
        <button type="button" className="coachmark-btn-ghost" onClick={onDismiss}>
          Got it
        </button>
        {actionLabel && onAction && (
          <button type="button" className="coachmark-btn-action" onClick={onAction}>
            {actionLabel}
          </button>
        )}
      </div>
    </div>
  );
}
