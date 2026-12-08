import { useEffect, useRef } from 'react';
import { useRoomActions, useRoomDocument } from '../sync/RoomContext';
import { applyRoomSeed, hasRoomSeed, takeRoomSeed } from '../lib/roomSeed';

/**
 * Applies a queued "Duplicate route" snapshot once the new room is open and empty. Renders
 * nothing. The short delay lets the Local adapter (which reloads its document in an effect when
 * the room id changes, instead of remounting) settle before we look at the document.
 */
export function RoomSeedApplier({ onNotify }: { onNotify: (message: string) => void }) {
  const doc = useRoomDocument();
  const actions = useRoomActions();
  const docRef = useRef(doc);
  const actionsRef = useRef(actions);
  const notifyRef = useRef(onNotify);

  useEffect(() => {
    docRef.current = doc;
    actionsRef.current = actions;
    notifyRef.current = onNotify;
  });

  const { roomId } = doc;
  useEffect(() => {
    if (!hasRoomSeed(roomId)) return;
    const timer = window.setTimeout(() => {
      const current = docRef.current;
      if (current.roomId !== roomId) return;
      const seed = takeRoomSeed(roomId);
      if (!seed) return;
      const isEmpty =
        current.mainWaypoints.length === 0 &&
        current.variants.length === 0 &&
        current.comments.length === 0;
      if (!isEmpty) {
        // Never overwrite someone's room (e.g. an id collision or a second tab got there first).
        notifyRef.current('Could not duplicate: the new room already has content.');
        return;
      }
      applyRoomSeed(seed, actionsRef.current);
      notifyRef.current('Duplicated — you are now editing the copy.');
    }, 80);
    return () => window.clearTimeout(timer);
  }, [roomId]);

  return null;
}
