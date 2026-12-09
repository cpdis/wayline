/**
 * Synthetic route builders shared by the pace / gradient tests. Not used by app code.
 * Routes run along a meridian, where haversine distance is exactly R × Δφ, so distances are
 * known precisely.
 */
export const METERS_PER_DEG_LAT = (6371000 * Math.PI) / 180;

export type Coord = [number, number, number];

/** Straight route heading north from (lng, lat0), one vertex every `step` meters. */
export function meridianRoute(
  lengthMeters: number,
  elevationAt: (d: number) => number,
  step = 10,
  lng = 115.86,
  lat0 = -31.95
): Coord[] {
  const out: Coord[] = [];
  const n = Math.max(1, Math.round(lengthMeters / step));
  for (let i = 0; i <= n; i++) {
    const d = Math.min(lengthMeters, i * step);
    out.push([lng, lat0 + d / METERS_PER_DEG_LAT, elevationAt(d)]);
  }
  return out;
}

/** Deterministic PRNG (mulberry32) for noise. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
