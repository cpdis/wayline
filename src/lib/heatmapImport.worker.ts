/**
 * Web Worker entry for heatmap imports. Load with Vite's convention:
 *   new Worker(new URL('../heatmapImport.worker.ts', import.meta.url), { type: 'module' })
 * (see `startHeatmapImport` in ./heatmap/importClient.ts).
 *
 * In:  { type: 'start', sources, options } then optionally { type: 'cancel' }
 * Out: ImportEvent (progress, tracks, error, done)
 */
import {
  runImport,
  type ImportEvent,
  type ImportOptions,
  type ImportSource,
} from './heatmap/importPipeline';

export type HeatmapWorkerRequest =
  | { type: 'start'; sources: ImportSource[]; options: ImportOptions }
  | { type: 'cancel' };

interface WorkerScope {
  onmessage: ((ev: MessageEvent<HeatmapWorkerRequest>) => void) | null;
  postMessage(message: ImportEvent): void;
}

const scope = self as unknown as WorkerScope;
let controller: AbortController | null = null;

scope.onmessage = (ev) => {
  const data = ev.data;
  if (data?.type === 'cancel') {
    controller?.abort();
    return;
  }
  if (data?.type !== 'start' || controller || !Array.isArray(data.sources)) return;
  controller = new AbortController();
  void runImport(data.sources, data.options, (event) => scope.postMessage(event), controller.signal);
};
