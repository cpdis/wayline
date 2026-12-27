import { memo } from 'react';
import { openUpgrade, useBilling } from '../lib/entitlements';
import { setMapDisplayPrefs, useMapDisplayPrefs } from '../lib/mapDisplayPrefs';
import './proTools.css';

/**
 * Map display options for the Pro overlays: route colouring (Off / Gradient) and the water /
 * toilet / cafe overlay. Free users see the controls with a Pro badge (opening the upgrade
 * prompt); nothing renders where billing is unavailable.
 */
function OptionsBody({ isPro }: { isPro: boolean }) {
  const prefs = useMapDisplayPrefs();
  const gradient = isPro && prefs.routeColoring === 'gradient';
  const poi = isPro && prefs.poiOverlay;
  return (
    <>
      <div className="map-display-row">
        <div className="map-display-label">
          <span>Route colour</span>
          {!isPro && <span className="pro-badge">Pro</span>}
        </div>
        <div className="segmented">
          <button
            type="button"
            id="route-coloring-off"
            className={`seg-item ${!gradient ? 'active' : ''}`}
            onClick={() => setMapDisplayPrefs({ routeColoring: 'off' })}
          >
            Solid
          </button>
          <button
            type="button"
            id="route-coloring-gradient"
            className={`seg-item ${gradient ? 'active' : ''}`}
            onClick={() => {
              if (!isPro) {
                openUpgrade('route-coloring');
                return;
              }
              setMapDisplayPrefs({ routeColoring: 'gradient' });
            }}
          >
            Gradient
          </button>
        </div>
      </div>
      <button
        type="button"
        id="poi-overlay-toggle"
        role="switch"
        aria-checked={poi}
        className={`spice-toggle-row ${poi ? 'on' : ''}`}
        onClick={() => {
          if (!isPro) {
            openUpgrade('poi-overlay');
            return;
          }
          setMapDisplayPrefs({ poiOverlay: !prefs.poiOverlay });
        }}
      >
        <div className="spice-toggle-copy">
          <div className="spice-toggle-title">
            Water, toilets &amp; cafes
            {!isPro && <span className="pro-badge">Pro</span>}
          </div>
          <div className="spice-toggle-sub">From OpenStreetMap, when zoomed in</div>
        </div>
        <span className={`spice-switch ${poi ? 'on' : ''}`} aria-hidden="true">
          <span className="spice-switch-thumb" />
        </span>
      </button>
    </>
  );
}

export const MapDisplayOptions = memo(function MapDisplayOptions() {
  const billing = useBilling();
  if (!billing.billingAvailable) return null;
  return (
    <div className="map-display-inline">
      <OptionsBody isPro={billing.isPro} />
    </div>
  );
});
