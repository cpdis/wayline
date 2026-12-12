import type { HeatmapSport } from '../../../shared/heatmap/track';

/** One Strava activity as /api/strava/activities returns it: enough to draw, nothing else. */
export interface StravaLine {
  id: string;
  sport: HeatmapSport;
  /** ISO start time, or null. */
  start: string | null;
  /** Google polyline, precision 5. */
  p: string;
}
