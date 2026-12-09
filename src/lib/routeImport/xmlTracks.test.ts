import { describe, expect, it } from 'vitest';
import { detectFormat, parseTrack } from '../routeImport';
import { decodeEntities, saxParse } from './xml';

const enc = (s: string) => new TextEncoder().encode(s);

function ok(xml: string | Uint8Array, filename?: string) {
  const res = parseTrack(typeof xml === 'string' ? enc(xml) : xml, filename);
  if (!res.ok) throw new Error(`expected ok, got ${res.error.code}: ${res.error.message}`);
  return res;
}

describe('xml tokenizer', () => {
  it('handles comments, CDATA, PIs, DOCTYPE, prefixes, entities and self-closing tags', () => {
    const events: string[] = [];
    const res = saxParse(
      `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY foo "bar">]><!-- c --><a:Root x='1' b:Y="&lt;2&gt;"><b>t &amp; <![CDATA[<raw>]]></b><c/></a:Root>`,
      {
        open: (n, a) => events.push(`+${n}${JSON.stringify(a)}`),
        close: (n, t) => events.push(`-${n}:${t}`),
      }
    );
    expect(res.truncated).toBe(false);
    expect(events).toEqual([
      '+root{"x":"1","y":"<2>"}',
      '+b{}',
      '-b:t & <raw>',
      '+c{}',
      '-c:',
      '-root:',
    ]);
  });

  it('recovers from mismatched end tags and reports truncation', () => {
    const events: string[] = [];
    const res = saxParse('<a><b><c>1</b><d>2</d></a><e>', {
      open: (n) => events.push(`+${n}`),
      close: (n, t) => events.push(`-${n}:${t}`),
    });
    expect(events).toEqual(['+a', '+b', '+c', '-c:', '-b:1', '+d', '-d:2', '-a:', '+e']);
    expect(res.truncated).toBe(true);
  });

  it('stops at a nesting depth cap instead of degrading on hostile input', () => {
    const hostile = '<gpx>' + '<a>'.repeat(200_000) + '</b>'.repeat(200_000);
    const t0 = performance.now();
    const res = saxParse(hostile, { open() {}, close() {} });
    expect(res.truncated).toBe(true);
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it('decodes numeric entities and leaves unknown ones', () => {
    expect(decodeEntities('&#233;&#x1F3C3;&nbsp;&#99999999;')).toBe('é🏃&nbsp;&#99999999;');
  });
});

describe('GPX', () => {
  it('reads GPX 1.1 multi-segment tracks with metadata name, ele and time', () => {
    const res = ok(`<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="t" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>Kings Park &amp; River</name><time>2024-01-01T00:00:00Z</time></metadata>
  <wpt lat="1" lon="1"><name>Water</name></wpt>
  <trk><name>Track name</name><type>running</type>
    <trkseg>
      <trkpt lat="-31.95" lon="115.85"><ele>12.5</ele><time>2024-05-01T06:00:00Z</time></trkpt>
      <trkpt lon="115.851" lat="-31.951"><ele>13</ele><time>2024-05-01T06:00:05.500Z</time></trkpt>
    </trkseg>
    <trkseg>
      <trkpt lat="-31.952" lon="115.852"><ele>14</ele></trkpt>
    </trkseg>
  </trk>
</gpx>`);
    expect(res.format).toBe('gpx');
    expect(res.stats.sourceKind).toBe('track');
    expect(res.track.name).toBe('Kings Park & River');
    expect(res.track.sport).toBe('run');
    expect(res.track.points).toEqual([
      { lng: 115.85, lat: -31.95, ele: 12.5, time: Date.UTC(2024, 4, 1, 6, 0, 0) },
      { lng: 115.851, lat: -31.951, ele: 13, time: Date.UTC(2024, 4, 1, 6, 0, 5, 500) },
      { lng: 115.852, lat: -31.952, ele: 14 },
    ]);
  });

  it('reads GPX 1.0 with prefixed elements, CDATA name, missing ele and single quotes', () => {
    const res = ok(`<gpx:gpx version="1.0" xmlns:gpx="http://www.topografix.com/GPX/1/0">
  <gpx:name><![CDATA[Ride <to> work]]></gpx:name>
  <gpx:trk><gpx:type>Cycling</gpx:type><gpx:trkseg>
    <gpx:trkpt lat='10.5' lon='20.25'/>
    <gpx:trkpt lat='10.6' lon='20.35'><gpx:ele></gpx:ele></gpx:trkpt>
  </gpx:trkseg></gpx:trk>
</gpx:gpx>`);
    expect(res.track.name).toBe('Ride <to> work');
    expect(res.track.sport).toBe('bike');
    expect(res.track.points).toEqual([
      { lng: 20.25, lat: 10.5 },
      { lng: 20.35, lat: 10.6 },
    ]);
  });

  it('uses route points when there is no track, and prefers tracks when both exist', () => {
    const rte = ok(`<gpx><rte><name>R</name><rtept lat="1" lon="2"/><rtept lat="1.1" lon="2.1"/></rte>
      <rte><rtept lat="1.2" lon="2.2"/></rte></gpx>`);
    expect(rte.stats.sourceKind).toBe('route');
    expect(rte.track.name).toBe('R');
    expect(rte.track.points.map((p) => p.lat)).toEqual([1, 1.1, 1.2]);

    const both = ok(`<gpx><rte><rtept lat="1" lon="2"/></rte><trk><trkseg><trkpt lat="5" lon="6"/></trkseg></trk></gpx>`);
    expect(both.stats.sourceKind).toBe('track');
    expect(both.track.points).toEqual([{ lng: 6, lat: 5 }]);
  });

  it('falls back to waypoints-only files', () => {
    const res = ok(`<gpx><wpt lat="1" lon="2"><ele>5</ele></wpt><wpt lat="3" lon="4"/></gpx>`);
    expect(res.stats.sourceKind).toBe('waypoints');
    expect(res.track.points).toEqual([
      { lng: 2, lat: 1, ele: 5 },
      { lng: 4, lat: 3 },
    ]);
  });

  it('skips invalid coordinates with a warning', () => {
    const res = ok(`<gpx><trk><trkseg>
      <trkpt lat="91" lon="0"/><trkpt lat="abc" lon="1"/><trkpt lon="1"/><trkpt lat="1" lon="1"/>
    </trkseg></trk></gpx>`);
    expect(res.track.points).toEqual([{ lng: 1, lat: 1 }]);
    expect(res.warnings.join(' ')).toMatch(/Skipped 3 point/);
  });

  it('imports the readable part of a truncated file with a warning', () => {
    const full = `<gpx><trk><trkseg>${Array.from(
      { length: 50 },
      (_, i) => `<trkpt lat="${i * 0.001}" lon="1"><ele>${i}</ele></trkpt>`
    ).join('')}</trkseg></trk></gpx>`;
    const res = ok(full.slice(0, Math.floor(full.length * 0.6)));
    expect(res.track.points.length).toBeGreaterThan(20);
    expect(res.track.points.length).toBeLessThan(50);
    expect(res.warnings.some((w) => /truncated/.test(w))).toBe(true);
  });

  it('decodes UTF-8 BOM, UTF-16 and Latin-1 encodings', () => {
    const xml = `<gpx><metadata><name>Café</name></metadata><trk><trkseg><trkpt lat="1" lon="2"/></trkseg></trk></gpx>`;
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...enc(xml)]);
    expect(ok(bom).track.name).toBe('Café');

    const u16 = new Uint8Array(2 + xml.length * 2);
    u16[0] = 0xff;
    u16[1] = 0xfe;
    for (let i = 0; i < xml.length; i++) u16[2 + i * 2] = xml.charCodeAt(i);
    expect(detectFormat(u16)).toBe('gpx');
    expect(ok(u16).track.name).toBe('Café');

    const latin = `<?xml version="1.0" encoding="ISO-8859-1"?>${xml}`;
    const latinBytes = Uint8Array.from(latin, (c) => c.charCodeAt(0));
    expect(ok(latinBytes).track.name).toBe('Café');
  });

  it('returns typed errors for empty, garbage and point-less input', () => {
    const empty = parseTrack(new Uint8Array(0));
    expect(!empty.ok && empty.error.code).toBe('empty');

    const unknown = parseTrack(enc('hello world'));
    expect(!unknown.ok && unknown.error.code).toBe('unknown_format');

    const garbage = parseTrack(enc('hello world'), 'x.gpx');
    expect(!garbage.ok && garbage.error.code).toBe('malformed');

    const none = parseTrack(enc('<gpx><metadata><name>x</name></metadata></gpx>'));
    expect(!none.ok && none.error.code).toBe('no_points');
  });
});

describe('TCX', () => {
  it('reads a course with name, lap, track and course points', () => {
    const res = ok(`<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">
  <Courses><Course>
    <Name>Hill Reps</Name>
    <Lap><BeginPosition><LatitudeDegrees>9</LatitudeDegrees><LongitudeDegrees>9</LongitudeDegrees></BeginPosition></Lap>
    <Track>
      <Trackpoint><Time>2024-01-01T00:00:00Z</Time><Position><LatitudeDegrees>-33.9</LatitudeDegrees><LongitudeDegrees>151.2</LongitudeDegrees></Position><AltitudeMeters>40.5</AltitudeMeters></Trackpoint>
      <Trackpoint><Position><LatitudeDegrees>-33.901</LatitudeDegrees><LongitudeDegrees>151.201</LongitudeDegrees></Position></Trackpoint>
    </Track>
    <CoursePoint><Name>Turn</Name><Position><LatitudeDegrees>1</LatitudeDegrees><LongitudeDegrees>1</LongitudeDegrees></Position></CoursePoint>
  </Course></Courses>
</TrainingCenterDatabase>`);
    expect(res.format).toBe('tcx');
    expect(res.track.name).toBe('Hill Reps');
    expect(res.track.points).toEqual([
      { lng: 151.2, lat: -33.9, ele: 40.5, time: Date.UTC(2024, 0, 1) },
      { lng: 151.201, lat: -33.901 },
    ]);
  });

  it('reads an activity across laps, skipping trackpoints without position', () => {
    const tp = (lat: number, lng: number) =>
      `<Trackpoint><Time>2024-01-01T00:00:0${Math.round(lat * 10) % 10}Z</Time><Position><LatitudeDegrees>${lat}</LatitudeDegrees><LongitudeDegrees>${lng}</LongitudeDegrees></Position><AltitudeMeters>5</AltitudeMeters><HeartRateBpm><Value>140</Value></HeartRateBpm></Trackpoint>`;
    const res = ok(`<ns2:TrainingCenterDatabase xmlns:ns2="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">
  <ns2:Activities><ns2:Activity Sport="Biking"><ns2:Id>2024-01-01T00:00:00Z</ns2:Id>
    <ns2:Lap StartTime="x"><ns2:Track>${tp(1.1, 2)}<ns2:Trackpoint><ns2:Time>2024-01-01T00:00:02Z</ns2:Time></ns2:Trackpoint></ns2:Track></ns2:Lap>
    <ns2:Lap StartTime="y"><ns2:Track>${tp(1.2, 2)}${tp(1.3, 2)}</ns2:Track></ns2:Lap>
  </ns2:Activity></ns2:Activities>
</ns2:TrainingCenterDatabase>`);
    expect(res.track.sport).toBe('bike');
    expect(res.track.points.map((p) => p.lat)).toEqual([1.1, 1.2, 1.3]);
    expect(res.track.points[0]?.ele).toBe(5);
    expect(res.warnings.join(' ')).toMatch(/1 trackpoint\(s\) without a position/);
  });
});

describe('limits', () => {
  it('rejects files above the size cap', () => {
    const res = parseTrack(enc('<gpx>' + ' '.repeat(200) + '</gpx>'), 'big.gpx', { maxBytes: 100 });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('too_large');
    expect(res.format).toBe('gpx');
  });

  it('downsamples above maxPoints, keeping first and last', () => {
    const n = 5003;
    const xml = `<gpx><trk><trkseg>${Array.from(
      { length: n },
      (_, i) => `<trkpt lat="${(i / 1e4).toFixed(5)}" lon="1"/>`
    ).join('')}</trkseg></trk></gpx>`;
    const res = ok(xml, 'a.gpx');
    expect(res.track.points).toHaveLength(n);
    const capped = parseTrack(enc(xml), 'a.gpx', { maxPoints: 400 });
    expect(capped.ok).toBe(true);
    if (!capped.ok) return;
    expect(capped.track.points.length).toBeLessThanOrEqual(400);
    expect(capped.track.points.length).toBeGreaterThan(390);
    expect(capped.stats).toMatchObject({ sourcePointCount: n, downsampled: true });
    expect(capped.track.points[0]?.lat).toBe(0);
    expect(capped.track.points[capped.track.points.length - 1]?.lat).toBeCloseTo((n - 1) / 1e4, 6);
    expect(capped.warnings.some((w) => /thinned/.test(w))).toBe(true);
  });

  it('handles a 250k-point file within the default caps', () => {
    const parts: string[] = ['<gpx><trk><trkseg>'];
    for (let i = 0; i < 250_000; i++) {
      parts.push(`<trkpt lat="${(-31 - i * 1e-5).toFixed(6)}" lon="${(115 + Math.sin(i / 500) * 0.01).toFixed(6)}"><ele>${(i % 300).toFixed(1)}</ele></trkpt>`);
    }
    parts.push('</trkseg></trk></gpx>');
    const bytes = enc(parts.join('\n'));
    const t0 = performance.now();
    const res = parseTrack(bytes, 'huge.gpx');
    const elapsed = performance.now() - t0;
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.track.points.length).toBe(200_000);
    expect(res.stats.downsampled).toBe(true);
    expect(elapsed).toBeLessThan(10_000);
  }, 30_000);
});
