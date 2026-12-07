import type { MapComment, RouteMeta, RouteSegment } from '../types/route';
import { estimateMovingTimeSeconds, haversineMeters } from './geo';

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export type ExportFormat = 'gpx' | 'tcx';

export interface ExportPayload {
  meta: RouteMeta;
  segments: RouteSegment[];
  comments: MapComment[];
  includeTurnCues: boolean;
  includeCommentPins: boolean;
}

/**
 * Modular export interface so Garmin Courses API (OAuth Starter tier) can be plugged in
 * alongside local GPX/TCX export without changing any UI code.
 */
export interface RouteExportProvider {
  id: string;
  label: string;
  available: boolean;
  exportRoute(payload: ExportPayload): Promise<void>;
}

interface FlattenedPoint {
  lng: number;
  lat: number;
  ele: number;
  distMeters: number;
}

function flattenTrackPoints(segments: RouteSegment[]): FlattenedPoint[] {
  const result: FlattenedPoint[] = [];
  let cumDist = 0;

  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s];
    if (!seg) continue;
    const pts = seg.coords;
    for (let i = 0; i < pts.length; i++) {
      if (s > 0 && i === 0) continue;
      const pt = pts[i];
      if (!pt) continue;
      const [lng, lat, ele] = pt;
      const prev = result[result.length - 1];
      if (prev) {
        cumDist += haversineMeters(prev.lng, prev.lat, lng, lat);
      }
      result.push({ lng, lat, ele, distMeters: cumDist });
    }
  }
  return result;
}

function inferTurnPointType(instruction: string): string {
  const lower = instruction.toLowerCase();
  if (lower.includes('left')) return 'Left';
  if (lower.includes('right')) return 'Right';
  if (lower.includes('straight') || lower.includes('continue')) return 'Straight';
  if (lower.includes('summit') || lower.includes('peak')) return 'Summit';
  return 'Generic';
}

function inferCommentPointType(text: string): string {
  const lower = text.toLowerCase();
  if (/\b(water|fountain|tap|hydration|drink|bottle|refill)\b/.test(lower)) return 'Water';
  if (/\b(food|cafe|coffee|bakery|store|shop|snack|gel|aid)\b/.test(lower)) return 'Food';
  if (/\b(danger|caution|careful|steep|traffic|crossing|mud|slippery)\b/.test(lower)) return 'Danger';
  if (/\b(summit|peak|top|crest)\b/.test(lower)) return 'Summit';
  if (/\b(sprint|attack|fast)\b/.test(lower)) return 'Sprint';
  return 'Generic';
}

function findNearestTrackPointIndex(
  pts: FlattenedPoint[],
  lng: number,
  lat: number
): number {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const pt = pts[i];
    if (!pt) continue;
    const d = haversineMeters(pt.lng, pt.lat, lng, lat);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function generateGpxString(payload: ExportPayload): string {
  const { meta, segments, comments, includeTurnCues, includeCommentPins } = payload;
  const nowIso = new Date().toISOString();
  const safeName = escapeXml(meta.title.trim() || 'Wayline Course');
  const sportType = meta.sport === 'bike' ? 'cycling' : 'running';

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="Wayline Multiplayer Route Studio" xmlns="http://www.topografix.com/GPX/1/1">',
    '  <metadata>',
    `    <name>${safeName}</name>`,
    `    <time>${nowIso}</time>`,
    '  </metadata>',
  ];

  // Optional turn cues as GPX waypoints for watch navigation prompts
  if (includeTurnCues) {
    for (const seg of segments) {
      for (const m of seg.maneuvers) {
        lines.push(`  <wpt lat="${m.lat.toFixed(6)}" lon="${m.lng.toFixed(6)}">`);
        lines.push(`    <name>${escapeXml(m.instruction.slice(0, 48))}</name>`);
        lines.push('    <type>Turn</type>');
        lines.push('  </wpt>');
      }
    }
  }

  // Optional map comments as course notes
  if (includeCommentPins) {
    for (const c of comments) {
      const first = c.messages[0];
      if (c.resolved || !first) continue;
      lines.push(`  <wpt lat="${c.lat.toFixed(6)}" lon="${c.lng.toFixed(6)}">`);
      lines.push(`    <name>${escapeXml(first.text.slice(0, 40))}</name>`);
      lines.push(
        `    <desc>${escapeXml(`${first.authorName}: ${first.text}`)}</desc>`
      );
      lines.push('    <type>Note</type>');
      lines.push('  </wpt>');
    }
  }

  lines.push('  <trk>');
  lines.push(`    <name>${safeName}</name>`);
  lines.push(`    <type>${sportType}</type>`);
  lines.push('    <trkseg>');

  const pts = flattenTrackPoints(segments);
  for (const p of pts) {
    lines.push(
      `      <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lng.toFixed(6)}"><ele>${p.ele.toFixed(1)}</ele></trkpt>`
    );
  }

  lines.push('    </trkseg>');
  lines.push('  </trk>');
  lines.push('</gpx>');
  return lines.join('\n');
}

/**
 * Generates a Garmin-compatible Training Center XML (TCX) Course file with
 * native <CoursePoint> turn cues and comment alerts for on-watch notifications.
 */
export function generateTcxString(payload: ExportPayload): string {
  const { meta, segments, comments, includeTurnCues, includeCommentPins } = payload;
  const pts = flattenTrackPoints(segments);
  const safeName = escapeXml((meta.title.trim() || 'Wayline Course').slice(0, 48));
  const lastPt = pts[pts.length - 1];
  const totalDist = lastPt ? lastPt.distMeters : 0;
  const totalAscent = segments.reduce((acc, s) => acc + s.ascentMeters, 0);
  const totalSeconds = Math.max(
    1,
    Math.round(estimateMovingTimeSeconds(totalDist, totalAscent, meta.sport))
  );
  const startMs = Date.now();

  const timeAtDist = (distMeters: number): string => {
    const frac = totalDist > 0 ? Math.max(0, Math.min(1, distMeters / totalDist)) : 0;
    return new Date(startMs + Math.round(frac * totalSeconds * 1000)).toISOString();
  };

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2 http://www.garmin.com/xmlschemas/TrainingCenterDatabasev2.xsd">',
    '  <Courses>',
    '    <Course>',
    `      <Name>${safeName}</Name>`,
  ];

  const firstPt = pts[0];
  if (pts.length >= 2 && firstPt && lastPt) {
    lines.push('      <Lap>');
    lines.push(`        <TotalTimeSeconds>${totalSeconds.toFixed(1)}</TotalTimeSeconds>`);
    lines.push(`        <DistanceMeters>${totalDist.toFixed(1)}</DistanceMeters>`);
    lines.push('        <BeginPosition>');
    lines.push(`          <LatitudeDegrees>${firstPt.lat.toFixed(6)}</LatitudeDegrees>`);
    lines.push(`          <LongitudeDegrees>${firstPt.lng.toFixed(6)}</LongitudeDegrees>`);
    lines.push('        </BeginPosition>');
    lines.push('        <EndPosition>');
    lines.push(`          <LatitudeDegrees>${lastPt.lat.toFixed(6)}</LatitudeDegrees>`);
    lines.push(`          <LongitudeDegrees>${lastPt.lng.toFixed(6)}</LongitudeDegrees>`);
    lines.push('        </EndPosition>');
    lines.push('        <Intensity>Active</Intensity>');
    lines.push('      </Lap>');
  }

  lines.push('      <Track>');
  for (const p of pts) {
    lines.push('        <Trackpoint>');
    lines.push(`          <Time>${timeAtDist(p.distMeters)}</Time>`);
    lines.push('          <Position>');
    lines.push(`            <LatitudeDegrees>${p.lat.toFixed(6)}</LatitudeDegrees>`);
    lines.push(`            <LongitudeDegrees>${p.lng.toFixed(6)}</LongitudeDegrees>`);
    lines.push('          </Position>');
    lines.push(`          <AltitudeMeters>${p.ele.toFixed(1)}</AltitudeMeters>`);
    lines.push(`          <DistanceMeters>${p.distMeters.toFixed(1)}</DistanceMeters>`);
    lines.push('        </Trackpoint>');
  }
  lines.push('      </Track>');

  // Collect CoursePoints ordered along the track (Garmin displays up to 15 chars in CoursePoint Name)
  const coursePoints: Array<{
    dist: number;
    lat: number;
    lng: number;
    name: string;
    type: string;
    notes: string;
  }> = [];

  if (pts.length > 0 && includeTurnCues) {
    for (const seg of segments) {
      for (const m of seg.maneuvers) {
        const idx = findNearestTrackPointIndex(pts, m.lng, m.lat);
        const nearest = pts[idx];
        if (!nearest) continue;
        coursePoints.push({
          dist: nearest.distMeters,
          lat: m.lat,
          lng: m.lng,
          name: m.instruction.trim().slice(0, 15),
          type: inferTurnPointType(m.instruction),
          notes: m.instruction.trim().slice(0, 80),
        });
      }
    }
  }

  if (pts.length > 0 && includeCommentPins) {
    for (const c of comments) {
      const first = c.messages[0];
      if (c.resolved || !first) continue;
      const idx = findNearestTrackPointIndex(pts, c.lng, c.lat);
      const nearest = pts[idx];
      if (!nearest) continue;
      coursePoints.push({
        dist: nearest.distMeters,
        lat: c.lat,
        lng: c.lng,
        name: first.text.trim().slice(0, 15),
        type: inferCommentPointType(first.text),
        notes: `${first.authorName}: ${first.text}`.slice(0, 100),
      });
    }
  }

  coursePoints.sort((a, b) => a.dist - b.dist);

  for (const cp of coursePoints) {
    lines.push('      <CoursePoint>');
    lines.push(`        <Name>${escapeXml(cp.name || 'Point')}</Name>`);
    lines.push(`        <Time>${timeAtDist(cp.dist)}</Time>`);
    lines.push('        <Position>');
    lines.push(`          <LatitudeDegrees>${cp.lat.toFixed(6)}</LatitudeDegrees>`);
    lines.push(`          <LongitudeDegrees>${cp.lng.toFixed(6)}</LongitudeDegrees>`);
    lines.push('        </Position>');
    lines.push(`        <PointType>${cp.type}</PointType>`);
    lines.push(`        <Notes>${escapeXml(cp.notes)}</Notes>`);
    lines.push('      </CoursePoint>');
  }

  lines.push('    </Course>');
  lines.push('  </Courses>');
  lines.push('</TrainingCenterDatabase>');
  return lines.join('\n');
}

export function slugifyFilename(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'wayline-course'
  );
}

export function buildExportFile(payload: ExportPayload, format: ExportFormat): {
  file: File;
  filename: string;
  content: string;
  mimeType: string;
} {
  const filename = `${slugifyFilename(payload.meta.title)}.${format}`;
  const content = format === 'tcx' ? generateTcxString(payload) : generateGpxString(payload);
  // application/xml is universally accepted by iOS/Android share sheets & Garmin Connect
  const mimeType =
    format === 'tcx' ? 'application/vnd.garmin.tcx+xml' : 'application/gpx+xml';
  const file = new File([content], filename, { type: mimeType });
  return { file, filename, content, mimeType };
}

export function canNativeShareRouteFile(format: ExportFormat = 'gpx'): boolean {
  if (typeof navigator === 'undefined') return false;
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') {
    return false;
  }
  try {
    const probe = new File(['<gpx/>'], `route.${format}`, {
      type: format === 'tcx' ? 'application/xml' : 'application/gpx+xml',
    });
    return navigator.canShare({ files: [probe] });
  } catch {
    return false;
  }
}

export async function shareRouteFile(
  payload: ExportPayload,
  format: ExportFormat
): Promise<{ status: 'shared' | 'cancelled' | 'unsupported'; filename: string }> {
  const { file, filename, content } = buildExportFile(payload, format);
  if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') {
    return { status: 'unsupported', filename };
  }

  // Some mobile browsers reject custom MIME subtypes in canShare; fall back to application/xml
  let shareFile = file;
  if (typeof navigator.canShare === 'function' && !navigator.canShare({ files: [file] })) {
    const xmlFile = new File([content], filename, { type: 'application/xml' });
    if (navigator.canShare({ files: [xmlFile] })) {
      shareFile = xmlFile;
    } else {
      return { status: 'unsupported', filename };
    }
  }

  try {
    await navigator.share({
      files: [shareFile],
      title: payload.meta.title.trim() || 'Wayline Course',
    });
    return { status: 'shared', filename };
  } catch (err) {
    if ((err as DOMException)?.name === 'AbortError') {
      return { status: 'cancelled', filename };
    }
    return { status: 'unsupported', filename };
  }
}

export function downloadRouteFile(payload: ExportPayload, format: ExportFormat): string {
  const { content, filename, mimeType } = buildExportFile(payload, format);
  const blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  return filename;
}

export const gpxExportProvider: RouteExportProvider = {
  id: 'gpx-1.1',
  label: 'Download GPX 1.1',
  available: true,
  async exportRoute(payload: ExportPayload) {
    downloadRouteFile(payload, 'gpx');
  },
};

export const GARMIN_CONNECT_IMPORT_URL =
  'https://connect.garmin.com/modern/courses/import';

export const garminCoursesApiStub: RouteExportProvider = {
  id: 'garmin-courses-api',
  label: 'Push to Garmin Connect (Courses API)',
  available: false,
  async exportRoute() {
    throw new Error(
      'Direct Garmin Courses API sync requires Garmin Connect Developer Program Starter approval.'
    );
  },
};
