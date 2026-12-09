/**
 * GPX / TCX / FIT route import (client-side, dependency-free).
 *
 *   const res = parseTrack(bytes, file.name);            // or: await importTrackFile(file)
 *   if (res.ok) {
 *     const remix = toRemixWaypoints(res.track.points);  // keypoints to re-route + ghost line
 *     const exact = toExactTrace(res.track.points);      // anchors + exact legs
 *     const { waypoints, segments } = buildExactTraceRoute(exact, { sport, createId });
 *   }
 *
 * Parsing and simplification are pure and synchronous. `routeImport.worker.ts` runs
 * `parseTrack` off the main thread; `importTrackFile` wraps the worker.
 */
export * from './routeImport/types';
export { detectFormat, parseTrack } from './routeImport/parse';
export {
  toExactTrace,
  toRemixWaypoints,
  type ExactTrace,
  type ExactTraceLeg,
  type ExactTraceOptions,
  type RemixOptions,
  type RemixResult,
} from './routeImport/simplify';
export { buildExactTraceRoute, type ExactTraceRoute } from './routeImport/appSegments';
export {
  importTrackFile,
  type RouteImportWorkerRequest,
  type RouteImportWorkerResponse,
} from './routeImport/workerClient';
