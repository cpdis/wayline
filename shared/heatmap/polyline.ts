/**
 * Google encoded polyline, precision 5 (about 1 m), as stored in `heatmap_tracks.encoded_polyline`.
 * Coordinates are [lng, lat]. One stored value may hold several disconnected parts joined by
 * PART_SEPARATOR (a privacy zone can cut a track in two, and the pieces must never be bridged);
 * `;` cannot occur inside an encoded polyline, whose alphabet is ASCII 63 to 126.
 */
export type LngLat = [number, number];

export const PART_SEPARATOR = ';';
const FACTOR = 1e5;

function encodeNumber(value: number, out: string[]): void {
  let v = value < 0 ? ~(value << 1) : value << 1;
  while (v >= 0x20) {
    out.push(String.fromCharCode((0x20 | (v & 0x1f)) + 63));
    v >>>= 5;
  }
  out.push(String.fromCharCode(v + 63));
}

export function encodePolyline5(coords: readonly LngLat[]): string {
  const out: string[] = [];
  let prevLat = 0;
  let prevLng = 0;
  for (const c of coords) {
    const lat = Math.round(c[1] * FACTOR);
    const lng = Math.round(c[0] * FACTOR);
    encodeNumber(lat - prevLat, out);
    encodeNumber(lng - prevLng, out);
    prevLat = lat;
    prevLng = lng;
  }
  return out.join('');
}

/** Never throws: decoding stops at the first malformed or out-of-range value. */
export function decodePolyline5(encoded: string): LngLat[] {
  const coords: LngLat[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  const next = (): number | null => {
    let result = 0;
    let shift = 0;
    for (;;) {
      if (index >= encoded.length || shift > 30) return null;
      const byte = encoded.charCodeAt(index++) - 63;
      if (byte < 0 || byte > 63) return null;
      result |= (byte & 0x1f) << shift;
      shift += 5;
      if (byte < 0x20) break;
    }
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (index < encoded.length) {
    const dLat = next();
    if (dLat === null) break;
    const dLng = next();
    if (dLng === null) break;
    lat += dLat;
    lng += dLng;
    if (Math.abs(lat) > 90 * FACTOR || Math.abs(lng) > 180 * FACTOR) break;
    coords.push([lng / FACTOR, lat / FACTOR]);
  }
  return coords;
}

export function encodeParts(parts: readonly (readonly LngLat[])[]): string {
  return parts
    .filter((part) => part.length >= 2)
    .map(encodePolyline5)
    .join(PART_SEPARATOR);
}

/** Parts with fewer than two points are dropped. */
export function decodeParts(encoded: string): LngLat[][] {
  const parts: LngLat[][] = [];
  for (const piece of encoded.split(PART_SEPARATOR)) {
    if (!piece) continue;
    const coords = decodePolyline5(piece);
    if (coords.length >= 2) parts.push(coords);
  }
  return parts;
}
