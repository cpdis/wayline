import { useState } from 'react';
import { Download, ExternalLink, Watch, X } from 'lucide-react';
import type { DistanceUnit, MapComment, RouteMeta, RouteSegment } from '../types/route';
import { formatDistance, formatElevation } from '../lib/geo';
import { GARMIN_CONNECT_IMPORT_URL, gpxExportProvider, slugifyFilename } from '../lib/gpx';

interface ExportModalProps {
  open: boolean;
  onClose: () => void;
  meta: RouteMeta;
  segments: RouteSegment[];
  comments: MapComment[];
  unit: DistanceUnit;
  onExported: (filename: string) => void;
}

export function ExportModal({
  open,
  onClose,
  meta,
  segments,
  comments,
  unit,
  onExported,
}: ExportModalProps) {
  const [includeTurnCues, setIncludeTurnCues] = useState(true);
  const [includeCommentPins, setIncludeCommentPins] = useState(true);

  if (!open) return null;

  const totalDist = segments.reduce((acc, s) => acc + s.distanceMeters, 0);
  const totalAscent = segments.reduce((acc, s) => acc + s.ascentMeters, 0);
  const totalPts = segments.reduce((acc, s) => acc + s.coords.length, 0);
  const cueCount = segments.reduce((acc, s) => acc + s.maneuvers.length, 0);
  const openComments = comments.filter((c) => !c.resolved).length;
  const filename = `${slugifyFilename(meta.title)}.gpx`;

  const handleDownload = async () => {
    await gpxExportProvider.exportRoute({
      meta,
      segments,
      comments,
      includeTurnCues,
      includeCommentPins,
    });
    onExported(filename);
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label="Export Course to Watch"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2>Export Course to Watch</h2>
          <button
            type="button"
            className="hud-btn icon-only"
            onClick={onClose}
            aria-label="Close export modal"
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <div className="info-box" style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
            <div>
              <div style={{ fontWeight: 600, color: 'var(--ink-950)', marginBottom: 2 }}>
                {meta.title}
              </div>
              <div className="mono" style={{ fontSize: 12 }}>
                {formatDistance(totalDist, unit)} · ↗ {formatElevation(totalAscent, unit)} ·{' '}
                {totalPts.toLocaleString()} trackpoints
              </div>
            </div>
            <span className="status-pill ok" style={{ alignSelf: 'center' }}>
              GPX 1.1 + Elevation
            </span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label className="checkbox-row">
              <div>
                <div style={{ fontWeight: 500 }}>Embed turn-by-turn cues</div>
                <div className="field-hint">
                  Includes {cueCount} navigation prompts as GPX waypoints
                </div>
              </div>
              <input
                type="checkbox"
                checked={includeTurnCues}
                onChange={(e) => setIncludeTurnCues(e.target.checked)}
                style={{ width: 16, height: 16, accentColor: 'var(--accent)' }}
              />
            </label>

            <label className="checkbox-row">
              <div>
                <div style={{ fontWeight: 500 }}>Include unresolved map comments</div>
                <div className="field-hint">
                  Exports {openComments} active comment {openComments === 1 ? 'pin' : 'pins'} as
                  course notes (e.g., water stops)
                </div>
              </div>
              <input
                type="checkbox"
                checked={includeCommentPins}
                onChange={(e) => setIncludeCommentPins(e.target.checked)}
                style={{ width: 16, height: 16, accentColor: 'var(--accent)' }}
              />
            </label>
          </div>

          <div className="info-box">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                fontWeight: 600,
                color: 'var(--ink-950)',
                marginBottom: 4,
              }}
            >
              <Watch size={14.5} />
              <span>Garmin Connect Direct Sync</span>
            </div>
            Garmin&apos;s Personal API is read-only; pushing courses directly requires approval for
            Garmin&apos;s Courses API (Starter tier). Download <code>{filename}</code> below and
            drop it straight into Garmin Connect Import—your watch syncs automatically.
          </div>
        </div>

        <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
          <a
            href={GARMIN_CONNECT_IMPORT_URL}
            target="_blank"
            rel="noreferrer"
            className="hud-btn"
            style={{ textDecoration: 'none' }}
          >
            <ExternalLink size={14} />
            <span>Garmin Connect Import</span>
          </a>

          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="hud-btn" onClick={onClose}>
              Cancel
            </button>
            <button
              id="confirm-download-gpx-btn"
              type="button"
              className="hud-btn primary"
              onClick={handleDownload}
              disabled={segments.length === 0}
            >
              <Download size={14.5} />
              <span>Download GPX</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
