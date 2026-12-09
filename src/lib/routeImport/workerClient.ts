import { parseTrack } from './parse';
import type { ParseTrackOptions, ParseTrackResult } from './types';

export interface RouteImportWorkerRequest {
  id: number;
  buffer: ArrayBuffer;
  filename?: string;
  options?: ParseTrackOptions;
}

export interface RouteImportWorkerResponse {
  id: number;
  result: ParseTrackResult;
}

/**
 * Parses a dropped/selected file in a module Web Worker (one short-lived worker per
 * call, terminated afterwards), falling back to in-thread parsing where `Worker` is
 * unavailable (tests, SSR) or the worker fails to start. Never rejects except on abort.
 */
export async function importTrackFile(
  file: Blob & { name?: string },
  options?: ParseTrackOptions & { signal?: AbortSignal }
): Promise<ParseTrackResult> {
  const { signal, ...parseOptions } = options ?? {};
  signal?.throwIfAborted();
  const buffer = await file.arrayBuffer();
  const filename = file.name;

  if (typeof Worker === 'undefined') return parseTrack(buffer, filename, parseOptions);

  let worker: Worker;
  try {
    worker = new Worker(new URL('../routeImport.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return parseTrack(buffer, filename, parseOptions);
  }

  return new Promise<ParseTrackResult>((resolve, reject) => {
    const finish = () => {
      worker.terminate();
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      finish();
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.onmessage = (ev: MessageEvent<RouteImportWorkerResponse>) => {
      finish();
      resolve(ev.data.result);
    };
    worker.onerror = () => {
      finish();
      // Worker failed to load (e.g. CSP); parse here instead. `buffer` was not transferred.
      resolve(parseTrack(buffer, filename, parseOptions));
    };
    const req: RouteImportWorkerRequest = { id: 1, buffer, filename, options: parseOptions };
    worker.postMessage(req);
  });
}
