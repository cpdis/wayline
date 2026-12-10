import { describe, expect, it } from 'vitest';
import { buildUpstreamRequest } from './route';

const app = {
  locations: [
    { lon: 115.8, lat: -31.9, type: 'break', heading: -90, heading_tolerance: 60, minimum_reachability: 0 },
    { lon: 115.81, lat: -31.91, type: 'break_through' },
  ],
  costing: 'pedestrian',
  costing_options: { pedestrian: { walking_speed: 6.5, use_hills: 0.5, shortest: false } },
  elevation_interval: 30,
  units: 'kilometers',
  directions_options: { units: 'kilometers' },
};

describe('buildUpstreamRequest', () => {
  it('passes the app\'s own request through unchanged apart from normalising the heading', () => {
    const built = buildUpstreamRequest(app);
    expect(built).toEqual({
      body: {
        ...app,
        locations: [{ ...app.locations[0], heading: 270 }, app.locations[1]],
      },
    });
  });

  it('drops anything the app does not send', () => {
    const built = buildUpstreamRequest({
      ...app,
      alternates: 5,
      id: 'x',
      costing_options: { pedestrian: { walking_speed: 6.5, transit_start_end_max_distance: 1e6 }, auto: { top_speed: 300 } },
      locations: app.locations.map((l) => ({ ...l, search_filter: { exclude_closures: false }, radius: 1e6 })),
    });
    expect('body' in built && built.body).toMatchObject({ costing_options: { pedestrian: { walking_speed: 6.5 } } });
    const body = (built as { body: Record<string, unknown> }).body;
    expect(body).not.toHaveProperty('alternates');
    expect(body).not.toHaveProperty('id');
    expect(JSON.stringify(body)).not.toContain('radius');
    expect(JSON.stringify(body)).not.toContain('top_speed');
  });

  it('rejects bad locations and costings', () => {
    expect(buildUpstreamRequest({ locations: [{ lat: 1, lon: 2 }] })).toHaveProperty('error');
    expect(buildUpstreamRequest({ ...app, locations: [{ lat: 91, lon: 0 }, { lat: 0, lon: 0 }] })).toHaveProperty('error');
    expect(buildUpstreamRequest({ ...app, costing: 'multimodal' })).toHaveProperty('error');
    expect(buildUpstreamRequest('x')).toHaveProperty('error');
  });
});
