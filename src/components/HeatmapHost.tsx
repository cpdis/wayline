import { Suspense, useEffect } from 'react';
import { Flame } from 'lucide-react';
import { useBilling } from '../lib/entitlements';
import { setHeatmapPanelOpen, setHeatmapRoom, useHeatmap } from '../lib/heatmap/store';
import { lazyWithReload } from '../lib/lazyWithReload';
import { useStrava } from '../lib/strava/store';
import { useRoomDocument } from '../sync/RoomContext';

const HeatmapPanel = lazyWithReload(() =>
  import('./HeatmapPanel').then((m) => ({ default: m.HeatmapPanel }))
);

interface HeatmapHostProps {
  /** Opens the existing email-code sign-in UI (My Routes). */
  onRequestSignIn: () => void;
}

/**
 * Always mounted inside the room: the Heatmap launcher button and, when open, the panel. Renders
 * nothing on hosts without billing (plan A5: every piece of Pro UI stays hidden there). The map
 * layers themselves live in MapCanvas (heatmapLayer.ts) and read the same store.
 */
export function HeatmapHost({ onRequestSignIn }: HeatmapHostProps) {
  const billing = useBilling();
  const heatmap = useHeatmap();
  const strava = useStrava();
  const { roomId } = useRoomDocument();

  useEffect(() => {
    setHeatmapRoom(roomId);
  }, [roomId]);

  const available = !billing.loading && billing.billingAvailable;
  useEffect(() => {
    if (!available && heatmap.panelOpen) setHeatmapPanelOpen(false);
  }, [available, heatmap.panelOpen]);

  if (!available) return null;

  const layerOn = heatmap.showPersonal || heatmap.showCrew || (strava.show && strava.connected);
  return (
    <>
      <aside className="heatmap-launcher" aria-label="Heatmap">
        <div className="hud-stack">
          <button
            id="heatmap-open-btn"
            type="button"
            className={`hud-btn heatmap-launcher-btn ${heatmap.panelOpen ? 'active' : layerOn ? 'heatmap-launcher-on' : ''}`}
            onClick={() => setHeatmapPanelOpen(!heatmap.panelOpen)}
            title="Heatmap: see where you've already run"
            aria-label="Heatmap"
            aria-pressed={heatmap.panelOpen}
          >
            <Flame size={15.5} />
            <span className="heatmap-launcher-label">Heatmap</span>
          </button>
        </div>
      </aside>
      {heatmap.panelOpen && (
        <Suspense fallback={null}>
          <HeatmapPanel billing={billing} onRequestSignIn={onRequestSignIn} />
        </Suspense>
      )}
    </>
  );
}
