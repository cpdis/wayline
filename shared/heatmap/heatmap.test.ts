import { describe, expect, it } from 'vitest';
import { distanceMeters, pathLengthMeters, pointToSegmentMeters, simplifyMeters } from './geometry';
import {
  decodeParts,
  decodePolyline5,
  encodeParts,
  encodePolyline5,
  type LngLat,
} from './polyline';
import { applyPrivacy, sanitizeZones, type PrivacyZone } from './privacy';
import {
  activityDay,
  buildTrackGeometry,
  classifySport,
  fileActivityId,
  MAX_ENCODED_LENGTH,
  retrimEncoded,
} from './track';

/** Metres to degrees at Perth's latitude, near enough for building fixtures. */
const LAT0 = -31.95;
const LNG0 = 115.86;
const M_LAT = 1 / 111_195;
const M_LNG = 1 / (111_195 * Math.cos((LAT0 * Math.PI) / 180));
/**
 * The 120,000-point tracks take 2 to 3 s each on a laptop and have run past Vitest's 5 s default
 * on a busy CI runner (5.97 s on 2026-12-09), so they get explicit headroom.
 */
const HEAVY_TEST_TIMEOUT_MS = 30_000;

/** A straight west-to-east line through (x metres, y metres) from the origin, one point per `step`. */
function line(fromX: number, toX: number, y = 0, step = 10): LngLat[] {
  const out: LngLat[] = [];
  for (let x = fromX; x <= toX + 1e-9; x += step) out.push([LNG0 + x * M_LNG, LAT0 + y * M_LAT]);
  return out;
}

const zoneAt = (x: number, y: number, radiusM: number): PrivacyZone => ({
  lng: LNG0 + x * M_LNG,
  lat: LAT0 + y * M_LAT,
  radiusM,
});

function maxDistanceToAnyZone(parts: LngLat[][], zone: PrivacyZone): number {
  let min = Infinity;
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      min = Math.min(min, distanceMeters(part[i]!, [zone.lng, zone.lat]));
      if (i > 0) min = Math.min(min, pointToSegmentMeters([zone.lng, zone.lat], part[i - 1]!, part[i]!));
    }
  }
  return min;
}

describe('polyline5', () => {
  it('round-trips to five decimals, including negative and antimeridian values', () => {
    const coords: LngLat[] = [
      [115.86012, -31.95034],
      [115.86112, -31.94934],
      [-179.99999, 89.99999],
      [179.99999, -89.99999],
      [0, 0],
      [-0.00001, 0.00001],
    ];
    expect(decodePolyline5(encodePolyline5(coords))).toEqual(coords);
  });

  it('matches the reference encoding', () => {
    // Google's documented example.
    const coords: LngLat[] = [
      [-120.2, 38.5],
      [-120.95, 40.7],
      [-126.453, 43.252],
    ];
    expect(encodePolyline5(coords)).toBe('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
  });

  it('keeps disconnected parts apart and never uses the separator inside a part', () => {
    const a = line(0, 500);
    const b = line(900, 1500);
    const encoded = encodeParts([a, b]);
    expect(encoded.split(';')).toHaveLength(2);
    const decoded = decodeParts(encoded);
    expect(decoded).toHaveLength(2);
    expect(decoded[0]).toHaveLength(a.length);
    expect(decoded[1]![0]![0]).toBeCloseTo(b[0]![0], 5);
  });

  it('never throws on garbage', () => {
    for (const junk of ['', ';', ';;;', '\u0000\u0001', '~~~~~~~~~~~~~~~~~~~~', 'abc;\n;_p~iF', '_p~iF']) {
      expect(() => decodeParts(junk)).not.toThrow();
      expect(() => decodePolyline5(junk)).not.toThrow();
    }
    expect(decodeParts('~~~~~~~~~~~~~~~~~~~~')).toEqual([]);
  });
});

describe('simplifyMeters', () => {
  it('drops points within tolerance and keeps corners and both ends', () => {
    const wobble: LngLat[] = line(0, 1000).map((c, i) => [c[0], c[1] + (i % 2 ? 3 : -3) * M_LAT]);
    const corner: LngLat[] = [...wobble, [LNG0 + 1000 * M_LNG, LAT0 + 500 * M_LAT]];
    const out = simplifyMeters(corner, 15);
    expect(out.length).toBeLessThanOrEqual(4);
    expect(out[0]).toEqual(corner[0]);
    expect(out[out.length - 1]).toEqual(corner[corner.length - 1]);
    for (const p of corner) {
      let best = Infinity;
      for (let i = 1; i < out.length; i++) best = Math.min(best, pointToSegmentMeters(p, out[i - 1]!, out[i]!));
      expect(best).toBeLessThanOrEqual(15.5);
    }
  });

  it('handles 200,000 points without recursion limits', () => {
    const big: LngLat[] = [];
    for (let i = 0; i < 200_000; i++) {
      big.push([LNG0 + i * 2 * M_LNG, LAT0 + Math.sin(i / 300) * 400 * M_LAT]);
    }
    const out = simplifyMeters(big, 15);
    expect(out.length).toBeGreaterThan(100);
    expect(out.length).toBeLessThan(20_000);
  });
});

describe('applyPrivacy', () => {
  it('returns the track unchanged with no zones', () => {
    const track = line(0, 1000);
    expect(applyPrivacy(track, { zones: [] })).toEqual([track]);
  });

  it('removes everything inside a zone at the start, with nothing left within the radius', () => {
    const zone = zoneAt(0, 0, 300);
    const parts = applyPrivacy(line(0, 2000), { zones: [zone] });
    expect(parts).toHaveLength(1);
    expect(maxDistanceToAnyZone(parts, zone)).toBeGreaterThan(300);
    // The extra pull-back is bounded: no more than 40% of the radius beyond the circle.
    expect(distanceMeters(parts[0]![0]!, [zone.lng, zone.lat])).toBeLessThanOrEqual(300 + 120 + 10);
  });

  it('splits a track that passes through a zone and never bridges the gap', () => {
    const zone = zoneAt(1000, 0, 250);
    const parts = applyPrivacy(line(0, 2000), { zones: [zone] });
    expect(parts).toHaveLength(2);
    expect(maxDistanceToAnyZone(parts, zone)).toBeGreaterThan(250);
    const west = parts[0]!;
    const east = parts[1]!;
    expect(west[west.length - 1]![0]).toBeLessThan(zone.lng);
    expect(east[0]![0]).toBeGreaterThan(zone.lng);
    // No single segment in any part is longer than the sampling step: nothing spans the hole.
    for (const part of parts) {
      for (let i = 1; i < part.length; i++) expect(distanceMeters(part[i - 1]!, part[i]!)).toBeLessThan(11);
    }
  });

  it('cuts a sparse segment that crosses a zone although both of its ends are outside', () => {
    const zone = zoneAt(500, 20, 100);
    const sparse: LngLat[] = [
      [LNG0 - 400 * M_LNG, LAT0],
      [LNG0, LAT0],
      [LNG0 + 1000 * M_LNG, LAT0],
      [LNG0 + 1400 * M_LNG, LAT0],
    ];
    const parts = applyPrivacy(sparse, { zones: [zone] });
    expect(parts.length).toBe(2);
    expect(maxDistanceToAnyZone(parts, zone)).toBeGreaterThan(100);
    // The cut is near the zone, not a whole segment away.
    expect(pathLengthMeters(parts[0]!) + pathLengthMeters(parts[1]!)).toBeGreaterThan(1400);
  });

  it('yields nothing for a track entirely inside a zone', () => {
    expect(applyPrivacy(line(0, 200), { zones: [zoneAt(100, 0, 500)] })).toEqual([]);
  });

  it('treats a point exactly on the boundary as inside', () => {
    const zone = zoneAt(0, 0, 200);
    const onEdge: LngLat = [zone.lng, zone.lat + 200 * M_LAT];
    const radius = distanceMeters(onEdge, [zone.lng, zone.lat]);
    const parts = applyPrivacy([onEdge, [onEdge[0], onEdge[1] + 500 * M_LAT], [onEdge[0], onEdge[1] + 900 * M_LAT]], {
      zones: [{ ...zone, radiusM: radius }],
    });
    for (const part of parts) for (const p of part) expect(p).not.toEqual(onEdge);
  });

  it('handles overlapping and multiple zones, and an out-and-back through the same zone', () => {
    const home = zoneAt(0, 0, 300);
    const work = zoneAt(3000, 0, 300);
    const overlap = zoneAt(200, 0, 300);
    const out = line(0, 3000);
    const track = [...out, ...out.slice().reverse()];
    const zones = [home, work, overlap];
    const parts = applyPrivacy(track, { zones });
    expect(parts).toHaveLength(2);
    for (const zone of zones) expect(maxDistanceToAnyZone(parts, zone)).toBeGreaterThan(zone.radiusM);
  });

  it('is deterministic', () => {
    const zones = [zoneAt(0, 0, 300)];
    expect(applyPrivacy(line(0, 2000), { zones })).toEqual(applyPrivacy(line(0, 2000), { zones }));
  });

  it('trims the first and last N metres when asked, zone or not', () => {
    const track = line(0, 2000);
    const [part] = applyPrivacy(track, { zones: [], trimEndsM: 300 });
    expect(part).toBeDefined();
    expect(distanceMeters(part![0]!, track[0]!)).toBeGreaterThanOrEqual(299);
    expect(distanceMeters(part![part!.length - 1]!, track[track.length - 1]!)).toBeGreaterThanOrEqual(299);
    expect(pathLengthMeters(part!)).toBeLessThanOrEqual(1401);
    expect(applyPrivacy(line(0, 500), { zones: [], trimEndsM: 300 })).toEqual([]);
  });

  it('splits at a long signal gap instead of drawing a straight line across it', () => {
    const parts = applyPrivacy([...line(0, 500), ...line(5000, 5500)], { zones: [] });
    expect(parts).toHaveLength(2);
  });

  it('drops malformed zones and clamps the radius', () => {
    expect(
      sanitizeZones([
        { lat: -31.95, lng: 115.86, radiusM: 5 },
        { lat: 'x', lng: 1, radiusM: 100 },
        { lat: 95, lng: 1, radiusM: 100 },
        null,
        { lat: 1, lng: 2, radiusM: 1e9 },
        { lat: 1, lng: 2, radiusM: Number.NaN },
      ])
    ).toEqual([
      { lat: -31.95, lng: 115.86, radiusM: 100 },
      { lat: 1, lng: 2, radiusM: 2000 },
    ]);
    expect(sanitizeZones('nope')).toEqual([]);
    expect(sanitizeZones(Array.from({ length: 20 }, () => ({ lat: 1, lng: 2, radiusM: 300 })))).toHaveLength(5);
  });
});

describe('buildTrackGeometry', () => {
  it('produces a compact polyline, bbox and distance, with no point inside a zone', () => {
    const zone = zoneAt(0, 0, 300);
    const g = buildTrackGeometry(line(0, 10_000), { zones: [zone] });
    expect(g).not.toBeNull();
    expect(g!.encoded.length).toBeLessThan(40);
    expect(g!.distanceMeters).toBeGreaterThan(9_500);
    expect(g!.distanceMeters).toBeLessThan(9_700);
    expect(g!.bbox[0]).toBeLessThan(g!.bbox[2]);
    expect(maxDistanceToAnyZone(decodeParts(g!.encoded), zone)).toBeGreaterThan(299);
  });

  it('keeps stored points and the lines between them outside the radius, after simplifying and rounding', () => {
    const zone = zoneAt(0, 0, 300);
    // Skims the zone: a wide arc a few metres outside its edge, then away. Simplifying an arc
    // pulls the line towards the centre, and rounding moves points by up to a metre.
    const skim: LngLat[] = [];
    for (let deg = -80; deg <= 80; deg += 0.5) {
      const a = (deg * Math.PI) / 180;
      skim.push([LNG0 + Math.sin(a) * 303 * M_LNG, LAT0 + Math.cos(a) * 303 * M_LAT]);
    }
    skim.push(...line(310, 3_000, 50));
    // Leaves from inside the zone, as a run from home does.
    const leaving = line(0, 3_000);
    for (const track of [skim, leaving]) {
      const g = buildTrackGeometry(track, { zones: [zone] });
      expect(g).not.toBeNull();
      expect(maxDistanceToAnyZone(decodeParts(g!.encoded), zone)).toBeGreaterThanOrEqual(300);
      // Already clear of the zone: applying the same settings again changes nothing.
      expect(retrimEncoded(g!.encoded, { zones: [zone] })).toBeNull();
    }
  });

  it('cuts a track again when coarsening it to fit the column brought it into a zone', () => {
    // A tight zig-zag, too long for the column until the tolerance reaches 60 m. One stretch runs straight past a zone, 5 m
    // inside its edge but for a 27 m bump that keeps it clear. At 15 m the bump survives; the
    // coarser tolerance the column forces flattens it, and the line then clips the zone.
    const zone = zoneAt(75_000, -145, 150);
    const big: LngLat[] = [];
    const at = (x: number, y: number): LngLat => [LNG0 + x * M_LNG, LAT0 + y * M_LAT];
    let x = 0;
    for (let i = 0; i < 120_000; i++) {
      x += 60;
      const row = Math.floor(x / 150_000);
      const col = x % 150_000;
      if (row === 0 && col > 74_000 && col <= 76_000) {
        for (let fine = col - 50; fine <= col; fine += 10) {
          const dx = Math.abs(fine - 75_000);
          big.push(at(fine, 27 * Math.min(1, Math.max(0, (200 - dx) / 80))));
        }
        continue;
      }
      big.push(at(col, (i % 2 ? 50 : -50) + row * 500));
    }
    const untrimmed = buildTrackGeometry(big, { zones: [], splitGaps: false });
    expect(maxDistanceToAnyZone(decodeParts(untrimmed!.encoded), zone)).toBeLessThan(150);

    const g = buildTrackGeometry(big, { zones: [zone], splitGaps: false });
    expect(g).not.toBeNull();
    expect(g!.encoded.length).toBeLessThanOrEqual(MAX_ENCODED_LENGTH);
    expect(maxDistanceToAnyZone(decodeParts(g!.encoded), zone)).toBeGreaterThanOrEqual(150);
  }, HEAVY_TEST_TIMEOUT_MS);

  it('returns null when the whole track is hidden or too short', () => {
    expect(buildTrackGeometry(line(0, 200), { zones: [zoneAt(0, 0, 1000)] })).toBeNull();
    expect(buildTrackGeometry(line(0, 50), { zones: [] })).toBeNull();
    expect(buildTrackGeometry([], { zones: [] })).toBeNull();
  });

  it('coarsens a huge track until it fits the column', () => {
    const big: LngLat[] = [];
    let x = 0;
    let y = 0;
    for (let i = 0; i < 120_000; i++) {
      // A zig-zag that Douglas-Peucker at 15 m cannot shorten.
      x += 60;
      y = i % 2 ? 200 : -200;
      big.push([LNG0 + (x % 150_000) * M_LNG, LAT0 + (y + Math.floor(x / 150_000) * 500) * M_LAT]);
    }
    const g = buildTrackGeometry(big, { zones: [], splitGaps: false });
    expect(g).not.toBeNull();
    expect(g!.encoded.length).toBeLessThanOrEqual(MAX_ENCODED_LENGTH);
  }, HEAVY_TEST_TIMEOUT_MS);
});

describe('retrimEncoded', () => {
  it('is a no-op when no zone touches the stored track', () => {
    const g = buildTrackGeometry(line(0, 5000), { zones: [] })!;
    expect(retrimEncoded(g.encoded, { zones: [zoneAt(0, 5000, 300)] })).toBeNull();
    expect(retrimEncoded(g.encoded, { zones: [] })).toBeNull();
  });

  it('cuts a stored track when a zone is added later, without bridging', () => {
    const g = buildTrackGeometry(line(0, 5000), { zones: [] })!;
    const zone = zoneAt(2500, 0, 300);
    const result = retrimEncoded(g.encoded, { zones: [zone] });
    expect(result?.geometry).toBeTruthy();
    const parts = decodeParts(result!.geometry!.encoded);
    // The stored line is a single 5 km segment after simplification: both sides must survive,
    // and nothing may cross the zone.
    expect(parts.length).toBe(2);
    expect(maxDistanceToAnyZone(parts, zone)).toBeGreaterThan(300);
    expect(result!.geometry!.distanceMeters).toBeGreaterThan(4000);
    expect(result!.geometry!.encoded.length).toBeLessThan(60);
  });

  it('reports a track that is now entirely hidden', () => {
    const g = buildTrackGeometry(line(0, 800), { zones: [] })!;
    expect(retrimEncoded(g.encoded, { zones: [zoneAt(400, 0, 1500)] })).toEqual({ geometry: null });
  });
});

describe('ids, sport and date', () => {
  it('gives the same id for the same start second and a different one otherwise', async () => {
    const a = await fileActivityId(line(0, 100), 1_760_000_000_500);
    const b = await fileActivityId(line(50, 900), 1_760_000_000_900);
    const c = await fileActivityId(line(0, 100), 1_760_000_001_000);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^t-[0-9a-f]{32}$/);
  });

  it('falls back to a geometry hash without a start time', async () => {
    const a = await fileActivityId(line(0, 100), undefined);
    expect(a).toBe(await fileActivityId(line(0, 100), undefined));
    expect(a).not.toBe(await fileActivityId(line(0, 110), undefined));
    expect(a).toMatch(/^g-[0-9a-f]{32}$/);
  });

  it('classifies by the declared sport, then by average speed', () => {
    expect(classifySport('bike', 1000, 1000)).toBe('bike');
    expect(classifySport(undefined, 10_000, 3600)).toBe('run');
    expect(classifySport(undefined, 30_000, 3600)).toBe('bike');
    expect(classifySport(undefined, 300_000, 3600)).toBe('other');
    expect(classifySport(undefined, 10_000, undefined)).toBe('other');
  });

  it('stores only the calendar day', () => {
    expect(activityDay(Date.UTC(2026, 4, 17, 21, 43, 12))).toBe('2026-05-17T00:00:00.000Z');
    expect(activityDay(undefined)).toBeNull();
    expect(activityDay(0)).toBeNull();
    expect(activityDay(Date.now() + 10 * 86_400_000)).toBeNull();
  });
});
