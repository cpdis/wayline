import { useMemo, useState } from 'react';
import { Download, ExternalLink, Share2, Watch, X } from 'lucide-react';
import type { DistanceUnit, MapComment, RouteMeta, RouteSegment } from '../types/route';
import { formatDistance, formatElevation } from '../lib/geo';
import {
  canNativeShareRouteFile,
  downloadRouteFile,
  GARMIN_CONNECT_IMPORT_URL,
  shareRouteFile,
  slugifyFilename,
  type ExportFormat,
} from '../lib/gpx';

interface ExportModalProps {
  open: boolean;
  onClose: () => void;
  meta: RouteMeta;
  segments: RouteSegment[];
  comments: MapComment[];
  unit: DistanceUnit;
  onExported: (message: string) => void;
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
  const [format, setFormat] = useState<ExportFormat>('gpx');
  const [includeTurnCues, setIncludeTurnCues] = useState(true);
  const [includeCommentPins, setIncludeCommentPins] = useState(true);
  const [isSharing, setIsSharing] = useState(false);

  const canShare = useMemo(() => canNativeShareRouteFile(format), [format]);

  if (!open) return null;

  const totalDist = segments.reduce((acc, s) => acc + s.distanceMeters, 0);
  const totalAscent = segments.reduce(
    (acc, s) => acc + (s.elevationPending ? 0 : s.ascentMeters),
    0
  );
  const totalPts = segments.reduce((acc, s) => acc + s.coords.length, 0);
  const cueCount = segments.reduce((acc, s) => acc + s.maneuvers.length, 0);
  const openComments = comments.filter((c) => !c.resolved).length;
  const filename = `${slugifyFilename(meta.title)}.${format}`;

  const payload = {
    meta,
    segments,
    comments,
    includeTurnCues,
    includeCommentPins,
  };

  const handleDownload = () => {
    const savedName = downloadRouteFile(payload, format);
    onExported(`Downloaded ${savedName}`);
    onClose();
  };

  const handleShareToGarmin = async () => {
    setIsSharing(true);
    try {
      const res = await shareRouteFile(payload, format);
      if (res.status === 'shared') {
        onExported(`Shared ${res.filename}`);
        onClose();
      } else if (res.status === 'unsupported') {
        const savedName = downloadRouteFile(payload, format);
        onExported(`Downloaded ${savedName}`);
        onClose();
      }
    } finally {
      setIsSharing(false);
    }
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
          <div
            className="info-box"
            style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}
          >
            <div>
              <div style={{ fontWeight: 600, color: 'var(--ink-950)', marginBottom: 2 }}>
                {meta.title}
              </div>
              <div className="mono" style={{ fontSize: 12 }}>
                {formatDistance(totalDist, unit)} · ↗ {formatElevation(totalAscent, unit)} ·{' '}
                {totalPts.toLocaleString()} pts
              </div>
            </div>
            <span className="status-pill ok" style={{ alignSelf: 'center' }}>
              {format === 'tcx' ? 'TCX + CoursePoints' : 'GPX 1.1 + Elevation'}
            </span>
          </div>

          {/* Format selector: GPX vs Garmin TCX */}
          <div className="field-group">
            <div className="field-label">
              <span>File Format</span>
              <span className="field-hint">
                {format === 'tcx'
                  ? 'Native Garmin CoursePoint watch alerts'
                  : 'Universal (Garmin, Wahoo, COROS, Suunto)'}
              </span>
            </div>
            <div
              className="segmented"
              role="radiogroup"
              aria-label="Export format"
              style={{ width: '100%' }}
            >
              <button
                id="format-gpx-btn"
                type="button"
                role="radio"
                aria-checked={format === 'gpx'}
                className={`seg-item ${format === 'gpx' ? 'active' : ''}`}
                style={{ flex: 1, justifyContent: 'center' }}
                onClick={() => setFormat('gpx')}
              >
                GPX 1.1
              </button>
              <button
                id="format-tcx-btn"
                type="button"
                role="radio"
                aria-checked={format === 'tcx'}
                className={`seg-item ${format === 'tcx' ? 'active' : ''}`}
                style={{ flex: 1, justifyContent: 'center' }}
                onClick={() => setFormat('tcx')}
              >
                TCX (Garmin Alerts)
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label className="checkbox-row">
              <div>
                <div style={{ fontWeight: 500 }}>Embed turn-by-turn cues</div>
                <div className="field-hint">
                  Includes {cueCount} navigation prompts as{' '}
                  {format === 'tcx' ? 'TCX CoursePoints' : 'GPX waypoints'}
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
                  Exports {openComments} active comment {openComments === 1 ? 'pin' : 'pins'} as{' '}
                  {format === 'tcx'
                    ? 'typed watch alerts (Water, Food, Caution)'
                    : 'course notes (e.g., water stops)'}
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
              <span>Send to Garmin Watch</span>
            </div>
            {canShare ? (
              <>
                Tap <strong>Send to Garmin</strong> below, pick <strong>Garmin Connect</strong> in
                the share sheet, then tap <strong>Save → Send to Device</strong>.
              </>
            ) : (
              <>
                Download <code>{filename}</code> and drop it into{' '}
                <strong>Garmin Connect Import</strong> — your watch syncs automatically on next
                Bluetooth/Wi-Fi sync.
              </>
            )}
          </div>
        </div>

        <div
          className="modal-footer"
          style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}
        >
          {canShare ? (
            <button
              id="confirm-download-gpx-btn"
              type="button"
              className="hud-btn"
              onClick={handleDownload}
              disabled={segments.length === 0}
            >
              <Download size={14.5} />
              <span>Save {format.toUpperCase()}</span>
            </button>
          ) : (
            <a
              href={GARMIN_CONNECT_IMPORT_URL}
              target="_blank"
              rel="noreferrer"
              className="hud-btn"
              style={{ textDecoration: 'none' }}
            >
              <ExternalLink size={14} />
              <span>Garmin Connect</span>
            </a>
          )}

          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="hud-btn" onClick={onClose}>
              Cancel
            </button>

            {canShare ? (
              <button
                id="share-to-garmin-btn"
                type="button"
                className="hud-btn primary"
                onClick={handleShareToGarmin}
                disabled={segments.length === 0 || isSharing}
              >
                <Share2 size={14.5} />
                <span>Send to Garmin</span>
              </button>
            ) : (
              <button
                id="confirm-download-gpx-btn"
                type="button"
                className="hud-btn primary"
                onClick={handleDownload}
                disabled={segments.length === 0}
              >
                <Download size={14.5} />
                <span>Download {format.toUpperCase()}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
