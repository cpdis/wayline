import type { HeatmapWorkerRequest } from '../heatmapImport.worker';
import {
  runImport,
  type ImportEvent,
  type ImportOptions,
  type ImportProgress,
  type ImportSource,
} from './importPipeline';

export interface ImportHandle {
  cancel(): void;
  /** Resolves after the `done` event has been delivered. Never rejects. */
  finished: Promise<void>;
}

/**
 * Starts an import in a module Web Worker, falling back to the calling thread (yielding between
 * files) where `Worker` is unavailable or the worker fails to start. Events arrive in order and
 * always end with `done`.
 */
export function startHeatmapImport(
  sources: ImportSource[],
  options: ImportOptions,
  onEvent: (event: ImportEvent) => void
): ImportHandle {
  const controller = new AbortController();
  const inThread = (): Promise<void> =>
    runImport(sources, { ...options, cooperative: true }, onEvent, controller.signal);

  if (typeof Worker === 'undefined') {
    return { cancel: () => controller.abort(), finished: inThread() };
  }

  let worker: Worker;
  try {
    worker = new Worker(new URL('../heatmapImport.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return { cancel: () => controller.abort(), finished: inThread() };
  }

  let started = false;
  let settled = false;
  let lastProgress: ImportProgress = {
    filesTotal: 0,
    filesDone: 0,
    tracks: 0,
    bySport: { run: 0, bike: 0, other: 0 },
    skippedNoGps: 0,
    duplicates: 0,
    hidden: 0,
    ignored: 0,
    errors: 0,
    current: '',
  };
  const finished = new Promise<void>((resolve) => {
    const settle = () => {
      if (settled) return;
      settled = true;
      worker.terminate();
      resolve();
    };
    worker.onmessage = (ev: MessageEvent<ImportEvent>) => {
      started = true;
      if (ev.data.type === 'progress') lastProgress = ev.data.progress;
      onEvent(ev.data);
      if (ev.data.type === 'done') settle();
    };
    worker.onerror = (ev) => {
      ev.preventDefault?.();
      if (settled) return;
      if (!started) {
        // The worker never ran (blocked by CSP, failed to load): do the work here instead.
        settled = true;
        worker.terminate();
        void inThread().then(resolve);
        return;
      }
      // It died part-way. Tracks already delivered stand; say so and finish.
      onEvent({ type: 'error', name: 'import', message: 'The import stopped unexpectedly.' });
      onEvent({
        type: 'done',
        progress: { ...lastProgress, errors: lastProgress.errors + 1, current: '' },
        cancelled: false,
        stopped: 'The import stopped unexpectedly. What was read so far has been kept.',
      });
      settle();
    };
  });
  const request: HeatmapWorkerRequest = { type: 'start', sources, options };
  worker.postMessage(request);

  return {
    cancel: () => {
      controller.abort();
      if (!settled) worker.postMessage({ type: 'cancel' } satisfies HeatmapWorkerRequest);
    },
    finished,
  };
}
