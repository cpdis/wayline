import { describe, expect, it } from 'vitest';
import { tilesForBbox } from '../../worker/pois/tiles';
import { inferGarminCoursePointType } from './garminCourse';
import {
  planPoiRequests,
  poiPinText,
  poiTileIndex,
  splitByTile,
  tilesForBounds,
  type Poi,
} from './poiClient';

describe('poiClient tile grid', () => {
  it('matches the Worker grid, including negative coordinates and edges', () => {
    const cases = [
      { west: 115.81, south: -31.99, east: 115.93, north: -31.91 },
      { west: -0.07, south: -0.02, east: 0.05, north: 0.1 },
      { west: -122.45, south: 37.75, east: -122.4, north: 37.8 },
    ];
    for (const c of cases) {
      const worker = tilesForBbox({ minLng: c.west, minLat: c.south, maxLng: c.east, maxLat: c.north });
      expect(tilesForBounds(c)).toEqual(worker);
    }
    expect(poiTileIndex(-0.05)).toBe(-1);
    expect(poiTileIndex(0.15)).toBe(3);
  });

  it('refuses viewports with too many tiles', () => {
    expect(tilesForBounds({ west: 0, south: 0, east: 1, north: 1 })).toBeNull();
  });

  it('plans aligned 3 x 3 blocks that never exceed 0.15 deg, skipping memoised tiles', () => {
    const tiles = tilesForBounds({ west: 0.01, south: 0.01, east: 0.24, north: 0.09 })!;
    expect(tiles).toHaveLength(10);
    const plans = planPoiRequests(tiles, (k) => k === '0,0');
    for (const p of plans) {
      const [a, b, c, d] = p.bbox.split(',').map(Number) as [number, number, number, number];
      expect(c - a).toBeLessThanOrEqual(0.15 + 1e-9);
      expect(d - b).toBeLessThanOrEqual(0.15 + 1e-9);
    }
    expect(plans.map((p) => p.bbox)).toEqual(['0,0,0.15,0.1', '0.15,0,0.25,0.1']);
    expect(planPoiRequests(tiles, () => true)).toEqual([]);
  });

  it('plans blocks correctly west of Greenwich', () => {
    const plans = planPoiRequests([{ x: -1, y: -1 }, { x: 0, y: -1 }], () => false);
    expect(plans.map((p) => p.bbox)).toEqual(['-0.05,-0.05,0,0', '0,-0.05,0.05,0']);
  });

  it('splits a response over the tiles it covered', () => {
    const pois: Poi[] = [
      { id: 'a', type: 'water', lng: 0.01, lat: 0.01 },
      { id: 'b', type: 'cafe', lng: 0.06, lat: 0.01 },
    ];
    const split = splitByTile(pois, [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }]);
    expect(split.get('0,0')?.map((p) => p.id)).toEqual(['a']);
    expect(split.get('1,0')?.map((p) => p.id)).toEqual(['b']);
    expect(split.get('2,0')).toEqual([]);
  });
});

describe('Pin to route text', () => {
  it('maps to the right Garmin course point type even when the name says otherwise', () => {
    expect(inferGarminCoursePointType(poiPinText({ type: 'water' }))).toBe('WATER');
    expect(inferGarminCoursePointType(poiPinText({ type: 'toilet', name: 'Waterfront Park' }))).toBe('TOILET');
    expect(inferGarminCoursePointType(poiPinText({ type: 'cafe', name: 'The Water Tap' }))).toBe('FOOD');
    expect(poiPinText({ type: 'cafe', name: '  Bean   There ' })).toBe('Cafe · Bean There');
    expect(poiPinText({ type: 'toilet', name: 'toilets' })).toBe('Toilets');
  });

  it('keeps the label inside Garmin’s 40-character course point name', () => {
    const text = poiPinText({ type: 'toilet', name: 'A very long park name that goes on and on and on' });
    expect(inferGarminCoursePointType(text.slice(0, 40))).toBe('TOILET');
  });
});
