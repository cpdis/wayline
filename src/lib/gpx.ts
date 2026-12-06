import type { MapComment, RouteMeta, RouteSegment } from '../types/route';

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export interface ExportPayload {
  meta: RouteMeta;
  segments: RouteSegment[];
  comments: MapComment[];
  includeTurnCues: boolean;
  includeCommentPins: boolean;
}

/**
 * Modular export interface so Garmin Courses API (OAuth Starter tier) can be plugged in
 * alongside local GPX 1.1 export without changing any UI code.
 */
export interface RouteExportProvider {
  id: string;
  label: string;
  available: boolean;
  exportRoute(payload: ExportPayload): Promise<void>;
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
      if (c.resolved || c.messages.length === 0) continue;
      const first = c.messages[0];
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

  for (let s = 0; s < segments.length; s++) {
    const pts = segments[s].coords;
    for (let i = 0; i < pts.length; i++) {
      if (s > 0 && i === 0) continue;
      const [lng, lat, ele] = pts[i];
      lines.push(
        `      <trkpt lat="${lat.toFixed(6)}" lon="${lng.toFixed(6)}"><ele>${ele.toFixed(1)}</ele></trkpt>`
      );
    }
  }

  lines.push('    </trkseg>');
  lines.push('  </trk>');
  lines.push('</gpx>');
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

export const gpxExportProvider: RouteExportProvider = {
  id: 'gpx-1.1',
  label: 'Download GPX 1.1',
  available: true,
  async exportRoute(payload: ExportPayload) {
    const gpx = generateGpxString(payload);
    const blob = new Blob([gpx], { type: 'application/gpx+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${slugifyFilename(payload.meta.title)}.gpx`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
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
