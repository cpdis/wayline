import { useEffect, useMemo, useRef, useState } from 'react';
import type { SavedRouteSummary } from './savedRoutes';
import { isViewLinkId, viewAliasCandidates, viewAliases, viewIdFromLink, type KnownViewIds } from './viewLinkAliases';
import { viewLinkFor } from '../sync/cloudflare/roomAccess';

const STORAGE_KEY = 'wayline:view_link_ids_v1';
/** Lookups per pass: the viewlink endpoint allows 30 a minute per address. */
const MAX_LOOKUPS = 4;

function loadKnown(): KnownViewIds {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: KnownViewIds = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && isViewLinkId(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * viewId → listed room id, for view-link entries whose editable room is also in the list
 * (viewLinkAliases.ts). Only on the Cloudflare build, where view links exist.
 */
export function useViewLinkAliases(
  routes: readonly SavedRouteSummary[],
  roomId: string,
  roomTitle: string,
  enabled: boolean
): Map<string, string> {
  const [known, setKnown] = useState<KnownViewIds>(() => (enabled ? loadKnown() : {}));
  const askedRef = useRef(new Set<string>());
  const openViewTitle = enabled && isViewLinkId(roomId) ? roomTitle : null;

  useEffect(() => {
    if (!enabled) return;
    const todo = viewAliasCandidates(routes, known, openViewTitle)
      .filter((id) => !askedRef.current.has(id))
      .slice(0, MAX_LOOKUPS);
    if (todo.length === 0) return;
    for (const id of todo) askedRef.current.add(id);
    void Promise.all(todo.map(async (id) => [id, viewIdFromLink(await viewLinkFor(id))] as const)).then((found) => {
      // A failed lookup may be asked again on a later pass.
      for (const [id, viewId] of found) if (viewId === null) askedRef.current.delete(id);
      const add = found.filter((entry): entry is readonly [string, string] => entry[1] !== null);
      if (add.length === 0) return;
      setKnown((prev) => {
        const next = { ...prev, ...Object.fromEntries(add) };
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        } catch {
          /* storage full or blocked: the lookup simply happens again next load */
        }
        return next;
      });
    });
  }, [enabled, routes, known, openViewTitle]);

  return useMemo(() => viewAliases(routes, known), [routes, known]);
}
