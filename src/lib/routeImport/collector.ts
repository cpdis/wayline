import type { TrackPoint } from './types';

/**
 * Accumulates points with bounded memory. While collecting, once the buffer holds
 * `4 * maxPoints` entries it keeps every other one and doubles its intake stride, so a
 * hostile file with millions of points never holds more than a few hundred thousand
 * objects at once and coverage stays uniform along the whole track. `finish()` then
 * thins the buffer to at most `maxPoints`, always keeping the first and last point.
 */
export class PointCollector {
  private buf: TrackPoint[] = [];
  private stride = 1;
  private seen = 0;
  private last: TrackPoint | undefined;
  private readonly maxPoints: number;
  private readonly softCap: number;

  constructor(maxPoints: number) {
    this.maxPoints = Math.max(2, Math.floor(maxPoints));
    this.softCap = this.maxPoints * 4;
  }

  get count(): number {
    return this.seen;
  }

  add(p: TrackPoint): void {
    if (this.seen % this.stride === 0) {
      this.buf.push(p);
      if (this.buf.length >= this.softCap) {
        const kept: TrackPoint[] = [];
        for (let i = 0; i < this.buf.length; i += 2) {
          const q = this.buf[i];
          if (q) kept.push(q);
        }
        this.buf = kept;
        this.stride *= 2;
      }
    }
    this.last = p;
    this.seen++;
  }

  finish(): { points: TrackPoint[]; downsampled: boolean } {
    const pts = this.buf;
    if (this.last && pts[pts.length - 1] !== this.last) pts.push(this.last);
    let downsampled = this.stride > 1;
    if (pts.length <= this.maxPoints) return { points: pts, downsampled };
    downsampled = true;
    const out: TrackPoint[] = [];
    const step = (pts.length - 1) / (this.maxPoints - 1);
    for (let k = 0; k < this.maxPoints; k++) {
      const p = pts[Math.round(k * step)];
      if (p) out.push(p);
    }
    return { points: out, downsampled };
  }
}

export function isValidLngLat(lng: number, lat: number): boolean {
  return (
    Number.isFinite(lng) &&
    Number.isFinite(lat) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}
