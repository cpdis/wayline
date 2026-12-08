import { lazy, type ComponentType, type LazyExoticComponent } from 'react';

const STORAGE_CHUNK_RELOAD_AT = 'wayline:chunk_reload_at';
const STORAGE_REOPEN_MODAL = 'wayline:reopen_modal';
const RELOAD_COOLDOWN_MS = 15_000;

export type ReopenModalId = 'export' | 'routes' | 'setup';

export function isChunkLoadError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? `${error.name} ${error.message}`
      : typeof error === 'string'
        ? error
        : '';
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk|ChunkLoadError|Unable to preload CSS/i.test(
    message
  );
}

/**
 * Reloads the page at most once per cooldown window when a stale hashed JS chunk
 * 404s after a fresh deploy. Optionally remembers which modal the user clicked so
 * it opens automatically after reload.
 */
export function attemptChunkReload(reopenModal?: ReopenModalId): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;

  try {
    const lastReloadRaw = sessionStorage.getItem(STORAGE_CHUNK_RELOAD_AT);
    const lastReload = lastReloadRaw ? Number(lastReloadRaw) : 0;
    if (Number.isFinite(lastReload) && Date.now() - lastReload < RELOAD_COOLDOWN_MS) {
      return false;
    }
    sessionStorage.setItem(STORAGE_CHUNK_RELOAD_AT, String(Date.now()));
    if (reopenModal) {
      sessionStorage.setItem(STORAGE_REOPEN_MODAL, reopenModal);
    }
  } catch {
    // Private browsing or blocked sessionStorage — skip auto-reload to avoid any loop
    return false;
  }

  window.location.reload();
  return true;
}

export function consumeReopenModal(): ReopenModalId | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = sessionStorage.getItem(STORAGE_REOPEN_MODAL);
    if (!raw) return null;
    sessionStorage.removeItem(STORAGE_REOPEN_MODAL);
    if (raw === 'export' || raw === 'routes' || raw === 'setup') return raw;
  } catch {
    // Ignore storage access errors
  }
  return null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lazyWithReload<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
  reopenModal?: ReopenModalId
): LazyExoticComponent<T> {
  return lazy(() =>
    factory().catch((error: unknown) => {
      if (isChunkLoadError(error) && attemptChunkReload(reopenModal)) {
        // Keep Suspense pending while the browser performs the one-time reload
        return new Promise<never>(() => {});
      }
      throw error;
    })
  );
}
