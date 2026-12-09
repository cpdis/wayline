import type { ImportSource } from './importPipeline';

/** More than this many files in one drop or folder is almost certainly the wrong folder. */
export const MAX_DROPPED_FILES = 20_000;

export const HEATMAP_FILE_ACCEPT = '.zip,.gpx,.tcx,.fit,.gz,application/zip,application/gpx+xml';

interface EntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath?: string;
  file?: (ok: (file: File) => void, fail: (err: unknown) => void) => void;
  createReader?: () => { readEntries: (ok: (entries: EntryLike[]) => void, fail: (err: unknown) => void) => void };
}

function readAll(dir: EntryLike): Promise<EntryLike[]> {
  return new Promise((resolve) => {
    const reader = dir.createReader?.();
    if (!reader) return resolve([]);
    const all: EntryLike[] = [];
    // readEntries hands back a batch at a time (100 in Chromium) until it returns none.
    const next = (): void => {
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) return resolve(all);
          all.push(...batch);
          next();
        },
        () => resolve(all)
      );
    };
    next();
  });
}

async function walk(entry: EntryLike, out: ImportSource[]): Promise<void> {
  if (out.length >= MAX_DROPPED_FILES) return;
  if (entry.isFile && entry.file) {
    const file = await new Promise<File | null>((resolve) => entry.file!(resolve, () => resolve(null)));
    if (file) out.push({ name: (entry.fullPath ?? file.name).replace(/^\/+/, ''), blob: file });
    return;
  }
  if (entry.isDirectory) {
    for (const child of await readAll(entry)) {
      if (out.length >= MAX_DROPPED_FILES) return;
      await walk(child, out);
    }
  }
}

/**
 * Everything in a drop: files, and the contents of dropped folders (recursively). The entries
 * must be taken from the DataTransfer synchronously, inside the drop handler; reading them is
 * asynchronous.
 */
export function sourcesFromDrop(dataTransfer: DataTransfer | null): Promise<ImportSource[]> {
  if (!dataTransfer) return Promise.resolve([]);
  const entries: EntryLike[] = [];
  const plain: File[] = [];
  for (const item of Array.from(dataTransfer.items ?? [])) {
    if (item.kind !== 'file') continue;
    const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => EntryLike | null }).webkitGetAsEntry?.();
    if (entry) {
      entries.push(entry);
    } else {
      const file = item.getAsFile();
      if (file) plain.push(file);
    }
  }
  if (entries.length === 0 && plain.length === 0) plain.push(...Array.from(dataTransfer.files ?? []));
  return (async () => {
    const out: ImportSource[] = plain.map((file) => ({ name: file.name, blob: file }));
    for (const entry of entries) await walk(entry, out);
    return out;
  })();
}

/** Files from an `<input type="file">`, with folder-relative names when a folder was chosen. */
export function sourcesFromFileList(files: FileList | null): ImportSource[] {
  return Array.from(files ?? [])
    .slice(0, MAX_DROPPED_FILES)
    .map((file) => ({
      name: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
      blob: file,
    }));
}
