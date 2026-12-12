import { useCallback, useEffect, useRef, useState } from 'react';
import type * as maplibregl from 'maplibre-gl';
import {
  chooseHeading,
  requestCompassPermission,
  startLiveLocation,
  type LiveFix,
  type LiveLocationError,
} from './liveLocation';
import { LiveLocationLayer } from './liveLocationLayer';

/**
 * off: nothing shown. follow: dot shown and the map keeps it centred. free: dot shown, the user
 * has panned away; tapping the button recentres and follows again.
 */
export type LiveLocationMode = 'off' | 'follow' | 'free';

export interface LiveLocationDeps {
  getMap: () => maplibregl.Map | null;
  /** Centres the map on a point inside the unobscured area (outside HUD and drawer). */
  centerOn: (lng: number, lat: number, opts: { zoom?: number; duration: number }) => void;
  showToast: (message: string) => void;
}

/** Zoom the first fix flies to when the map is zoomed further out than this. */
const FOLLOW_MIN_ZOOM = 15.5;

export function useLiveLocation({ getMap, centerOn, showToast }: LiveLocationDeps) {
  const [mode, setMode] = useState<LiveLocationMode>('off');
  const [hasFix, setHasFix] = useState(false);
  const modeRef = useRef<LiveLocationMode>('off');
  const stopRef = useRef<(() => void) | null>(null);
  const layerRef = useRef<LiveLocationLayer | null>(null);
  const fixRef = useRef<LiveFix | null>(null);
  const compassRef = useRef<{ deg: number; at: number } | null>(null);
  const headingFrameRef = useRef<number | null>(null);
  const centeredOnceRef = useRef(false);
  const depsRef = useRef({ getMap, centerOn, showToast });
  useEffect(() => {
    depsRef.current = { getMap, centerOn, showToast };
  }, [getMap, centerOn, showToast]);

  const applyMode = useCallback((next: LiveLocationMode) => {
    modeRef.current = next;
    setMode(next);
  }, []);

  const pushHeading = useCallback(() => {
    if (headingFrameRef.current !== null) return;
    headingFrameRef.current = requestAnimationFrame(() => {
      headingFrameRef.current = null;
      layerRef.current?.setHeading(chooseHeading(compassRef.current, fixRef.current, Date.now()));
    });
  }, []);

  const follow = useCallback((fix: LiveFix) => {
    const map = depsRef.current.getMap();
    if (!map) return;
    if (!centeredOnceRef.current) {
      centeredOnceRef.current = true;
      depsRef.current.centerOn(fix.lng, fix.lat, {
        zoom: Math.max(map.getZoom(), FOLLOW_MIN_ZOOM),
        duration: 650,
      });
      return;
    }
    // Don't fight a pinch in progress; the next fix recentres.
    if (map.isZooming() || map.isRotating()) return;
    depsRef.current.centerOn(fix.lng, fix.lat, { duration: 450 });
  }, []);

  const stop = useCallback(() => {
    stopRef.current?.();
    stopRef.current = null;
    layerRef.current?.destroy();
    layerRef.current = null;
    if (headingFrameRef.current !== null) cancelAnimationFrame(headingFrameRef.current);
    headingFrameRef.current = null;
    fixRef.current = null;
    compassRef.current = null;
    centeredOnceRef.current = false;
    setHasFix(false);
    applyMode('off');
  }, [applyMode]);

  const onError = useCallback(
    (err: LiveLocationError) => {
      const { showToast: toast } = depsRef.current;
      if (err === 'unsupported') {
        toast('Location is not supported in this browser.');
        stop();
      } else if (err === 'denied') {
        toast('Location permission denied. Turn it on for this site in your browser settings.');
        stop();
      } else if (!fixRef.current) {
        toast('Looking for your location…');
      }
    },
    [stop]
  );

  const start = useCallback(() => {
    const map = depsRef.current.getMap();
    if (!map) return;
    // iOS: the compass prompt must be requested synchronously inside the tap. Location still works
    // if it is refused; the cone then falls back to the GPS course while moving.
    void requestCompassPermission();
    layerRef.current = new LiveLocationLayer(map);
    applyMode('follow');
    stopRef.current = startLiveLocation({
      onFix: (fix) => {
        fixRef.current = fix;
        setHasFix(true);
        layerRef.current?.setFix(fix);
        pushHeading();
        if (modeRef.current === 'follow') follow(fix);
      },
      onCompass: (deg) => {
        compassRef.current = deg === null ? null : { deg, at: Date.now() };
        pushHeading();
      },
      onError,
    });
  }, [applyMode, follow, onError, pushHeading]);

  /** The location button: off → follow; follow → off; free (panned away) → recentre and follow. */
  const toggle = useCallback(() => {
    const current = modeRef.current;
    if (current === 'off') {
      start();
    } else if (current === 'free') {
      applyMode('follow');
      const fix = fixRef.current;
      if (fix) {
        const map = depsRef.current.getMap();
        depsRef.current.centerOn(fix.lng, fix.lat, {
          zoom: map ? Math.max(map.getZoom(), FOLLOW_MIN_ZOOM) : undefined,
          duration: 500,
        });
      }
    } else {
      stop();
    }
  }, [applyMode, start, stop]);

  // A drag by the user stops following (the dot stays on).
  useEffect(() => {
    if (mode === 'off') return;
    const map = getMap();
    if (!map) return;
    const onDragStart = () => {
      if (modeRef.current === 'follow') applyMode('free');
    };
    map.on('dragstart', onDragStart);
    return () => {
      map.off('dragstart', onDragStart);
    };
  }, [mode, getMap, applyMode]);

  useEffect(() => () => stop(), [stop]);

  return { mode, locating: mode !== 'off' && !hasFix, toggle };
}
