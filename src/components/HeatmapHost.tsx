import { Suspense, useEffect } from 'react';
import { useBilling } from '../lib/entitlements';
import { setHeatmapPanelOpen, setHeatmapRoom, useHeatmap } from '../lib/heatmap/store';
import { lazyWithReload } from '../lib/lazyWithReload';
import { useRoomDocument } from '../sync/RoomContext';

const HeatmapPanel = lazyWithReload(() =>
  import('./HeatmapPanel').then((m) => ({ default: m.HeatmapPanel }))
);

interface HeatmapHostProps {
  /** Opens the existing email-code sign-in UI (My Routes). */
  onRequestSignIn: () => void;
}

/**
 * Always mounted inside the room: the heatmap panel while it is open (Layers and the side menu
 * open it). Renders nothing on hosts without billing (plan A5: every piece of Pro UI stays hidden there). The map
 * layers themselves live in MapCanvas (heatmapLayer.ts) and read the same store.
 */
export function HeatmapHost({ onRequestSignIn }: HeatmapHostProps) {
  const billing = useBilling();
  const heatmap = useHeatmap();
  const { roomId } = useRoomDocument();

  useEffect(() => {
    setHeatmapRoom(roomId);
  }, [roomId]);

  const available = !billing.loading && billing.billingAvailable;
  useEffect(() => {
    if (!available && heatmap.panelOpen) setHeatmapPanelOpen(false);
  }, [available, heatmap.panelOpen]);

  if (!available || !heatmap.panelOpen) return null;
  return (
    <Suspense fallback={null}>
      <HeatmapPanel billing={billing} onRequestSignIn={onRequestSignIn} />
    </Suspense>
  );
}
