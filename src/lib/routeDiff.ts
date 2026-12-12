/**
 * Geometric diff of two route lines for the History preview: the stretches of the current route
 * that the older version did not have (added) and the stretches of the older version that are gone
 * (removed). Geometric on purpose: it shows what changed on the ground whatever caused it (a
 * moved point, a new point, or a leg re-routed with no point touched).
 */
export type LngLat = [number, number];

export interface RouteDiff {
  added: LngLat[][];
  removed: LngLat[][];
  addedMeters: number;
  removedMeters: number;
}

/** A stretch counts as changed once it is this far from the other line. */
export const DIFF_TOLERANCE_M = 25;
const SAMPLE_STEP_M = 10;
const CELL_M = 50;
const EARTH_M = 6_371_000;

interface Projection {
  toXY: (p: LngLat) => [number, number];
}

function projectionFor(lines: LngLat[][]): Projection {
  let latSum = 0;
  let n = 0;
  let lng0 = 0;
  for (const line of lines) {
    for (const p of line) {
      if (n === 0) lng0 = p[0];
      latSum += p[1];
      n += 1;
    }
  }
  const lat0 = n > 0 ? latSum / n : 0;
  const kx = (Math.PI / 180) * EARTH_M * Math.cos((lat0 * Math.PI) / 180);
  const ky = (Math.PI / 180) * EARTH_M;
  return { toXY: (p) => [(p[0] - lng0) * kx, p[1] * ky] };
}

type Seg = [number, number, number, number];

class SegmentGrid {
  private readonly cells = new Map<string, Seg[]>();

  add(seg: Seg): void {
    const [ax, ay, bx, by] = seg;
    const x0 = Math.floor(Math.min(ax, bx) / CELL_M);
    const x1 = Math.floor(Math.max(ax, bx) / CELL_M);
    const y0 = Math.floor(Math.min(ay, by) / CELL_M);
    const y1 = Math.floor(Math.max(ay, by) / CELL_M);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const key = `${x},${y}`;
        const list = this.cells.get(key);
        if (list) list.push(seg);
        else this.cells.set(key, [seg]);
      }
    }
  }

  /** True when some segment lies within `tolerance` of (px, py). */
  near(px: number, py: number, tolerance: number): boolean {
    const t2 = tolerance * tolerance;
    const r = Math.ceil(tolerance / CELL_M);
    const cx = Math.floor(px / CELL_M);
    const cy = Math.floor(py / CELL_M);
    for (let x = cx - r; x <= cx + r; x++) {
      for (let y = cy - r; y <= cy + r; y++) {
        const list = this.cells.get(`${x},${y}`);
        if (!list) continue;
        for (const [ax, ay, bx, by] of list) {
          if (distSq(px, py, ax, ay, bx, by) <= t2) return true;
        }
      }
    }
    return false;
  }
}

function distSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len = dx * dx + dy * dy;
  let t = len > 0 ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
  t = Math.max(0, Math.min(1, t));
  const qx = ax + t * dx - px;
  const qy = ay + t * dy - py;
  return qx * qx + qy * qy;
}

function gridOf(lines: LngLat[][], proj: Projection): SegmentGrid {
  const grid = new SegmentGrid();
  for (const line of lines) {
    for (let i = 1; i < line.length; i++) {
      const [ax, ay] = proj.toXY(line[i - 1]!);
      const [bx, by] = proj.toXY(line[i]!);
      grid.add([ax, ay, bx, by]);
    }
  }
  return grid;
}

/** Stretches of `lines` farther than the tolerance from `other`, with their total length. */
function farStretches(lines: LngLat[][], other: SegmentGrid, proj: Projection, tolerance: number) {
  const out: LngLat[][] = [];
  let meters = 0;
  for (const line of lines) {
    let run: LngLat[] | null = null;
    let prev: { p: LngLat; xy: [number, number]; far: boolean } | null = null;
    const flush = () => {
      if (run && run.length >= 2) out.push(run);
      run = null;
    };
    for (let i = 0; i < line.length; i++) {
      const a = line[i]!;
      const axy = proj.toXY(a);
      // Sample the leg into this vertex every SAMPLE_STEP_M so a long straight leg is tested along
      // its length, not only at its two ends.
      const samples: { p: LngLat; xy: [number, number] }[] = [];
      if (prev) {
        const dx = axy[0] - prev.xy[0];
        const dy = axy[1] - prev.xy[1];
        const steps = Math.floor(Math.hypot(dx, dy) / SAMPLE_STEP_M);
        for (let s = 1; s <= steps; s++) {
          const t = s / (steps + 1);
          samples.push({
            p: [prev.p[0] + (a[0] - prev.p[0]) * t, prev.p[1] + (a[1] - prev.p[1]) * t],
            xy: [prev.xy[0] + dx * t, prev.xy[1] + dy * t],
          });
        }
      }
      samples.push({ p: a, xy: axy });
      for (const sample of samples) {
        const far = !other.near(sample.xy[0], sample.xy[1], tolerance);
        if (far) {
          if (!run) run = prev ? [prev.p] : [];
          if (prev) meters += Math.hypot(sample.xy[0] - prev.xy[0], sample.xy[1] - prev.xy[1]);
          run.push(sample.p);
        } else if (run) {
          run.push(sample.p);
          flush();
        }
        prev = { p: sample.p, xy: sample.xy, far };
      }
    }
    flush();
  }
  return { stretches: out, meters: Math.round(meters) };
}

export function diffRoutes(current: LngLat[][], previous: LngLat[][], tolerance = DIFF_TOLERANCE_M): RouteDiff {
  const proj = projectionFor([...current, ...previous]);
  const added = farStretches(current, gridOf(previous, proj), proj, tolerance);
  const removed = farStretches(previous, gridOf(current, proj), proj, tolerance);
  return {
    added: added.stretches,
    removed: removed.stretches,
    addedMeters: added.meters,
    removedMeters: removed.meters,
  };
}
