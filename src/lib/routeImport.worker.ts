/**
 * Web Worker entry for route import. Load with Vite's convention:
 *   new Worker(new URL('./routeImport.worker.ts', import.meta.url), { type: 'module' })
 * (see `importTrackFile` in ./routeImport/workerClient.ts).
 *
 * In:  RouteImportWorkerRequest  { id, buffer: ArrayBuffer, filename?, options? }
 * Out: RouteImportWorkerResponse { id, result: ParseTrackResult }
 */
import { parseTrack } from './routeImport/parse';
import type { ParseTrackResult } from './routeImport/types';
import type {
  RouteImportWorkerRequest,
  RouteImportWorkerResponse,
} from './routeImport/workerClient';

interface WorkerScope {
  onmessage: ((ev: MessageEvent<RouteImportWorkerRequest>) => void) | null;
  postMessage(message: RouteImportWorkerResponse): void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = (ev) => {
  const data = ev.data;
  const id = typeof data?.id === 'number' ? data.id : 0;
  const result: ParseTrackResult =
    data && data.buffer instanceof ArrayBuffer
      ? parseTrack(data.buffer, data.filename, data.options)
      : {
          ok: false,
          format: null,
          error: { code: 'malformed', message: 'Worker received no file data.' },
          warnings: [],
        };
  scope.postMessage({ id, result });
};
