import { memo, useEffect, useRef, useState } from 'react';
import { Droplets, Palette, SlidersHorizontal } from 'lucide-react';
import { openUpgrade, useBilling } from '../lib/entitlements';
import { setMapDisplayPrefs, useMapDisplayPrefs } from '../lib/mapDisplayPrefs';
import './proTools.css';

/**
 * Map display options for the Pro overlays: route colouring (Off / Gradient) and the water /
 * toilet / cafe overlay. Free users see the controls with a Pro badge (opening the upgrade
 * prompt); nothing renders where billing is unavailable.
 *
 * `layout="pill"`: desktop button + popover next to the basemap switcher.
 * `layout="inline"`: rows inside the mobile Layers popover.
 */
interface MapDisplayOptionsProps {
  layout: 'pill' | 'inline';
}

function OptionsBody({ isPro }: { isPro: boolean }) {
  const prefs = useMapDisplayPrefs();
  const gradient = isPro && prefs.routeColoring === 'gradient';
  const poi = isPro && prefs.poiOverlay;
  return (
    <>
      <div className="map-display-row">
        <div className="map-display-label">
          <Palette size={13} />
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
            <Droplets size={12.5} style={{ verticalAlign: '-2px', marginRight: 5 }} />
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

export const MapDisplayOptions = memo(function MapDisplayOptions({ layout }: MapDisplayOptionsProps) {
  const billing = useBilling();
  const prefs = useMapDisplayPrefs();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!billing.billingAvailable) return null;
  const isPro = billing.isPro;

  if (layout === 'inline') {
    return (
      <div className="map-display-inline" onPointerDown={(e) => e.stopPropagation()}>
        <div className="hud-h-divider" style={{ width: '100%', margin: '3px 0' }} />
        <OptionsBody isPro={isPro} />
      </div>
    );
  }

  const anyOn = isPro && (prefs.routeColoring === 'gradient' || prefs.poiOverlay);
  return (
    <div className="map-display-wrap hide-mobile-stack" ref={wrapRef}>
      <button
        type="button"
        id="map-display-btn"
        className={`hud-btn icon-only map-display-btn ${open || anyOn ? 'active' : ''}`}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title="Map overlays: gradient colouring, water, toilets & cafes"
      >
        <SlidersHorizontal size={15} />
      </button>
      {open && (
        <div className="map-display-popover" role="dialog" aria-label="Map overlays">
          <div className="map-display-title">Map overlays</div>
          <OptionsBody isPro={isPro} />
        </div>
      )}
    </div>
  );
});
