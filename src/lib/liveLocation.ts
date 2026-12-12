/**
 * Live "show my location" tracking: a geolocation watch plus a compass heading, both kept on this
 * device. Nothing here talks to the server or the room; positions never leave the browser.
 *
 * Heading sources, best first:
 *  1. iOS Safari `webkitCompassHeading` (degrees clockwise from north, device top, portrait).
 *     Needs `DeviceOrientationEvent.requestPermission()` called inside a user gesture.
 *  2. `deviceorientationabsolute` (Chrome on Android): `alpha` is counter-clockwise from north.
 *  3. GPS course (`coords.heading`) while moving, which is direction of travel, not facing.
 */

export interface LiveFix {
  lng: number;
  lat: number;
  /** Radius of the 68% confidence circle in metres. */
  accuracy: number;
  /** GPS course in degrees clockwise from true north, or null when unknown / standing still. */
  course: number | null;
  /** Ground speed in m/s, or null when the device does not report it. */
  speed: number | null;
  timestamp: number;
}

export type LiveLocationError = 'unsupported' | 'denied' | 'unavailable';

/** Below this speed the GPS course is noise (a slow walk is ~1.2 m/s, a jog ~2.5 m/s). */
export const MIN_COURSE_SPEED_MS = 0.8;
/** A compass reading older than this is ignored in favour of the GPS course. */
export const COMPASS_STALE_MS = 3000;

/** Normalises any angle to [0, 360). */
export function normalizeDeg(deg: number): number {
  const r = deg % 360;
  return r < 0 ? r + 360 : r;
}

/** Current screen rotation in degrees (0, 90, 180, 270), clockwise from portrait. */
export function screenAngle(): number {
  if (typeof window === 'undefined') return 0;
  const so = window.screen?.orientation;
  if (so && typeof so.angle === 'number') return so.angle;
  const legacy = (window as unknown as { orientation?: number }).orientation;
  return typeof legacy === 'number' ? legacy : 0;
}

type OrientationLike = {
  alpha: number | null;
  absolute?: boolean;
  webkitCompassHeading?: number;
  webkitCompassAccuracy?: number;
};

/**
 * Compass heading (clockwise from north, as the screen is held) from a device orientation event,
 * or null when the event carries no absolute heading.
 */
export function headingFromOrientation(e: OrientationLike, screenDeg = 0): number | null {
  if (typeof e.webkitCompassHeading === 'number' && Number.isFinite(e.webkitCompassHeading)) {
    // -1 means the compass is uncalibrated / interfered with.
    if (typeof e.webkitCompassAccuracy === 'number' && e.webkitCompassAccuracy < 0) return null;
    return normalizeDeg(e.webkitCompassHeading + screenDeg);
  }
  if (e.absolute && typeof e.alpha === 'number' && Number.isFinite(e.alpha)) {
    return normalizeDeg(360 - e.alpha + screenDeg);
  }
  return null;
}

/** Picks the heading to draw: a fresh compass reading, else the GPS course while moving. */
export function chooseHeading(
  compass: { deg: number; at: number } | null,
  fix: Pick<LiveFix, 'course' | 'speed'> | null,
  now: number
): number | null {
  if (compass && now - compass.at <= COMPASS_STALE_MS) return compass.deg;
  if (
    fix &&
    fix.course !== null &&
    Number.isFinite(fix.course) &&
    fix.speed !== null &&
    fix.speed >= MIN_COURSE_SPEED_MS
  ) {
    return normalizeDeg(fix.course);
  }
  return null;
}

/**
 * Unwraps `next` so it is within 180° of `prev` (e.g. 350 → 10 becomes 350 → 370), so a CSS
 * rotation transition turns the short way instead of spinning round.
 */
export function unwrapDeg(prev: number, next: number): number {
  const delta = ((((next - prev) % 360) + 540) % 360) - 180;
  return prev + delta;
}

/** Ring of `steps` points approximating a circle of `radiusM` metres around a point. */
export function circlePolygon(
  lng: number,
  lat: number,
  radiusM: number,
  steps = 64
): [number, number][] {
  const R = 6378137;
  const latRad = (lat * Math.PI) / 180;
  const dLat = (radiusM / R) * (180 / Math.PI);
  const dLng = dLat / Math.max(Math.cos(latRad), 1e-6);
  const ring: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * Math.PI * 2;
    ring.push([lng + dLng * Math.cos(t), lat + dLat * Math.sin(t)]);
  }
  return ring;
}

type PermissionFn = () => Promise<'granted' | 'denied' | 'default'>;

/**
 * Asks for compass access where the browser gates it (iOS 13+). Must run synchronously from a
 * click / tap handler: the call has to start before any await or the prompt is refused.
 */
export function requestCompassPermission(): Promise<boolean> {
  if (typeof window === 'undefined' || typeof DeviceOrientationEvent === 'undefined') {
    return Promise.resolve(false);
  }
  const req = (DeviceOrientationEvent as unknown as { requestPermission?: PermissionFn })
    .requestPermission;
  if (typeof req !== 'function') return Promise.resolve(true);
  try {
    return req.call(DeviceOrientationEvent).then(
      (state) => state === 'granted',
      () => false
    );
  } catch {
    return Promise.resolve(false);
  }
}

export interface LiveLocationCallbacks {
  onFix: (fix: LiveFix) => void;
  /** Called with the compass heading, or null once it goes stale / is unavailable. */
  onCompass: (deg: number | null) => void;
  onError: (err: LiveLocationError) => void;
}

/**
 * Starts the watch and the compass listener. Returns a stop function. Call
 * {@link requestCompassPermission} from the same gesture first on iOS.
 */
export function startLiveLocation(cb: LiveLocationCallbacks): () => void {
  if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
    cb.onError('unsupported');
    return () => {};
  }
  let stopped = false;
  const watchId = navigator.geolocation.watchPosition(
    (pos) => {
      if (stopped) return;
      const c = pos.coords;
      cb.onFix({
        lng: c.longitude,
        lat: c.latitude,
        accuracy: Number.isFinite(c.accuracy) ? c.accuracy : 0,
        course: c.heading !== null && Number.isFinite(c.heading) ? c.heading : null,
        speed: c.speed !== null && Number.isFinite(c.speed) ? c.speed : null,
        timestamp: pos.timestamp || Date.now(),
      });
    },
    (err) => {
      if (stopped) return;
      if (err.code === err.PERMISSION_DENIED) cb.onError('denied');
      // TIMEOUT / POSITION_UNAVAILABLE mid-watch are transient (tunnels, tall buildings); the
      // watch keeps going and the dot turns grey when the fix goes stale.
      else if (err.code === err.POSITION_UNAVAILABLE) cb.onError('unavailable');
    },
    { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 }
  );

  // Prefer the absolute event where it exists (Chrome), else the plain one (Safari carries
  // webkitCompassHeading on it). Listening to both would double-count on Chrome.
  const eventName =
    typeof window !== 'undefined' && 'ondeviceorientationabsolute' in window
      ? 'deviceorientationabsolute'
      : 'deviceorientation';
  let lastCompassAt = 0;
  const onOrientation = (e: Event) => {
    if (stopped) return;
    const deg = headingFromOrientation(e as unknown as OrientationLike, screenAngle());
    if (deg === null) return;
    lastCompassAt = Date.now();
    cb.onCompass(deg);
  };
  window.addEventListener(eventName, onOrientation);
  const staleTimer = window.setInterval(() => {
    if (lastCompassAt && Date.now() - lastCompassAt > COMPASS_STALE_MS) {
      lastCompassAt = 0;
      cb.onCompass(null);
    }
  }, 1000);

  return () => {
    stopped = true;
    navigator.geolocation.clearWatch(watchId);
    window.removeEventListener(eventName, onOrientation);
    window.clearInterval(staleTimer);
  };
}
