import { describe, expect, it } from 'vitest';
import {
  buildPoiOverpassQuery,
  buildPoiPostpassSql,
  classifyPoiTags,
  dedupePois,
  parsePoiQuery,
  pointInTile,
  poisFromOverpass,
  poisFromPostpass,
  tileBbox,
  tileCacheKey,
  tileIndex,
  tilesForBbox,
} from './tiles';

const q = (s: string) => parsePoiQuery(new URLSearchParams(s));

describe('parsePoiQuery', () => {
  it('accepts a valid bbox and normalises types to sorted, unique order', () => {
    const r = q('bbox=115.80,-31.98,115.90,-31.90&types=cafe,water,cafe');
    expect(r).toEqual({
      ok: true,
      query: { bbox: { minLng: 115.8, minLat: -31.98, maxLng: 115.9, maxLat: -31.9 }, types: ['water', 'cafe'] },
    });
  });

  it('defaults to all types', () => {
    const r = q('bbox=0,0,0.1,0.1');
    expect(r.ok && r.query.types).toEqual(['water', 'toilet', 'cafe']);
  });

  it('accepts exactly 0.15° and rejects anything larger', () => {
    expect(q('bbox=10.05,20.05,10.2,20.2').ok).toBe(true);
    expect(q('bbox=10,20,10.150001,20.1').ok).toBe(false);
    expect(q('bbox=10,20,10.1,20.150001').ok).toBe(false);
    expect(q('bbox=-0.1,-0.1,0.05,0.05').ok).toBe(true);
  });

  it.each([
    ['', 'missing bbox'],
    ['bbox=1,2,3', 'three numbers'],
    ['bbox=1,2,3,4,5', 'five numbers'],
    ['bbox=a,2,3,4', 'non-numeric'],
    ['bbox=1e1,2,3,4', 'exponent'],
    ['bbox=0x1,2,3,4', 'hex'],
    ['bbox= 1,2,3,4', 'whitespace'],
    ['bbox=Infinity,2,3,4', 'infinity'],
    ['bbox=0.1,0,0,0.1', 'inverted lng'],
    ['bbox=0,0.1,0.1,0.1', 'zero height'],
    ['bbox=-181,0,-180.9,0.1', 'lng out of range'],
    ['bbox=0,90,0.1,90.1', 'lat out of range'],
    ['bbox=0,0,0.1,0.1&bbox=0,0,0.1,0.1', 'repeated bbox'],
    ['bbox=0,0,0.1,0.1&types=water,beer', 'unknown type'],
    ['bbox=0,0,0.1,0.1&types=', 'empty types'],
    ['bbox=0,0,0.1,0.1&types=water&types=cafe', 'repeated types'],
    ['bbox=0,0,0.1,0.1&callback=x', 'unknown parameter'],
  ])('rejects %s (%s)', (input) => {
    expect(q(input).ok).toBe(false);
  });
});

describe('tile maths', () => {
  it('indexes exactly on grid lines without float error', () => {
    expect(tileIndex(0.15)).toBe(3); // 0.15 / 0.05 is 2.9999999999999996 in floating point
    expect(tileIndex(0.1)).toBe(2);
    expect(tileIndex(0.149999)).toBe(2);
    expect(tileIndex(0)).toBe(0);
  });

  it('handles negative coordinates (floor, not truncation)', () => {
    expect(tileIndex(-0.01)).toBe(-1);
    expect(tileIndex(-0.05)).toBe(-1);
    expect(tileIndex(-0.050001)).toBe(-2);
    expect(tileIndex(-31.95)).toBe(-639);
    expect(tileIndex(-180)).toBe(-3600);
    expect(tileIndex(179.99)).toBe(3599);
  });

  it('a bbox aligned to the grid covers exactly its tiles (upper edges exclusive)', () => {
    expect(tilesForBbox({ minLng: 0, minLat: 0, maxLng: 0.1, maxLat: 0.05 })).toEqual([
      { x: 0, y: 0 },
      { x: 1, y: 0 },
    ]);
  });

  it('an unaligned 0.15° bbox touches 4 × 4 tiles', () => {
    expect(tilesForBbox({ minLng: 0.01, minLat: 0.01, maxLng: 0.16, maxLat: 0.16 })).toHaveLength(16);
  });

  it('works across the equator and prime meridian', () => {
    const tiles = tilesForBbox({ minLng: -0.02, minLat: -0.02, maxLng: 0.02, maxLat: 0.02 });
    expect(tiles).toEqual([
      { x: -1, y: -1 },
      { x: 0, y: -1 },
      { x: -1, y: 0 },
      { x: 0, y: 0 },
    ]);
  });

  it('tile bounds round-trip and points on edges belong to exactly one tile', () => {
    const tile = { x: 2316, y: -640 };
    const b = tileBbox(tile);
    expect(b).toEqual({ minLng: 115.8, minLat: -32, maxLng: 115.85, maxLat: -31.95 });
    expect(pointInTile(tile, b.minLng, b.minLat)).toBe(true);
    expect(pointInTile(tile, b.maxLng, b.minLat)).toBe(false);
    expect(pointInTile(tile, b.minLng, b.maxLat)).toBe(false);
    expect(pointInTile({ x: 2317, y: -640 }, b.maxLng, b.minLat)).toBe(true);
    expect(pointInTile({ x: 2316, y: -639 }, b.minLng, b.maxLat)).toBe(true);
  });
});

describe('cache keying', () => {
  it('depends only on origin, version, type set and tile', () => {
    const a = tileCacheKey('https://wayline.run', { x: 1, y: -2 }, ['water', 'cafe']);
    const b = tileCacheKey('https://wayline.run', { x: 1, y: -2 }, ['cafe', 'water']);
    expect(a).toBe(b);
    expect(a).toBe('https://wayline.run/api/pois/__cache/v1/cafe+water/1/-2');
    expect(tileCacheKey('https://wayline.run', { x: 1, y: -2 }, ['water'])).not.toBe(a);
    expect(tileCacheKey('https://wayline.run', { x: 2, y: -2 }, ['water', 'cafe'])).not.toBe(a);
  });
});

describe('queries', () => {
  it('only asks for the requested types', () => {
    const sql = buildPoiPostpassSql({ x: 0, y: 0 }, ['toilet']);
    expect(sql).toContain("'toilets'");
    expect(sql).not.toContain('drinking_water');
    expect(sql).toContain('ST_MakeEnvelope(0.00000, 0.00000, 0.05000, 0.05000, 4326)');
    const ql = buildPoiOverpassQuery({ x: -1, y: -1 }, ['water', 'cafe']);
    expect(ql).toContain('(-0.05000,-0.05000,0.00000,0.00000)');
    expect(ql).toContain('"cafe"');
    expect(ql).not.toContain('toilets');
  });
});

describe('parsing and dedupe', () => {
  const tile = { x: 0, y: 0 };

  it('classifies tags within the requested set', () => {
    expect(classifyPoiTags({ amenity: 'drinking_water' }, ['water'])).toBe('water');
    expect(classifyPoiTags({ man_made: 'water_tap' }, ['water'])).toBe('water');
    expect(classifyPoiTags({ amenity: 'drinking_water', drinking_water: 'no' }, ['water'])).toBeNull();
    expect(classifyPoiTags({ amenity: 'cafe' }, ['water'])).toBeNull();
    expect(classifyPoiTags({ amenity: 'toilets' }, ['toilet', 'cafe'])).toBe('toilet');
  });

  it('parses Postpass features, drops points outside the tile and dedupes', () => {
    const pois = poisFromPostpass(
      [
        { geometry: { type: 'Point', coordinates: [0.01, 0.02] }, properties: { amenity: 'cafe', name: '  Bean   There ' } },
        { geometry: { type: 'Point', coordinates: [0.01, 0.02] }, properties: { amenity: 'cafe', name: null } },
        { geometry: { type: 'Point', coordinates: [0.05, 0.02] }, properties: { amenity: 'cafe' } },
        { geometry: { type: 'Point', coordinates: [0.03, 0.03] }, properties: { amenity: 'bench' } },
        { geometry: { type: 'Point' }, properties: { amenity: 'cafe' } },
      ],
      tile,
      ['cafe']
    );
    expect(pois).toEqual([{ id: 'cafe:0.020000,0.010000', type: 'cafe', lng: 0.01, lat: 0.02, name: 'Bean There' }]);
  });

  it('parses Overpass elements (nodes and way centres) and filters private access', () => {
    const pois = poisFromOverpass(
      [
        { type: 'node', id: 1, lat: 0.01, lon: 0.01, tags: { amenity: 'drinking_water' } },
        { type: 'way', id: 2, center: { lat: 0.02, lon: 0.02 }, tags: { amenity: 'toilets', name: 'Park WC' } },
        { type: 'node', id: 3, lat: 0.03, lon: 0.03, tags: { amenity: 'toilets', access: 'customers' } },
      ],
      tile,
      ['water', 'toilet']
    );
    expect(pois.map((p) => [p.type, p.name])).toEqual([
      ['water', undefined],
      ['toilet', 'Park WC'],
    ]);
  });

  it('dedupes across tiles and keeps a name seen later', () => {
    const merged = dedupePois([
      { id: 'a', type: 'water', lng: 0, lat: 0 },
      { id: 'b', type: 'cafe', lng: 1, lat: 1 },
      { id: 'a', type: 'water', lng: 0, lat: 0, name: 'Tap' },
    ]);
    expect(merged).toEqual([
      { id: 'a', type: 'water', lng: 0, lat: 0, name: 'Tap' },
      { id: 'b', type: 'cafe', lng: 1, lat: 1 },
    ]);
  });
});
