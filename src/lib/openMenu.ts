/** Menus and popovers that float over the map: a tap outside closes them, and tips never cover them. */
export const OPEN_MENU_SELECTOR = [
  '.spice-popover',
  '.mobile-tool-popover',
  '.map-display-popover',
  '.route-row-menu',
  '.app-menu-sheet',
  '.comment-more-menu',
  // The waypoint menu; not the place popover, which stays open until its close button.
  '.wp-menu:not(.poi-popover)',
].join(', ');

export function isMenuOpen(): boolean {
  return document.querySelector(OPEN_MENU_SELECTOR) !== null;
}

/** Runs `show` after `delayMs`, waiting longer while a menu is open. Returns a cancel function. */
export function whenNoMenu(delayMs: number, show: () => void): () => void {
  let timer = 0;
  const attempt = () => {
    if (isMenuOpen()) timer = window.setTimeout(attempt, 1000);
    else show();
  };
  timer = window.setTimeout(attempt, delayMs);
  return () => window.clearTimeout(timer);
}
