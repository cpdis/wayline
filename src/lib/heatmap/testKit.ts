/**
 * Test helpers: ZIP archives assembled byte by byte (so the reader is checked against the format,
 * not against another implementation of it) and synthetic GPX tracks. Imported by tests and the
 * browser e2e script only.
 */

export interface ZipFileSpec {
  name: string;
  data: Uint8Array;
  /** 0 = stored, 8 = deflate. Default 8. */
  method?: 0 | 8;
  /** Lie about the unpacked size in the headers (zip-bomb tests). */
  declaredSize?: number;
  /** Write ZIP64 extra fields for this entry and 0xFFFFFFFF in the 32-bit fields. */
  zip64?: boolean;
  /** Use a data descriptor: sizes are zero in the local header (streamed archives). */
  dataDescriptor?: boolean;
  encrypted?: boolean;
}

const encoder = new TextEncoder();

async function pipe(data: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Blob([data as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(stream as unknown as TransformStream<Uint8Array, Uint8Array>);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

export const deflateRaw = (data: Uint8Array): Promise<Uint8Array> => pipe(data, new CompressionStream('deflate-raw'));
export const gzip = (data: Uint8Array): Promise<Uint8Array> => pipe(data, new CompressionStream('gzip'));

let crcTable: Uint32Array | null = null;
export function crc32(data: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = crcTable[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

class Writer {
  private chunks: Uint8Array[] = [];
  length = 0;
  bytes(b: Uint8Array): this {
    this.chunks.push(b);
    this.length += b.length;
    return this;
  }
  u16(v: number): this {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, true);
    return this.bytes(b);
  }
  u32(v: number): this {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    return this.bytes(b);
  }
  u64(v: number): this {
    return this.u32(v % 0x1_0000_0000).u32(Math.floor(v / 0x1_0000_0000));
  }
  done(): Uint8Array {
    const out = new Uint8Array(this.length);
    let o = 0;
    for (const c of this.chunks) {
      out.set(c, o);
      o += c.length;
    }
    return out;
  }
}

/** Builds a ZIP archive. `zip64End` adds the ZIP64 end-of-central-directory record and locator. */
export async function buildZip(
  files: ZipFileSpec[],
  options: { zip64End?: boolean; comment?: string } = {}
): Promise<Uint8Array> {
  const w = new Writer();
  const central = new Writer();
  for (const file of files) {
    const method = file.method ?? 8;
    const name = encoder.encode(file.name);
    const packed = method === 8 ? await deflateRaw(file.data) : file.data;
    const crc = crc32(file.data);
    const size = file.declaredSize ?? file.data.length;
    const flags = (file.dataDescriptor ? 0x8 : 0) | (file.encrypted ? 0x1 : 0) | 0x800;
    const offset = w.length;

    const localExtra = new Writer();
    if (file.zip64) localExtra.u16(0x0001).u16(16).u64(size).u64(packed.length);
    const le = localExtra.done();
    w.u32(0x04034b50).u16(file.zip64 ? 45 : 20).u16(flags).u16(method).u16(0).u16(0x21);
    if (file.dataDescriptor) w.u32(0).u32(0).u32(0);
    else w.u32(crc).u32(file.zip64 ? 0xffffffff : packed.length).u32(file.zip64 ? 0xffffffff : size);
    w.u16(name.length).u16(le.length).bytes(name).bytes(le).bytes(packed);
    if (file.dataDescriptor) w.u32(0x08074b50).u32(crc).u32(packed.length).u32(size);

    const centralExtra = new Writer();
    // An unrelated extra field first, so the reader has to walk the list.
    centralExtra.u16(0x5455).u16(5).bytes(new Uint8Array([1, 0, 0, 0, 0]));
    if (file.zip64) centralExtra.u16(0x0001).u16(24).u64(size).u64(packed.length).u64(offset);
    const ce = centralExtra.done();
    central
      .u32(0x02014b50)
      .u16(45)
      .u16(file.zip64 ? 45 : 20)
      .u16(flags)
      .u16(method)
      .u16(0)
      .u16(0x21)
      .u32(crc)
      .u32(file.zip64 ? 0xffffffff : packed.length)
      .u32(file.zip64 ? 0xffffffff : size)
      .u16(name.length)
      .u16(ce.length)
      .u16(0)
      .u16(0)
      .u16(0)
      .u32(0)
      .u32(file.zip64 ? 0xffffffff : offset)
      .bytes(name)
      .bytes(ce);
  }
  const dir = central.done();
  const dirOffset = w.length;
  w.bytes(dir);
  const comment = encoder.encode(options.comment ?? '');
  if (options.zip64End) {
    const recordOffset = w.length;
    w.u32(0x06064b50).u64(44).u16(45).u16(45).u32(0).u32(0).u64(files.length).u64(files.length).u64(dir.length).u64(dirOffset);
    w.u32(0x07064b50).u32(0).u64(recordOffset).u32(1);
    w.u32(0x06054b50).u16(0).u16(0).u16(0xffff).u16(0xffff).u32(0xffffffff).u32(0xffffffff);
  } else {
    w.u32(0x06054b50).u16(0).u16(0).u16(files.length).u16(files.length).u32(dir.length).u32(dirOffset);
  }
  w.u16(comment.length).bytes(comment);
  return w.done();
}

/** Deterministic pseudo-random numbers in [0, 1). */
export function seededRandom(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

export interface SyntheticTrackOptions {
  /** Start position. */
  lng: number;
  lat: number;
  /** Approximate length in metres. */
  meters: number;
  /** Unix ms of the first point; omitted writes no <time> elements. */
  startMs?: number;
  /** Metres per second. */
  speed?: number;
  seed?: number;
  /** GPX <type> text, e.g. "running" or "cycling". */
  type?: string;
  /** Initial heading in degrees; random by default. */
  heading?: number;
}

/** A wandering track sampled once a second: [lng, lat] pairs. */
export function syntheticCoords(o: SyntheticTrackOptions): [number, number][] {
  const rand = seededRandom(o.seed ?? 1);
  const speed = o.speed ?? 3;
  const n = Math.max(2, Math.round(o.meters / speed));
  const mLat = 1 / 111_195;
  const mLng = 1 / (111_195 * Math.cos((o.lat * Math.PI) / 180));
  let heading = ((o.heading ?? rand() * 360) * Math.PI) / 180;
  let x = 0;
  let y = 0;
  const coords: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    coords.push([o.lng + x * mLng, o.lat + y * mLat]);
    heading += (rand() - 0.5) * 0.12;
    if (rand() < 0.01) heading += (rand() < 0.5 ? 1 : -1) * (Math.PI / 2);
    x += Math.sin(heading) * speed;
    y += Math.cos(heading) * speed;
  }
  return coords;
}

export function syntheticGpx(o: SyntheticTrackOptions): string {
  const coords = syntheticCoords(o);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="wayline-test" xmlns="http://www.topografix.com/GPX/1/1">',
    `<trk><name>Synthetic</name>${o.type ? `<type>${o.type}</type>` : ''}<trkseg>`,
  ];
  coords.forEach(([lng, lat], i) => {
    const time = o.startMs === undefined ? '' : `<time>${new Date(o.startMs + i * 1000).toISOString()}</time>`;
    // Heart rate rides along so tests can prove it never leaves the pipeline.
    lines.push(
      `<trkpt lat="${lat.toFixed(6)}" lon="${lng.toFixed(6)}"><ele>12.0</ele>${time}<extensions><hr>151</hr></extensions></trkpt>`
    );
  });
  lines.push('</trkseg></trk></gpx>');
  return lines.join('\n');
}
