import { describe, expect, it } from 'vitest';
import { buildDistanceMarkers, haversineMeters, METERS_PER_MILE } from './geo';
import { distanceMarkerTier, distanceMarkersGeoJSON } from '../components/distanceMarkerLayers';

/** geo.ts haversine uses R = 6371000, so along a meridian distance is exactly linear in latitude. */
const M_PER_DEG = (Math.PI / 180) * 6371000;
const LNG = 115.84;
const LAT0 = -31.95;
const at = (meters: number): [number, number, number] => [LNG, LAT0 + meters / M_PER_DEG, 0];

/** A straight line due north, with a vertex every `every` metres (and one at the end). */
function line(from: number, to: number, every: number): [number, number, number][] {
  const pts: [number, number, number][] = [];
  for (let d = from; d < to; d += every) pts.push(at(d));
  pts.push(at(to));
  return pts;
}

describe('buildDistanceMarkers', () => {
  it('puts each kilometre marker exactly on the line, numbered from 1, none at 0', () => {
    const markers = buildDistanceMarkers([{ coords: line(0, 5500, 700) }], 'km');
    expect(markers.map((m) => m.count)).toEqual([1, 2, 3, 4, 5]);
    markers.forEach((m, i) => {
      expect(m.lng).toBe(LNG);
      expect(m.lat).toBeCloseTo(at((i + 1) * 1000)[1], 10);
      expect(haversineMeters(LNG, LAT0, m.lng, m.lat)).toBeCloseTo((i + 1) * 1000, 6);
    });
  });

  it('follows the unit: miles on the same line', () => {
    const markers = buildDistanceMarkers([{ coords: line(0, 5500, 700) }], 'mi');
    expect(markers).toHaveLength(3);
    markers.forEach((m, i) => {
      expect(m.lat).toBeCloseTo(at((i + 1) * METERS_PER_MILE)[1], 10);
    });
  });

  it('a route shorter than one unit has no markers; exactly one unit puts one at the end', () => {
    expect(buildDistanceMarkers([{ coords: line(0, 999, 100) }], 'km')).toEqual([]);
    expect(buildDistanceMarkers([{ coords: line(0, 1500, 100) }], 'mi')).toEqual([]);
    expect(buildDistanceMarkers([], 'km')).toEqual([]);
    expect(buildDistanceMarkers([{ coords: [at(0)] }], 'km')).toEqual([]);
    const one = buildDistanceMarkers([{ coords: [at(0), at(1000)] }], 'km');
    expect(one).toHaveLength(1);
    expect(one[0]!.lat).toBeCloseTo(at(1000)[1], 10);
  });

  it('counts distance across segments, ignoring the duplicated join point', () => {
    const whole = buildDistanceMarkers([{ coords: line(0, 4200, 300) }], 'km');
    // Each leg repeats the previous leg's last point, as routed segments do.
    const joined = buildDistanceMarkers(
      [{ coords: line(0, 1300, 300) }, { coords: line(1300, 2950, 300) }, { coords: line(2950, 4200, 300) }],
      'km'
    );
    expect(joined).toHaveLength(4);
    joined.forEach((m, i) => {
      expect(m.count).toBe(i + 1);
      expect(m.lat).toBeCloseTo(whole[i]!.lat, 10);
    });
    // A leg that does not repeat the join point is still measured from the previous point.
    const unrepeated = buildDistanceMarkers(
      [{ coords: line(0, 1300, 300) }, { coords: line(1300, 4200, 300).slice(1) }],
      'km'
    );
    expect(unrepeated.map((m) => m.lat)).toEqual(joined.map((m) => m.lat));
  });

  it('a marker landing exactly on a join is placed once', () => {
    const markers = buildDistanceMarkers([{ coords: [at(0), at(1000)] }, { coords: [at(1000), at(2000)] }], 'km');
    expect(markers.map((m) => m.count)).toEqual([1, 2]);
    expect(markers[0]!.lat).toBeCloseTo(at(1000)[1], 10);
  });

  it('skips repeated vertices and non-finite coordinates without NaN', () => {
    const coords = [at(0), at(0), [Number.NaN, LAT0, 0], at(600), at(600), at(1200)];
    const markers = buildDistanceMarkers([{ coords }], 'km');
    expect(markers).toHaveLength(1);
    expect(Number.isFinite(markers[0]!.lat)).toBe(true);
    expect(markers[0]!.lat).toBeCloseTo(at(1000)[1], 10);
  });
});

describe('distance marker features', () => {
  it('tiers thin markers by zoom (every 5th, 10th, 50th, 100th)', () => {
    expect([1, 4, 5, 10, 15, 20, 50, 60, 100, 150, 200].map(distanceMarkerTier)).toEqual([
      1, 1, 5, 10, 5, 10, 50, 10, 100, 50, 100,
    ]);
  });

  it('builds point features carrying count, tier and label', () => {
    const fc = distanceMarkersGeoJSON([{ lng: 1, lat: 2, count: 10 }]);
    expect(fc.features).toEqual([
      {
        type: 'Feature',
        properties: { count: 10, tier: 10, label: '10' },
        geometry: { type: 'Point', coordinates: [1, 2] },
      },
    ]);
  });
});
