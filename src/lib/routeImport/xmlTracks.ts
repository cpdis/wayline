import type { Sport } from '../../types/route';
import { isValidLngLat, PointCollector } from './collector';
import type { ParseStats, ParsedTrack, TrackPoint } from './types';
import { saxParse } from './xml';

export interface XmlParseOutcome {
  track: ParsedTrack;
  stats: ParseStats;
  warnings: string[];
  elementCount: number;
}

function parseNum(s: string | undefined): number {
  if (s === undefined) return NaN;
  const t = s.trim();
  if (t === '') return NaN;
  return Number(t.replace(',', '.'));
}

function parseTime(s: string): number | undefined {
  const t = s.trim();
  if (!t) return undefined;
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? ms : undefined;
}

export function sportFromText(s: string | undefined): Sport | undefined {
  if (!s) return undefined;
  const t = s.toLowerCase();
  if (/(bik|cycl|ride|gravel|mtb|velo)/.test(t)) return 'bike';
  if (/(run|jog|walk|hik|trek|trail)/.test(t)) return 'run';
  return undefined;
}

interface PendingPoint {
  lng: number;
  lat: number;
  ele?: number;
  time?: number;
}

/**
 * GPX 1.0 / 1.1. Uses track points when the file has any; otherwise route points;
 * otherwise standalone waypoints (in document order). Multiple tracks, segments and
 * routes are concatenated.
 */
export function parseGpxText(xml: string, maxPoints: number): XmlParseOutcome {
  const warnings: string[] = [];
  const trk = new PointCollector(maxPoints);
  const rte = new PointCollector(maxPoints);
  const wpt = new PointCollector(maxPoints);
  const stack: string[] = [];
  let cur: PendingPoint | null = null;
  let curKind: 'trkpt' | 'rtept' | 'wpt' | null = null;
  let invalid = 0;
  let metaName: string | undefined;
  let rootName: string | undefined;
  let trkName: string | undefined;
  let rteName: string | undefined;
  let typeText: string | undefined;

  const res = saxParse(xml, {
    open(name, attrs) {
      stack.push(name);
      if (name === 'trkpt' || name === 'rtept' || name === 'wpt') {
        const lat = parseNum(attrs.lat);
        const lng = parseNum(attrs.lon ?? attrs.lng);
        curKind = name;
        if (isValidLngLat(lng, lat)) {
          cur = { lng, lat };
        } else {
          cur = null;
          invalid++;
        }
      }
    },
    close(name, text) {
      stack.pop();
      const parent = stack[stack.length - 1];
      if (curKind && name === curKind) {
        if (cur) {
          const p: TrackPoint = { lng: cur.lng, lat: cur.lat };
          if (cur.ele !== undefined) p.ele = cur.ele;
          if (cur.time !== undefined) p.time = cur.time;
          (name === 'trkpt' ? trk : name === 'rtept' ? rte : wpt).add(p);
        }
        cur = null;
        curKind = null;
        return;
      }
      if (cur && parent === curKind) {
        if (name === 'ele') {
          const e = parseNum(text);
          if (Number.isFinite(e)) cur.ele = e;
        } else if (name === 'time') {
          const t = parseTime(text);
          if (t !== undefined) cur.time = t;
        }
        return;
      }
      if (name === 'name') {
        const v = text.trim();
        if (!v) return;
        if (parent === 'metadata') metaName ??= v;
        else if (parent === 'gpx') rootName ??= v;
        else if (parent === 'trk') trkName ??= v;
        else if (parent === 'rte') rteName ??= v;
      } else if (name === 'type' && (parent === 'trk' || parent === 'rte')) {
        typeText ??= text.trim();
      }
    },
  });

  if (res.truncated) warnings.push('File appears truncated; imported the points read so far.');
  if (invalid > 0) warnings.push(`Skipped ${invalid} point(s) with missing or invalid coordinates.`);

  let source: PointCollector;
  let sourceKind: ParseStats['sourceKind'];
  if (trk.count > 0) {
    source = trk;
    sourceKind = 'track';
  } else if (rte.count > 0) {
    source = rte;
    sourceKind = 'route';
  } else {
    source = wpt;
    sourceKind = 'waypoints';
  }
  const { points, downsampled } = source.finish();
  const track: ParsedTrack = { points };
  const name = metaName ?? rootName ?? trkName ?? rteName;
  if (name) track.name = name;
  const sport = sportFromText(typeText);
  if (sport) track.sport = sport;
  return {
    track,
    stats: { sourcePointCount: source.count, downsampled, sourceKind },
    warnings,
    elementCount: res.elementCount,
  };
}

/**
 * Garmin Training Center XML: Courses/Course/Track and Activities/Activity/Lap/Track.
 * Trackpoints without a Position (pauses, sensor-only samples) are skipped.
 */
export function parseTcxText(xml: string, maxPoints: number): XmlParseOutcome {
  const warnings: string[] = [];
  const col = new PointCollector(maxPoints);
  const stack: string[] = [];
  let cur: { lat: number; lng: number; ele?: number; time?: number } | null = null;
  let noPosition = 0;
  let courseName: string | undefined;
  let activitySport: string | undefined;

  const res = saxParse(xml, {
    open(name, attrs) {
      stack.push(name);
      if (name === 'trackpoint') cur = { lat: NaN, lng: NaN };
      else if (name === 'activity' && attrs.sport) activitySport ??= attrs.sport;
    },
    close(name, text) {
      stack.pop();
      const parent = stack[stack.length - 1];
      if (name === 'trackpoint') {
        if (cur && isValidLngLat(cur.lng, cur.lat)) {
          const p: TrackPoint = { lng: cur.lng, lat: cur.lat };
          if (cur.ele !== undefined) p.ele = cur.ele;
          if (cur.time !== undefined) p.time = cur.time;
          col.add(p);
        } else {
          noPosition++;
        }
        cur = null;
        return;
      }
      if (cur) {
        if (parent === 'position') {
          if (name === 'latitudedegrees') cur.lat = parseNum(text);
          else if (name === 'longitudedegrees') cur.lng = parseNum(text);
        } else if (parent === 'trackpoint') {
          if (name === 'altitudemeters') {
            const e = parseNum(text);
            if (Number.isFinite(e)) cur.ele = e;
          } else if (name === 'time') {
            const t = parseTime(text);
            if (t !== undefined) cur.time = t;
          }
        }
        return;
      }
      if (name === 'name' && parent === 'course') {
        const v = text.trim();
        if (v) courseName ??= v;
      }
    },
  });

  if (res.truncated) warnings.push('File appears truncated; imported the points read so far.');
  if (noPosition > 0 && col.count > 0) {
    warnings.push(`Skipped ${noPosition} trackpoint(s) without a position.`);
  }
  const { points, downsampled } = col.finish();
  const track: ParsedTrack = { points };
  if (courseName) track.name = courseName;
  const sport = sportFromText(activitySport);
  if (sport) track.sport = sport;
  return {
    track,
    stats: { sourcePointCount: col.count, downsampled },
    warnings,
    elementCount: res.elementCount,
  };
}
