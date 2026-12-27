import { useSyncExternalStore } from 'react';

/** The touch layout (phones and portrait tablets): the same width as the 900px breakpoint in index.css. */
const QUERY = '(max-width: 900px)';

function subscribe(onChange: () => void): () => void {
  const media = window.matchMedia?.(QUERY);
  media?.addEventListener('change', onChange);
  return () => media?.removeEventListener('change', onChange);
}

export function useCompactLayout(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia?.(QUERY).matches ?? false,
    () => false
  );
}
