import { useContext, useMemo, type ReactNode } from 'react';
import { RoomActionsContext } from './RoomContext';
import { guardRouteLock } from './routeLock';

/** Re-provides the room's actions with route edits blocked while `locked` (see routeLock.ts). */
export function RouteLockProvider({ locked, children }: { locked: boolean; children: ReactNode }) {
  const actions = useContext(RoomActionsContext);
  const guarded = useMemo(
    () => (actions ? guardRouteLock(actions, () => locked) : null),
    [actions, locked]
  );
  return <RoomActionsContext.Provider value={guarded}>{children}</RoomActionsContext.Provider>;
}
