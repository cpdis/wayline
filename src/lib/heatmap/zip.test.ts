import { describe, expect, it } from 'vitest';
import { buildZip, deflateRaw, gzip, seededRandom } from './testKit';
import { gunzip, openZip, readZipEntry, readZipEntryBlob, type ZipEntry } from './zip';

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const str = (b: Uint8Array): string => new TextDecoder().decode(b);
const blobOf = (b: Uint8Array): Blob => new Blob([b as Uint8Array<ArrayBuffer>]);
const MB = 1024 * 1024;

async function open(bytes: Uint8Array): Promise<ZipEntry[]> {
  const opened = await openZip(blobOf(bytes));
  if (!opened.ok) throw new Error(opened.error);
  return opened.entries;
}

describe('zip reader', () => {
  it('reads stored and deflated entries from a hand-assembled archive', async () => {
    const big = text('wayline '.repeat(20_000));
    const bytes = await buildZip([
      { name: 'activities/', data: new Uint8Array(0), method: 0 },
      { name: 'activities/1.gpx', data: text('<gpx>stored</gpx>'), method: 0 },
      { name: 'activities/2.gpx', data: big, method: 8 },
      { name: 'ünïcode/ñ.fit', data: text('x'), method: 8 },
    ]);
    const blob = blobOf(bytes);
    const entries = await open(bytes);
    expect(entries.map((e) => e.name)).toEqual(['activities/', 'activities/1.gpx', 'activities/2.gpx', 'ünïcode/ñ.fit']);
    expect(entries[0]!.isDirectory).toBe(true);
    expect(entries[2]!.compressedSize).toBeLessThan(big.length / 10);

    const stored = await readZipEntry(blob, entries[1]!, MB);
    expect(stored.ok && str(stored.bytes)).toBe('<gpx>stored</gpx>');
    const deflated = await readZipEntry(blob, entries[2]!, MB);
    expect(deflated.ok && deflated.bytes.length).toBe(big.length);
    expect(deflated.ok && str(deflated.bytes).startsWith('wayline wayline')).toBe(true);
  });

  it('finds the directory behind an archive comment and reads data-descriptor entries', async () => {
    const bytes = await buildZip([{ name: 'a.gpx', data: text('streamed'), dataDescriptor: true }], {
      comment: 'exported by a tool that likes PK\u0005\u0006 in comments',
    });
    const entries = await open(bytes);
    const read = await readZipEntry(blobOf(bytes), entries[0]!, MB);
    expect(read.ok && str(read.bytes)).toBe('streamed');
  });

  it('reads ZIP64 archives (large Strava exports)', async () => {
    const bytes = await buildZip(
      [
        { name: 'activities/1.gpx', data: text('first'), zip64: true },
        { name: 'activities/2.gpx', data: text('second'), zip64: true, method: 0 },
      ],
      { zip64End: true }
    );
    const opened = await openZip(blobOf(bytes));
    expect(opened.ok && opened.zip64).toBe(true);
    if (!opened.ok) return;
    expect(opened.entries.map((e) => e.uncompressedSize)).toEqual([5, 6]);
    const first = await readZipEntry(blobOf(bytes), opened.entries[0]!, MB);
    const second = await readZipEntry(blobOf(bytes), opened.entries[1]!, MB);
    expect(first.ok && str(first.bytes)).toBe('first');
    expect(second.ok && str(second.bytes)).toBe('second');
  });

  it('reports a clear error when the ZIP64 record is missing', async () => {
    const bytes = await buildZip([{ name: 'a.gpx', data: text('x') }]);
    // Overwrite the entry count and directory offset with the ZIP64 sentinels.
    const eocd = bytes.length - 22;
    const dv = new DataView(bytes.buffer);
    dv.setUint16(eocd + 10, 0xffff, true);
    dv.setUint32(eocd + 16, 0xffffffff, true);
    const opened = await openZip(blobOf(bytes));
    expect(opened).toEqual({ ok: false, error: expect.stringContaining('ZIP64') });
  });

  it('unpacks gzip members, with a cap', async () => {
    const data = text('<gpx>'.repeat(10_000));
    const packed = await gzip(data);
    const ok = await gunzip(packed, MB);
    expect(ok.ok && ok.bytes.length).toBe(data.length);
    const capped = await gunzip(packed, 1000);
    expect(capped.ok).toBe(false);
    const junk = await gunzip(text('not gzip at all'), MB);
    expect(junk.ok).toBe(false);
  });

  it('stops a zip bomb at the cap whatever size the archive declares', async () => {
    const zeros = new Uint8Array(64 * MB);
    const bytes = await buildZip([
      { name: 'bomb-honest.gpx', data: zeros },
      { name: 'bomb-lying.gpx', data: zeros, declaredSize: 10 },
    ]);
    expect(bytes.length).toBeLessThan(MB);
    const blob = blobOf(bytes);
    const entries = await open(bytes);
    expect(entries[1]!.uncompressedSize).toBe(10);
    for (const entry of entries) {
      const read = await readZipEntry(blob, entry, 2 * MB);
      expect(read.ok).toBe(false);
      expect(!read.ok && read.error).toMatch(/Larger than 2 MB/);
    }
    const nested = await readZipEntryBlob(blob, entries[1]!, 2 * MB);
    expect(nested.ok).toBe(false);
  });

  it('caps the number of entries and the size of the index', async () => {
    const files = Array.from({ length: 30 }, (_, i) => ({ name: `f${i}.gpx`, data: text('x') }));
    const bytes = await buildZip(files);
    expect(await openZip(blobOf(bytes), { maxEntries: 10, maxDirectoryBytes: MB })).toEqual({
      ok: false,
      error: expect.stringContaining('limit is 10'),
    });
    expect((await openZip(blobOf(bytes), { maxEntries: 100, maxDirectoryBytes: 64 })).ok).toBe(false);
  });

  it('refuses encrypted entries and unknown compression methods per entry', async () => {
    const bytes = await buildZip([
      { name: 'secret.gpx', data: text('x'), encrypted: true },
      { name: 'ok.gpx', data: text('fine') },
    ]);
    const entries = await open(bytes);
    const blob = blobOf(bytes);
    const enc = await readZipEntry(blob, entries[0]!, MB);
    expect(!enc.ok && enc.error).toMatch(/Encrypted/);
    // Deflate64, as some Windows tools write for huge files.
    const odd = await readZipEntry(blob, { ...entries[1]!, method: 9 }, MB);
    expect(!odd.ok && odd.error).toMatch(/Unsupported compression method \(9\)/);
    const fine = await readZipEntry(blob, entries[1]!, MB);
    expect(fine.ok && str(fine.bytes)).toBe('fine');
  });

  it('rejects things that are not archives', async () => {
    for (const junk of [new Uint8Array(0), text('PK'), text('<gpx></gpx>'.repeat(50)), new Uint8Array(100_000)]) {
      const opened = await openZip(blobOf(junk));
      expect(opened.ok).toBe(false);
    }
  });

  it('never throws on any truncation of a valid archive', async () => {
    const bytes = await buildZip(
      [
        { name: 'a.gpx', data: text('alpha '.repeat(50)) },
        { name: 'b.fit.gz', data: await gzip(text('beta '.repeat(50))), method: 0 },
        { name: 'c.gpx', data: text('gamma'), zip64: true },
      ],
      { zip64End: true }
    );
    let opened = 0;
    for (let cut = 0; cut < bytes.length; cut++) {
      const blob = blobOf(bytes.subarray(0, cut));
      const result = await openZip(blob);
      if (!result.ok) continue;
      opened += 1;
      for (const entry of result.entries) {
        const read = await readZipEntry(blob, entry, MB);
        expect(typeof read.ok).toBe('boolean');
      }
    }
    // Only the complete archive has an end record in the right place.
    expect(opened).toBe(0);
  });

  it('never throws on corrupted bytes, and corrupt deflate data is an error, not garbage', async () => {
    const original = await buildZip([
      { name: 'a.gpx', data: text('alpha '.repeat(200)) },
      { name: 'b.gpx', data: text('beta '.repeat(200)), method: 0 },
      { name: 'c.gpx', data: text('gamma '.repeat(200)), zip64: true },
    ]);
    const rand = seededRandom(42);
    for (let round = 0; round < 400; round++) {
      const bytes = original.slice();
      const flips = 1 + Math.floor(rand() * 4);
      for (let f = 0; f < flips; f++) bytes[Math.floor(rand() * bytes.length)] = Math.floor(rand() * 256);
      const blob = blobOf(bytes);
      const result = await openZip(blob);
      if (!result.ok) {
        expect(result.error.length).toBeGreaterThan(0);
        continue;
      }
      for (const entry of result.entries) {
        const read = await readZipEntry(blob, entry, MB);
        if (!read.ok) expect(read.error.length).toBeGreaterThan(0);
        const asBlob = await readZipEntryBlob(blob, entry, MB);
        expect(typeof asBlob.ok).toBe('boolean');
      }
    }

    const packed = await deflateRaw(text('alpha '.repeat(200)));
    const bytes = await buildZip([{ name: 'a.gpx', data: text('alpha '.repeat(200)) }]);
    // Destroy the middle of the deflate stream.
    const at = 30 + 'a.gpx'.length + Math.floor(packed.length / 2);
    bytes.fill(0xff, at - 2, at + 4);
    const entries = await open(bytes);
    const read = await readZipEntry(blobOf(bytes), entries[0]!, MB);
    expect(read.ok && str(read.bytes) === 'alpha '.repeat(200)).toBe(false);
  });

  it('hands out a nested archive as a blob that opens in turn', async () => {
    const inner = await buildZip([{ name: 'deep/1.fit', data: text('inner file') }]);
    const outer = await buildZip([
      { name: 'DI_CONNECT/UploadedFiles_Part1.zip', data: inner, method: 0 },
      { name: 'DI_CONNECT/UploadedFiles_Part2.zip', data: inner, method: 8 },
    ]);
    const blob = blobOf(outer);
    for (const entry of await open(outer)) {
      const nested = await readZipEntryBlob(blob, entry, MB);
      expect(nested.ok).toBe(true);
      if (!nested.ok) continue;
      const innerOpened = await openZip(nested.blob);
      expect(innerOpened.ok && innerOpened.entries[0]!.name).toBe('deep/1.fit');
      if (!innerOpened.ok) continue;
      const read = await readZipEntry(nested.blob, innerOpened.entries[0]!, MB);
      expect(read.ok && str(read.bytes)).toBe('inner file');
    }
  });
});
