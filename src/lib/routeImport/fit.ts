import type { Sport } from '../../types/route';
import { isValidLngLat, PointCollector } from './collector';
import type { ParseStats, ParsedTrack, RouteImportError, TrackPoint } from './types';

/**
 * Hand-written decoder for the subset of the Garmin FIT protocol needed to import a
 * route: activity and course files, `record` messages (position, altitude, timestamp)
 * plus a little metadata (file type, sport, course name).
 *
 * Follows the FIT SDK protocol description:
 * - 12- or 14-byte file header with ".FIT" signature, optional header CRC, data size;
 *   a 2-byte CRC follows the data. Chained FIT files are decoded in sequence.
 * - Normal record headers (definition / data, 16 local message types, developer-data
 *   flag) and compressed-timestamp headers (2-bit local type, 5-bit time offset).
 * - Definition messages carry per-message architecture (little or big endian).
 * - Developer fields are skipped by size.
 * CRC mismatches produce a warning rather than a failure.
 */

/** Seconds between the Unix epoch and the FIT epoch (1989-12-31T00:00:00Z). */
export const FIT_EPOCH_OFFSET_S = 631065600;

const MESG_FILE_ID = 0;
const MESG_SPORT = 12;
const MESG_SESSION = 18;
const MESG_RECORD = 20;
const MESG_COURSE = 31;

const FIELD_TIMESTAMP = 253;
const SEMICIRCLE_TO_DEG = 180 / 2 ** 31;

const CRC_TABLE = [
  0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401, 0xa001, 0x6c00, 0x7800,
  0xb401, 0x5000, 0x9c01, 0x8801, 0x4400,
];

export function fitCrc16(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let crc = 0;
  for (let i = start; i < end; i++) {
    const byte = bytes[i] ?? 0;
    let tmp = CRC_TABLE[crc & 0xf] ?? 0;
    crc = (crc >> 4) & 0x0fff;
    crc = crc ^ tmp ^ (CRC_TABLE[byte & 0xf] ?? 0);
    tmp = CRC_TABLE[crc & 0xf] ?? 0;
    crc = (crc >> 4) & 0x0fff;
    crc = crc ^ tmp ^ (CRC_TABLE[(byte >> 4) & 0xf] ?? 0);
  }
  return crc;
}

export function hasFitSignature(bytes: Uint8Array): boolean {
  const h = bytes[0];
  return (
    bytes.length >= 12 &&
    (h === 12 || h === 14) &&
    bytes[8] === 0x2e && // .
    bytes[9] === 0x46 && // F
    bytes[10] === 0x49 && // I
    bytes[11] === 0x54 // T
  );
}

interface FieldDef {
  num: number;
  size: number;
  baseType: number;
  offset: number;
}

interface MessageDef {
  global: number;
  little: boolean;
  fields: FieldDef[];
  /** Total data-message payload size including developer fields. */
  size: number;
}

function fitSport(v: number): Sport | undefined {
  // running, walking, hiking -> run; cycling, e_biking -> bike
  if (v === 1 || v === 11 || v === 17) return 'run';
  if (v === 2 || v === 21) return 'bike';
  return undefined;
}

export interface FitParseOutcome {
  track: ParsedTrack;
  stats: ParseStats;
  warnings: string[];
  /** 4 = activity, 6 = course (FIT `file` enum), when present. */
  fileType?: number;
}

export function parseFitBytes(
  bytes: Uint8Array,
  maxPoints: number
): { ok: true; value: FitParseOutcome } | { ok: false; error: RouteImportError; warnings: string[] } {
  const warnings: string[] = [];
  const col = new PointCollector(maxPoints);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = bytes.length;

  let courseName: string | undefined;
  let sport: Sport | undefined;
  let fileType: number | undefined;
  let invalidPositions = 0;

  const readUint = (pos: number, size: number, little: boolean): number => {
    if (size === 1) return view.getUint8(pos);
    if (size === 2) return view.getUint16(pos, little);
    return view.getUint32(pos, little);
  };

  const readString = (pos: number, size: number): string => {
    let end = pos;
    while (end < pos + size && bytes[end] !== 0) end++;
    return new TextDecoder('utf-8').decode(bytes.subarray(pos, end)).trim();
  };

  let off = 0;
  let fileIndex = 0;
  while (off < len) {
    const remaining = len - off;
    if (fileIndex > 0 && remaining < 12) {
      warnings.push(`Ignored ${remaining} trailing byte(s) after the FIT data.`);
      break;
    }
    if (!hasFitSignature(bytes.subarray(off))) {
      if (fileIndex === 0) {
        return {
          ok: false,
          error: { code: 'malformed', message: 'Not a valid FIT file (bad header or signature).' },
          warnings,
        };
      }
      warnings.push(`Ignored ${remaining} trailing byte(s) after the FIT data.`);
      break;
    }
    const headerSize = bytes[off] as number;
    if (remaining < headerSize) {
      return {
        ok: false,
        error: { code: 'malformed', message: 'FIT header is truncated.' },
        warnings,
      };
    }
    const dataSize = view.getUint32(off + 4, true);
    if (headerSize === 14) {
      const headerCrc = view.getUint16(off + 12, true);
      if (headerCrc !== 0 && headerCrc !== fitCrc16(bytes, off, off + 12)) {
        warnings.push('FIT header CRC mismatch; continuing anyway.');
      }
    }
    const dataStart = off + headerSize;
    let dataEnd = dataStart + dataSize;
    if (dataSize === 0 && len - dataStart > 2) {
      dataEnd = len - 2;
      warnings.push('FIT header declares no data size; reading to end of file.');
    }
    if (dataEnd > len) {
      warnings.push('FIT file is truncated; imported the records read so far.');
      dataEnd = len;
    } else if (dataEnd + 2 <= len) {
      const fileCrc = view.getUint16(dataEnd, true);
      if (fileCrc !== fitCrc16(bytes, off, dataEnd)) {
        warnings.push('FIT file CRC mismatch; the file may be corrupt. Imported anyway.');
      }
    } else {
      warnings.push('FIT file CRC is missing.');
    }

    // ---- records ----
    const defs: (MessageDef | undefined)[] = new Array(16);
    let lastTimestamp = -1;
    let p = dataStart;
    let stopped = false;
    while (p < dataEnd) {
      const header = bytes[p] as number;
      p++;
      let def: MessageDef | undefined;
      let compressedTs: number | undefined;

      if ((header & 0x80) !== 0) {
        const local = (header >> 5) & 0x03;
        def = defs[local];
        if (lastTimestamp >= 0) {
          const offset = header & 0x1f;
          const base = lastTimestamp - (lastTimestamp & 0x1f);
          compressedTs =
            offset >= (lastTimestamp & 0x1f) ? base + offset : base + offset + 0x20;
          lastTimestamp = compressedTs;
        }
      } else if ((header & 0x40) !== 0) {
        const local = header & 0x0f;
        const hasDev = (header & 0x20) !== 0;
        if (p + 5 > dataEnd) {
          stopped = true;
          break;
        }
        const arch = bytes[p + 1] as number;
        const little = arch === 0;
        if (arch > 1) warnings.push(`Unknown FIT architecture byte ${arch}; assuming big endian.`);
        const global = view.getUint16(p + 2, little);
        const nFields = bytes[p + 4] as number;
        p += 5;
        if (p + nFields * 3 > dataEnd) {
          stopped = true;
          break;
        }
        const fields: FieldDef[] = [];
        let size = 0;
        for (let f = 0; f < nFields; f++) {
          const fsize = bytes[p + 1] as number;
          fields.push({
            num: bytes[p] as number,
            size: fsize,
            baseType: bytes[p + 2] as number,
            offset: size,
          });
          size += fsize;
          p += 3;
        }
        if (hasDev) {
          if (p + 1 > dataEnd) {
            stopped = true;
            break;
          }
          const nDev = bytes[p] as number;
          p++;
          if (p + nDev * 3 > dataEnd) {
            stopped = true;
            break;
          }
          for (let f = 0; f < nDev; f++) {
            size += bytes[p + 1] as number;
            p += 3;
          }
        }
        defs[local] = { global, little, fields, size };
        continue;
      } else {
        def = defs[header & 0x0f];
      }

      if (!def) {
        warnings.push('FIT data message references an undefined local message; stopped reading.');
        stopped = true;
        break;
      }
      if (p + def.size > dataEnd) {
        stopped = true;
        break;
      }

      // ---- decode one data message ----
      const little = def.little;
      let ts: number | undefined;
      for (const f of def.fields) {
        if (f.num === FIELD_TIMESTAMP && f.size === 4) {
          const v = readUint(p + f.offset, 4, little);
          if (v !== 0xffffffff) {
            ts = v;
            lastTimestamp = v;
          }
        }
      }
      if (ts === undefined) ts = compressedTs;

      if (def.global === MESG_RECORD) {
        let latRaw: number | undefined;
        let lngRaw: number | undefined;
        let alt: number | undefined;
        let enhancedAlt: number | undefined;
        for (const f of def.fields) {
          const at = p + f.offset;
          if ((f.num === 0 || f.num === 1) && f.size === 4) {
            const v = view.getInt32(at, little);
            if (v !== 0x7fffffff) {
              if (f.num === 0) latRaw = v;
              else lngRaw = v;
            }
          } else if (f.num === 2 && f.size === 2) {
            const v = view.getUint16(at, little);
            if (v !== 0xffff) alt = v / 5 - 500;
          } else if (f.num === 78 && f.size === 4) {
            const v = view.getUint32(at, little);
            if (v !== 0xffffffff) enhancedAlt = v / 5 - 500;
          }
        }
        if (latRaw !== undefined && lngRaw !== undefined) {
          const lat = latRaw * SEMICIRCLE_TO_DEG;
          const lng = lngRaw * SEMICIRCLE_TO_DEG;
          if (isValidLngLat(lng, lat) && !(latRaw === 0 && lngRaw === 0)) {
            const pt: TrackPoint = { lng, lat };
            const ele = enhancedAlt ?? alt;
            if (ele !== undefined) pt.ele = ele;
            if (ts !== undefined) pt.time = (ts + FIT_EPOCH_OFFSET_S) * 1000;
            col.add(pt);
          } else {
            invalidPositions++;
          }
        }
      } else if (def.global === MESG_FILE_ID) {
        const f = def.fields.find((x) => x.num === 0 && x.size === 1);
        if (f && fileType === undefined) {
          const v = bytes[p + f.offset] as number;
          if (v !== 0xff) fileType = v;
        }
      } else if (
        def.global === MESG_SESSION ||
        def.global === MESG_SPORT ||
        def.global === MESG_COURSE
      ) {
        const sportField = def.global === MESG_SESSION ? 5 : def.global === MESG_SPORT ? 0 : 4;
        const f = def.fields.find((x) => x.num === sportField && x.size === 1);
        if (f && sport === undefined) sport = fitSport(bytes[p + f.offset] as number);
        if (def.global === MESG_COURSE) {
          const nf = def.fields.find((x) => x.num === 5 && x.baseType === 0x07);
          if (nf && courseName === undefined) {
            const s = readString(p + nf.offset, nf.size);
            if (s) courseName = s;
          }
        }
      }
      p += def.size;
    }
    if (stopped && !warnings.some((w) => w.includes('truncated'))) {
      warnings.push('FIT data ended mid-record; imported the records read so far.');
    }

    off = dataEnd + 2;
    fileIndex++;
  }

  if (invalidPositions > 0) {
    warnings.push(`Skipped ${invalidPositions} record(s) with invalid positions.`);
  }
  const { points, downsampled } = col.finish();
  const track: ParsedTrack = { points };
  if (courseName) track.name = courseName;
  if (sport) track.sport = sport;
  const value: FitParseOutcome = {
    track,
    stats: { sourcePointCount: col.count, downsampled },
    warnings,
  };
  if (fileType !== undefined) value.fileType = fileType;
  return { ok: true, value };
}
