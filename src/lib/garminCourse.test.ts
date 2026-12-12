import { describe, expect, it } from 'vitest';
import type { MapComment, RouteMeta, RouteSegment } from '../types/route';
import { haversineMeters } from './geo';
import {
  buildGarminCoursePayload,
  defaultGarminActivityType,
  inferGarminCoursePointType,
} from './garminCourse';

const BASE_META: RouteMeta = {
  title: 'Subiaco Morning Loop',
  sport: 'run',
  defaultMode: 'trail',
  chaosMode: false,
  preferLaneways: false,
  preferRoads: false,
  routeLocked: false,
};

function makeSegment(overrides: Partial<RouteSegment> & Pick<RouteSegment, 'coords'>): RouteSegment {
  return {
    key: 'seg-key',
    fromId: 'w1',
    toId: 'w2',
    mode: 'trail',
    sport: 'run',
    distanceMeters: 200,
    ascentMeters: 0,
    descentMeters: 0,
    durationSeconds: 60,
    provider: 'stadia-valhalla',
    maneuvers: [],
    ...overrides,
  };
}

function makeComment(
  id: string,
  lng: number,
  lat: number,
  text: string,
  resolved = false
): MapComment {
  return {
    id,
    lng,
    lat,
    resolved,
    createdAt: 1,
    messages: [
      {
        id: `${id}-m1`,
        authorId: 'u1',
        authorName: 'Colin',
        authorColor: '#2563EB',
        text,
        createdAt: 1,
      },
    ],
  };
}

describe('garminCourse builder', () => {
  it('densifies spans > 95m so consecutive geoPoints never exceed Garmin 100m limit', () => {
    // ~556 m due north in Perth
    const segment = makeSegment({
      mode: 'manual',
      provider: 'manual',
      distanceMeters: 556,
      ascentMeters: 20,
      descentMeters: 0,
      coords: [
        [115.825, -31.948, 25],
        [115.825, -31.943, 45],
      ],
    });

    const course = buildGarminCoursePayload({
      meta: BASE_META,
      segments: [segment],
      comments: [],
      includeCommentPins: false,
    });

    expect(course.courseName).toBe('Subiaco Morning Loop');
    expect(course.coordinateSystem).toBe('WGS84');
    expect(course.activityType).toBe('RUNNING');
    expect(course.distance).toBe(556);
    expect(course.elevationGain).toBe(20);
    expect(course.elevationLoss).toBe(0);
    expect('courseId' in course).toBe(false);
    expect(course.geoPoints.length).toBeGreaterThanOrEqual(7);

    for (let i = 1; i < course.geoPoints.length; i++) {
      const prev = course.geoPoints[i - 1]!;
      const curr = course.geoPoints[i]!;
      const gap = haversineMeters(prev.longitude, prev.latitude, curr.longitude, curr.latitude);
      expect(gap).toBeLessThanOrEqual(100);
    }

    // Elevation should interpolate smoothly from 25 to 45
    expect(course.geoPoints[0]?.elevation).toBe(25);
    expect(course.geoPoints[course.geoPoints.length - 1]?.elevation).toBe(45);
  });

  it('maps unresolved comment pins onto route geoPoints with Garmin CoursePoint types and ignores resolved comments', () => {
    const segment = makeSegment({
      distanceMeters: 240,
      ascentMeters: 5,
      descentMeters: 2,
      coords: [
        [115.825, -31.948, 20],
        [115.826, -31.948, 22],
        [115.827, -31.948, 25],
      ],
    });

    const comments: MapComment[] = [
      makeComment('c1', 115.826, -31.948, 'Water fountain by the oval', false),
      makeComment('c2', 115.827, -31.948, 'Post-run coffee stop', false),
      makeComment('c3', 115.825, -31.948, 'Old resolved note', true),
    ];

    const course = buildGarminCoursePayload({
      meta: BASE_META,
      segments: [segment],
      comments,
      includeCommentPins: true,
    });

    const infoPts = course.geoPoints.filter((p) => p.information);
    expect(infoPts).toHaveLength(2);
    expect(infoPts[0]?.information).toEqual({
      name: 'Water fountain by the oval',
      coursePointType: 'WATER',
    });
    expect(typeof infoPts[0]?.distance).toBe('number');
    expect(infoPts[1]?.information).toEqual({
      name: 'Post-run coffee stop',
      coursePointType: 'FOOD',
    });
  });

  it('caps ultra-dense routes within Garmin 10,000 geoPoint limit while preserving start, end, and comment pins', () => {
    const coords: Array<[number, number, number]> = [];
    for (let i = 0; i < 12_000; i++) {
      // ~1 meter apart along longitude (~11.3 km total)
      coords.push([115.8 + i * 0.00001, -31.95, 30 + (i % 10)]);
    }
    const segment = makeSegment({
      distanceMeters: 11_300,
      ascentMeters: 120,
      descentMeters: 115,
      coords,
    });
    const comments: MapComment[] = [
      makeComment('c-mid', 115.8 + 6_000 * 0.00001, -31.95, 'Steep pinch climb here', false),
    ];

    const course = buildGarminCoursePayload({
      meta: BASE_META,
      segments: [segment],
      comments,
      includeCommentPins: true,
    });

    expect(course.geoPoints.length).toBeLessThanOrEqual(9_800);
    expect(course.geoPoints.some((p) => p.information?.coursePointType === 'STEEP_INCLINE')).toBe(
      true
    );
    expect(course.geoPoints[0]?.longitude).toBeCloseTo(115.8, 5);
    expect(course.geoPoints[course.geoPoints.length - 1]?.longitude).toBeCloseTo(
      115.8 + 11_999 * 0.00001,
      5
    );
  });

  it('omits per-point elevation when elevation is pending so Garmin fills corrected elevation', () => {
    const segment = makeSegment({
      distanceMeters: 120,
      ascentMeters: 0,
      descentMeters: 0,
      elevationPending: true,
      coords: [
        [115.825, -31.948, 0],
        [115.826, -31.948, 0],
      ],
    });

    const course = buildGarminCoursePayload({
      meta: BASE_META,
      segments: [segment],
      comments: [],
      includeCommentPins: false,
    });

    expect(course.elevationGain).toBe(0);
    expect(course.elevationLoss).toBe(0);
    expect(course.geoPoints.every((p) => p.elevation === undefined)).toBe(true);
  });

  it('infers Garmin CoursePointType and default activityType accurately', () => {
    expect(inferGarminCoursePointType('Public toilets near jetty')).toBe('TOILET');
    expect(inferGarminCoursePointType('Watch out slippery mud')).toBe('DANGER');
    expect(inferGarminCoursePointType('Footbridge over freeway')).toBe('BRIDGE');
    expect(inferGarminCoursePointType('Kings Park overlook')).toBe('OVERLOOK');
    expect(inferGarminCoursePointType('Meet at 6am car park')).toBe('MEETING_SPOT');
    expect(inferGarminCoursePointType('Nice shade trees')).toBe('INFO');

    // Pins from the POI overlay lead with their label, which wins over keywords in the name.
    expect(inferGarminCoursePointType('Water fountain · Kings Park')).toBe('WATER');
    expect(inferGarminCoursePointType('Toilets · Waterfront Reserve')).toBe('TOILET');
    expect(inferGarminCoursePointType('Cafe · Water Lily Kiosk')).toBe('FOOD');
    expect(inferGarminCoursePointType('Toilets')).toBe('TOILET');
    expect(inferGarminCoursePointType('Meet at the café')).toBe('FOOD');

    expect(defaultGarminActivityType({ ...BASE_META, sport: 'bike', preferRoads: true })).toBe(
      'ROAD_CYCLING'
    );
    expect(
      defaultGarminActivityType({
        ...BASE_META,
        sport: 'bike',
        defaultMode: 'trail',
        preferRoads: false,
      })
    ).toBe('GRAVEL_CYCLING');
  });
});
