import { describe, expect, it } from 'vitest';
import { parseTrack } from '../routeImport';
import { FIT_EPOCH_OFFSET_S, fitCrc16 } from './fit';

/*
 * FIT files are assembled byte by byte here from the protocol description, not with the
 * decoder's own helpers, so the decoder is checked against the spec. The CRC used by the
 * builder is a plain bitwise CRC-16/ARC (reflected poly 0xA001, init 0), which is what
 * the FIT SDK's nibble-table CRC computes.
 */

function crc16Arc(bytes: number[]): number {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
  }
  return crc & 0xffff;
}

class Bytes {
  readonly out: number[] = [];
  u8(...v: number[]) {
    for (const x of v) this.out.push(x & 0xff);
    return this;
  }
  u16(raw: number, little: boolean) {
    const v = Math.round(raw);
    return little ? this.u8(v, v >> 8) : this.u8(v >> 8, v);
  }
  u32(raw: number, little: boolean) {
    const v = Math.round(raw);
    const b = [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
    return this.u8(...(little ? b : b.reverse()));
  }
  i32(v: number, little: boolean) {
    return this.u32(v >>> 0, little);
  }
  str(s: string, size: number) {
    const b = Array.from(new TextEncoder().encode(s)).slice(0, size - 1);
    while (b.length < size) b.push(0);
    return this.u8(...b);
  }
}

type FieldSpec = [num: number, size: number, baseType: number];

/** Definition message: normal header with bit 6 set; bit 5 when developer fields follow. */
function definition(
  b: Bytes,
  local: number,
  little: boolean,
  global: number,
  fields: FieldSpec[],
  devFields: FieldSpec[] = []
) {
  b.u8(0x40 | (devFields.length > 0 ? 0x20 : 0) | local);
  b.u8(0); // reserved
  b.u8(little ? 0 : 1); // architecture
  b.u16(global, little);
  b.u8(fields.length);
  for (const f of fields) b.u8(...f);
  if (devFields.length > 0) {
    b.u8(devFields.length);
    for (const f of devFields) b.u8(...f);
  }
}

function wrapFit(records: number[], opts: { headerSize?: 12 | 14; corruptCrc?: boolean } = {}) {
  const headerSize = opts.headerSize ?? 14;
  const h = new Bytes();
  h.u8(headerSize, 0x20); // header size, protocol 2.0
  h.u16(2132, true); // profile version
  h.u32(records.length, true);
  h.u8(0x2e, 0x46, 0x49, 0x54); // ".FIT"
  if (headerSize === 14) h.u16(crc16Arc(h.out), true);
  const all = [...h.out, ...records];
  let crc = crc16Arc(all);
  if (opts.corruptCrc) crc ^= 0x1234;
  all.push(crc & 0xff, crc >> 8);
  return new Uint8Array(all);
}

const semi = (deg: number) => Math.round((deg * 2 ** 31) / 180);
const T0 = 1_000_000_000; // FIT seconds; T0 % 32 === 0
const toMs = (fitSeconds: number) => (fitSeconds + FIT_EPOCH_OFFSET_S) * 1000;

/** Activity file mixing a big-endian record definition with developer fields and a
 * little-endian compressed-timestamp record definition. */
function buildActivityFit(opts?: { corruptCrc?: boolean; headerSize?: 12 | 14 }) {
  const b = new Bytes();
  // file_id (global 0), little endian: type=4 (activity)
  definition(b, 0, true, 0, [
    [0, 1, 0x00],
    [1, 2, 0x84],
    [4, 4, 0x86],
  ]);
  b.u8(0x00).u8(4).u16(1, true).u32(T0 - 10, true);

  // record (global 20) on local 1, BIG endian, with one 3-byte developer field
  definition(
    b,
    1,
    false,
    20,
    [
      [253, 4, 0x86],
      [0, 4, 0x85],
      [1, 4, 0x85],
      [2, 2, 0x84],
    ],
    [[0, 3, 0]]
  );
  // altitude raw = (m + 500) * 5
  b.u8(0x01).u32(T0, false).i32(semi(47.5), false).i32(semi(-122.25), false).u16((100 + 500) * 5, false).u8(0xaa, 0xbb, 0xcc);
  b.u8(0x01).u32(T0 + 1, false).i32(semi(47.501), false).i32(semi(-122.249), false).u16((101.4 + 500) * 5, false).u8(1, 2, 3);
  // invalid position (sint32 invalid) -> skipped
  b.u8(0x01).u32(T0 + 2, false).i32(0x7fffffff, false).i32(0x7fffffff, false).u16(0xffff, false).u8(0, 0, 0);

  // record on local 2, little endian, no timestamp field, enhanced_altitude
  definition(b, 2, true, 20, [
    [0, 4, 0x85],
    [1, 4, 0x85],
    [78, 4, 0x86],
  ]);
  // compressed timestamp header: bit7, local type in bits 5-6, 5-bit offset
  // last timestamp is T0+2 (offset 2) -> offset 5 => T0+5
  b.u8(0x80 | (2 << 5) | 5).i32(semi(47.502), true).i32(semi(-122.248), true).u32((250.2 + 500) * 5, true);
  // offset 3 < 5 => rollover: T0 + 32 + 3
  b.u8(0x80 | (2 << 5) | 3).i32(semi(47.503), true).i32(semi(-122.247), true).u32((-20 + 500) * 5, true);

  // session (global 18): sport (field 5) = 1 running
  definition(b, 3, true, 18, [[5, 1, 0x00]]);
  b.u8(0x03).u8(1);
  return wrapFit(b.out, opts);
}

describe('fitCrc16', () => {
  it('matches the CRC-16/ARC check value', () => {
    const bytes = new TextEncoder().encode('123456789');
    expect(fitCrc16(bytes)).toBe(0xbb3d);
    expect(crc16Arc(Array.from(bytes))).toBe(0xbb3d);
  });
});

describe('FIT decoding', () => {
  it('decodes records across endianness, developer fields and compressed timestamps', () => {
    const res = parseTrack(buildActivityFit(), 'morning.fit');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.format).toBe('fit');
    // A record without a valid position (sensor-only sample) is skipped silently.
    expect(res.warnings).toEqual([]);
    expect(res.track.sport).toBe('run');
    const pts = res.track.points;
    expect(pts).toHaveLength(4);
    const expected = [
      { lat: 47.5, lng: -122.25, ele: 100, time: toMs(T0) },
      { lat: 47.501, lng: -122.249, ele: 101.4, time: toMs(T0 + 1) },
      { lat: 47.502, lng: -122.248, ele: 250.2, time: toMs(T0 + 5) },
      { lat: 47.503, lng: -122.247, ele: -20, time: toMs(T0 + 35) },
    ];
    expected.forEach((e, i) => {
      const p = pts[i];
      expect(p).toBeDefined();
      if (!p) return;
      expect(p.lat).toBeCloseTo(e.lat, 6);
      expect(p.lng).toBeCloseTo(e.lng, 6);
      expect(p.ele).toBeCloseTo(e.ele, 6);
      expect(p.time).toBe(e.time);
    });
  });

  it('accepts a 12-byte header (no header CRC)', () => {
    const res = parseTrack(buildActivityFit({ headerSize: 12 }));
    expect(res.ok && res.track.points.length).toBe(4);
  });

  it('tolerates a bad file CRC with a warning', () => {
    const res = parseTrack(buildActivityFit({ corruptCrc: true }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.track.points).toHaveLength(4);
    expect(res.warnings.some((w) => /CRC mismatch/.test(w))).toBe(true);
  });

  it('decodes a course file with name and sport', () => {
    const b = new Bytes();
    definition(b, 0, true, 0, [[0, 1, 0x00]]);
    b.u8(0x00).u8(6); // course
    definition(b, 1, true, 31, [
      [5, 16, 0x07],
      [4, 1, 0x00],
    ]);
    b.u8(0x01).str('Lake Loop', 16).u8(2); // cycling
    definition(b, 2, false, 20, [
      [0, 4, 0x85],
      [1, 4, 0x85],
    ]);
    for (let i = 0; i < 10; i++) {
      b.u8(0x02).i32(semi(-31.95 + i * 0.001), false).i32(semi(115.86 + i * 0.001), false);
    }
    const res = parseTrack(wrapFit(b.out), 'course.fit');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.track.name).toBe('Lake Loop');
    expect(res.track.sport).toBe('bike');
    expect(res.track.points).toHaveLength(10);
    expect(res.track.points[9]?.lat).toBeCloseTo(-31.941, 6);
    expect(res.track.points[0]?.ele).toBeUndefined();
    expect(res.track.points[0]?.time).toBeUndefined();
  });

  it('imports what it can from a truncated file', () => {
    const full = buildActivityFit();
    const res = parseTrack(full.subarray(0, full.length - 20), 'cut.fit');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // CRC (2) + session messages (11) + 7 bytes of the last record were cut off
    expect(res.track.points).toHaveLength(3);
    expect(res.warnings.some((w) => /truncated/i.test(w))).toBe(true);
  });

  it('rejects a bad header without throwing', () => {
    const bad = buildActivityFit();
    bad[0] = 20; // invalid header size
    const res = parseTrack(bad, 'bad.fit');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.format).toBe('fit'); // from the extension
    expect(res.error.code).toBe('malformed');
  });

  it('stops cleanly on data that references an undefined local message', () => {
    const b = new Bytes();
    b.u8(0x05, 1, 2, 3, 4);
    const res = parseTrack(wrapFit(b.out), 'x.fit');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('no_points');
    expect(res.warnings.some((w) => /undefined local message/.test(w))).toBe(true);
  });

  it('never throws on random bytes', () => {
    let seed = 42;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed & 0xff;
    };
    const base = buildActivityFit();
    for (let trial = 0; trial < 300; trial++) {
      const bytes = base.slice();
      // keep the header valid so the record decoder is exercised; scramble the body
      for (let k = 0; k < 6; k++) bytes[14 + (rnd() % (bytes.length - 14))] = rnd();
      expect(() => parseTrack(bytes, 'fuzz.fit')).not.toThrow();
    }
    for (let trial = 0; trial < 100; trial++) {
      const bytes = new Uint8Array(64).map(() => rnd());
      expect(() => parseTrack(bytes, 'fuzz.fit')).not.toThrow();
    }
  });
});
