/**
 * Minimal ZIP reader for heatmap imports (Garmin Connect and Strava export archives). No
 * dependency: entries are inflated with the platform's `DecompressionStream('deflate-raw')`,
 * which exists in window and worker scopes of every current browser and in Node 18+.
 *
 * The archive is a Blob and is never read whole: the central directory is sliced from the end,
 * and each entry is sliced and inflated on demand, so a multi-gigabyte export costs one entry's
 * memory at a time.
 *
 * Supported: stored (0) and DEFLATE (8) entries, ZIP64 sizes and offsets, data descriptors (sizes
 * come from the central directory). Not supported, and reported per entry: encryption, other
 * compression methods, multi-disk archives.
 *
 * Nothing here throws for bad input: a truncated or corrupt archive yields `{ ok: false }`, and a
 * bad entry yields an error for that entry only. Limits (entry count, per-entry inflated size)
 * are enforced while inflating, not from the sizes the archive claims.
 */

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  /** As declared by the archive; advisory only. */
  uncompressedSize: number;
  localHeaderOffset: number;
  encrypted: boolean;
  isDirectory: boolean;
}

export interface ZipLimits {
  /** Refuse archives with more entries than this. */
  maxEntries: number;
  /** Refuse a central directory larger than this many bytes. */
  maxDirectoryBytes: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxEntries: 100_000,
  maxDirectoryBytes: 64 * 1024 * 1024,
};

export type ZipOpenResult =
  | { ok: true; entries: ZipEntry[]; zip64: boolean }
  | { ok: false; error: string };

export type BytesResult = { ok: true; bytes: Uint8Array } | { ok: false; error: string };

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_EOCD64_LOCATOR = 0x07064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const EOCD_MIN = 22;
const MAX_COMMENT = 0xffff;
const U32_MAX = 0xffffffff;

async function readRange(blob: Blob, start: number, end: number): Promise<Uint8Array> {
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** A 64-bit little-endian value as a number; null beyond 2^53 (no real archive is that large). */
function readU64(dv: DataView, offset: number): number | null {
  const low = dv.getUint32(offset, true);
  const high = dv.getUint32(offset + 4, true);
  if (high > 0x1fffff) return null;
  return high * 0x1_0000_0000 + low;
}

const utf8 = new TextDecoder('utf-8');

function decodeName(bytes: Uint8Array): string {
  // Non-UTF-8 (CP437) names decode with replacement characters, which is fine: only the
  // extension matters here, and extensions are ASCII.
  return utf8.decode(bytes);
}

/** Reads the central directory. Never throws. */
export async function openZip(blob: Blob, limits: ZipLimits = DEFAULT_ZIP_LIMITS): Promise<ZipOpenResult> {
  try {
    return await openZipUnsafe(blob, limits);
  } catch (err) {
    return { ok: false, error: `Could not read the archive (${err instanceof Error ? err.message : 'unknown error'}).` };
  }
}

async function openZipUnsafe(blob: Blob, limits: ZipLimits): Promise<ZipOpenResult> {
  const size = blob.size;
  if (size < EOCD_MIN) return { ok: false, error: 'Not a ZIP archive (too small).' };

  const tailStart = Math.max(0, size - (EOCD_MIN + MAX_COMMENT));
  const tail = await readRange(blob, tailStart, size);
  const tv = view(tail);
  let eocd = -1;
  for (let i = tail.length - EOCD_MIN; i >= 0; i--) {
    if (tv.getUint32(i, true) === SIG_EOCD && i + EOCD_MIN + tv.getUint16(i + 20, true) <= tail.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return { ok: false, error: 'Not a ZIP archive, or the file is incomplete.' };

  const diskNumber = tv.getUint16(eocd + 4, true);
  let entryCount = tv.getUint16(eocd + 10, true);
  let dirSize = tv.getUint32(eocd + 12, true);
  let dirOffset = tv.getUint32(eocd + 16, true);
  let zip64 = false;

  if (entryCount === 0xffff || dirSize === U32_MAX || dirOffset === U32_MAX) {
    const locatorAt = eocd - 20;
    if (locatorAt < 0 || tv.getUint32(locatorAt, true) !== SIG_EOCD64_LOCATOR) {
      return { ok: false, error: 'The archive is too large for its format (ZIP64 record missing).' };
    }
    const recordOffset = readU64(tv, locatorAt + 8);
    if (recordOffset === null || recordOffset + 56 > size) {
      return { ok: false, error: 'The archive is incomplete (ZIP64 record out of range).' };
    }
    const record = view(await readRange(blob, recordOffset, recordOffset + 56));
    if (record.getUint32(0, true) !== SIG_EOCD64) {
      return { ok: false, error: 'The archive is corrupt (bad ZIP64 record).' };
    }
    const count64 = readU64(record, 32);
    const size64 = readU64(record, 40);
    const offset64 = readU64(record, 48);
    if (count64 === null || size64 === null || offset64 === null) {
      return { ok: false, error: 'The archive is corrupt (ZIP64 values out of range).' };
    }
    entryCount = count64;
    dirSize = size64;
    dirOffset = offset64;
    zip64 = true;
  } else if (diskNumber !== 0) {
    return { ok: false, error: 'Multi-part ZIP archives are not supported.' };
  }

  if (entryCount > limits.maxEntries) {
    return { ok: false, error: `The archive lists ${entryCount} files; the limit is ${limits.maxEntries}.` };
  }
  if (dirSize > limits.maxDirectoryBytes) {
    return { ok: false, error: 'The archive index is too large.' };
  }
  if (dirOffset + dirSize > size) {
    return { ok: false, error: 'The archive is incomplete (its index is cut off).' };
  }

  const dir = await readRange(blob, dirOffset, dirOffset + dirSize);
  const dv = view(dir);
  const entries: ZipEntry[] = [];
  let p = 0;
  for (let i = 0; i < entryCount; i++) {
    if (p + 46 > dir.length || dv.getUint32(p, true) !== SIG_CENTRAL) {
      return { ok: false, error: 'The archive index is corrupt.' };
    }
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    let compressedSize = dv.getUint32(p + 20, true);
    let uncompressedSize = dv.getUint32(p + 24, true);
    const nameLength = dv.getUint16(p + 28, true);
    const extraLength = dv.getUint16(p + 30, true);
    const commentLength = dv.getUint16(p + 32, true);
    let localHeaderOffset = dv.getUint32(p + 42, true);
    const nameStart = p + 46;
    const extraStart = nameStart + nameLength;
    const next = extraStart + extraLength + commentLength;
    if (next > dir.length) return { ok: false, error: 'The archive index is corrupt.' };

    // ZIP64 extended information: present values, in this fixed order, replace 0xFFFFFFFF fields.
    let e = extraStart;
    const extraEnd = extraStart + extraLength;
    while (e + 4 <= extraEnd) {
      const id = dv.getUint16(e, true);
      const len = dv.getUint16(e + 2, true);
      const body = e + 4;
      if (body + len > extraEnd) break;
      if (id === 0x0001) {
        let q = body;
        const take = (): number | null => {
          if (q + 8 > body + len) return null;
          const value = readU64(dv, q);
          q += 8;
          return value;
        };
        if (uncompressedSize === U32_MAX) {
          const v = take();
          if (v === null) return { ok: false, error: 'The archive index is corrupt.' };
          uncompressedSize = v;
        }
        if (compressedSize === U32_MAX) {
          const v = take();
          if (v === null) return { ok: false, error: 'The archive index is corrupt.' };
          compressedSize = v;
        }
        if (localHeaderOffset === U32_MAX) {
          const v = take();
          if (v === null) return { ok: false, error: 'The archive index is corrupt.' };
          localHeaderOffset = v;
        }
        break;
      }
      e = body + len;
    }

    const name = decodeName(dir.subarray(nameStart, nameStart + nameLength));
    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      encrypted: (flags & 0x1) !== 0,
      isDirectory: name.endsWith('/'),
    });
    p = next;
  }
  return { ok: true, entries, zip64 };
}

/**
 * Inflates a stream into one buffer, refusing to go past `maxBytes`. The limit is applied to the
 * bytes actually produced, so an entry that lies about its size (a zip bomb) is stopped after at
 * most one extra chunk.
 */
async function collect(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<BytesResult> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        return { ok: false, error: `Larger than ${Math.round(maxBytes / (1024 * 1024))} MB when unpacked.` };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, error: 'The compressed data is corrupt.' };
  }
  if (chunks.length === 1) return { ok: true, bytes: chunks[0]! };
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

type Format = 'deflate-raw' | 'gzip';

function inflate(blob: Blob, format: Format, maxBytes: number): Promise<BytesResult> {
  if (typeof DecompressionStream === 'undefined') {
    return Promise.resolve({ ok: false, error: 'This browser cannot unpack compressed files.' });
  }
  let stream: ReadableStream<Uint8Array>;
  try {
    stream = (blob.stream() as ReadableStream<Uint8Array>).pipeThrough(
      new DecompressionStream(format) as unknown as TransformStream<Uint8Array, Uint8Array>
    );
  } catch {
    return Promise.resolve({ ok: false, error: 'This browser cannot unpack this kind of compression.' });
  }
  return collect(stream, maxBytes);
}

/** Locates an entry's data inside the archive (after its local header). */
async function entryData(blob: Blob, entry: ZipEntry): Promise<{ ok: true; data: Blob } | { ok: false; error: string }> {
  if (entry.encrypted) return { ok: false, error: 'Encrypted entries are not supported.' };
  if (entry.method !== 0 && entry.method !== 8) {
    return { ok: false, error: `Unsupported compression method (${entry.method}).` };
  }
  if (entry.localHeaderOffset + 30 > blob.size) return { ok: false, error: 'The archive is cut off before this file.' };
  const header = view(await readRange(blob, entry.localHeaderOffset, entry.localHeaderOffset + 30));
  if (header.getUint32(0, true) !== SIG_LOCAL) return { ok: false, error: 'The archive is corrupt at this file.' };
  const dataStart = entry.localHeaderOffset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > blob.size) return { ok: false, error: 'The archive is cut off inside this file.' };
  return { ok: true, data: blob.slice(dataStart, dataEnd) };
}

/** Reads one entry into memory, up to `maxBytes` unpacked. Never throws. */
export async function readZipEntry(blob: Blob, entry: ZipEntry, maxBytes: number): Promise<BytesResult> {
  try {
    const located = await entryData(blob, entry);
    if (!located.ok) return located;
    if (entry.method === 0) {
      if (entry.compressedSize > maxBytes) {
        return { ok: false, error: `Larger than ${Math.round(maxBytes / (1024 * 1024))} MB.` };
      }
      return { ok: true, bytes: new Uint8Array(await located.data.arrayBuffer()) };
    }
    return await inflate(located.data, 'deflate-raw', maxBytes);
  } catch (err) {
    return { ok: false, error: `Could not read this file (${err instanceof Error ? err.message : 'unknown error'}).` };
  }
}

/**
 * An entry as a Blob, for archives nested inside archives (Garmin exports pack activity files in
 * inner ZIPs). A stored entry is a zero-copy slice. Never throws.
 */
export async function readZipEntryBlob(
  blob: Blob,
  entry: ZipEntry,
  maxBytes: number
): Promise<{ ok: true; blob: Blob } | { ok: false; error: string }> {
  try {
    const located = await entryData(blob, entry);
    if (!located.ok) return located;
    if (entry.method === 0) {
      if (entry.compressedSize > maxBytes) return { ok: false, error: 'The inner archive is too large.' };
      return { ok: true, blob: located.data };
    }
    const result = await inflate(located.data, 'deflate-raw', maxBytes);
    if (!result.ok) return result;
    return { ok: true, blob: new Blob([result.bytes as Uint8Array<ArrayBuffer>]) };
  } catch (err) {
    return { ok: false, error: `Could not read this file (${err instanceof Error ? err.message : 'unknown error'}).` };
  }
}

/** Unpacks a gzip member (`activities/123.fit.gz` in a Strava export). Never throws. */
export async function gunzip(input: Blob | Uint8Array, maxBytes: number): Promise<BytesResult> {
  try {
    const blob = input instanceof Blob ? input : new Blob([input as Uint8Array<ArrayBuffer>]);
    return await inflate(blob, 'gzip', maxBytes);
  } catch (err) {
    return { ok: false, error: `Could not unpack this file (${err instanceof Error ? err.message : 'unknown error'}).` };
  }
}
