import { memo, Suspense, useCallback, useEffect, useState } from 'react';
import { Timer } from 'lucide-react';
import type { DistanceUnit, RouteSegment, Sport } from '../types/route';
import { openUpgrade, useBilling } from '../lib/entitlements';
import { lazyWithReload } from '../lib/lazyWithReload';
import { displayTitle } from '../lib/routeTitle';
import { useRoomDocument } from '../sync/RoomContext';
import './proTools.css';

const PaceCardModal = lazyWithReload(() =>
  import('./PaceCardModal').then((m) => ({ default: m.PaceCardModal }))
);

interface PaceCardLauncherProps {
  segments: RouteSegment[];
  sport: Sport;
  unit: DistanceUnit;
}

/**
 * "Pace" button in the course-stats drawer. Pro opens the race-day pace card; free users see a
 * Pro badge and the upgrade prompt; nothing renders where billing is unavailable. Available in
 * view-only rooms: the card never changes the room.
 */
/** Fired by the side menu to open the pace card (or the upgrade prompt) from anywhere. */
export const OPEN_PACE_CARD_EVENT = 'wayline:open-pace-card';

export const PaceCardLauncher = memo(function PaceCardLauncher({ segments, sport, unit }: PaceCardLauncherProps) {
  const billing = useBilling();
  const { meta, activeVariant } = useRoomDocument();
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const isPro = billing.isPro;
  const routeReady = segments.some((s) => s.coords.length >= 2);
  useEffect(() => {
    const onOpen = () => {
      if (!isPro) openUpgrade('pace-card');
      else if (routeReady) setOpen(true);
    };
    window.addEventListener(OPEN_PACE_CARD_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_PACE_CARD_EVENT, onOpen);
  }, [isPro, routeReady]);

  if (!billing.billingAvailable) return null;
  const hasRoute = segments.some((s) => s.coords.length >= 2);
  const title = activeVariant ? `${displayTitle(meta.title)}, ${activeVariant.name}` : displayTitle(meta.title);

  return (
    <>
      <button
        type="button"
        id="pace-card-btn"
        className="hud-btn pace-launch-btn"
        disabled={billing.isPro && !hasRoute}
        onClick={() => (billing.isPro ? setOpen(true) : openUpgrade('pace-card'))}
        title={billing.isPro ? 'Splits and arrival times' : 'Pace card (Wayline Pro)'}
      >
        <Timer size={13.5} />
        <span>
          Pace<span className="pace-launch-card-word"> card</span>
        </span>
        {!billing.isPro && <span className="pro-badge">Pro</span>}
      </button>
      {open && (
        <Suspense fallback={null}>
          <PaceCardModal segments={segments} sport={sport} unit={unit} title={title} onClose={close} />
        </Suspense>
      )}
    </>
  );
});
