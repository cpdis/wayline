import { useEffect, useRef, useState } from 'react';
import { Upload } from 'lucide-react';

export const TRACK_FILE_ACCEPT = '.gpx,.tcx,.fit,application/gpx+xml,application/vnd.garmin.tcx+xml';

function hasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes('Files');
}

/**
 * Window-level drag-and-drop of a GPX/TCX/FIT file onto the workspace. The parser sniffs the
 * content, so any single dropped file is handed over and unknown types get a plain error.
 * Pass `enabled = false` (e.g. view-only rooms, or while a modal is open) to ignore drops.
 */
export function useTrackFileDrop(enabled: boolean, onFile: (file: File) => void): boolean {
  const [dragging, setDragging] = useState(false);
  const onFileRef = useRef(onFile);
  const depthRef = useRef(0);

  useEffect(() => {
    onFileRef.current = onFile;
  });

  useEffect(() => {
    if (!enabled) return;
    const onEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depthRef.current += 1;
      setDragging(true);
    };
    const onOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };
    const onLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depthRef.current = Math.max(0, depthRef.current - 1);
      if (depthRef.current === 0) setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depthRef.current = 0;
      setDragging(false);
      const file = e.dataTransfer?.files?.[0];
      if (file) onFileRef.current(file);
    };
    window.addEventListener('dragenter', onEnter);
    window.addEventListener('dragover', onOver);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onEnter);
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('drop', onDrop);
      depthRef.current = 0;
      setDragging(false);
    };
  }, [enabled]);

  return enabled && dragging;
}

export function TrackDropOverlay() {
  return (
    <div className="track-drop-overlay" aria-hidden="true">
      <div className="track-drop-card">
        <Upload size={20} style={{ color: 'var(--accent)' }} />
        <div>
          <div style={{ fontWeight: 650, color: 'var(--ink-950)' }}>Drop to import</div>
          <div className="field-hint">GPX, TCX or FIT — read in your browser, never uploaded</div>
        </div>
      </div>
    </div>
  );
}
