import { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  Download,
  ExternalLink,
  Loader2,
  Send,
  Share2,
  Unlink,
  Watch,
  X,
} from 'lucide-react';
import type { DistanceUnit, MapComment, RouteMeta, RouteSegment } from '../types/route';
import { openUpgrade, useBilling } from '../lib/entitlements';
import { formatDistance, formatElevation } from '../lib/geo';
import {
  canNativeShareRouteFile,
  downloadRouteFile,
  GARMIN_CONNECT_IMPORT_URL,
  shareRouteFile,
  slugifyFilename,
  type ExportFormat,
} from '../lib/gpx';
import {
  buildGarminCoursePayload,
  defaultGarminActivityType,
  disconnectGarminAccount,
  fetchGarminStatus,
  GARMIN_ACTIVITY_OPTIONS,
  sendCourseToGarmin,
  startGarminConnect,
  type GarminActivityType,
  type GarminStatusResponse,
} from '../lib/garminCourse';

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

  // Garmin Connect Courses API state (ExportModal mounts only while open)
  const [garminStatus, setGarminStatus] = useState<GarminStatusResponse | null>(null);
  const [garminSending, setGarminSending] = useState(false);
  const [garminDisconnecting, setGarminDisconnecting] = useState(false);
  const [garminError, setGarminError] = useState<string | null>(null);
  const [garminSent, setGarminSent] = useState<{
    courseName: string;
    garminUrl: string;
  } | null>(null);
  const [selectedActivityType, setSelectedActivityType] = useState<GarminActivityType | null>(null);

  const garminLoading = garminStatus === null;
  const { isPro, billingAvailable } = useBilling();
  const garminActivityType = selectedActivityType ?? defaultGarminActivityType(meta);
  const canShare = useMemo(() => canNativeShareRouteFile(format), [format]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    fetchGarminStatus().then((status) => {
      if (!cancelled) setGarminStatus(status);
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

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

  const handleConnectGarmin = () => {
    void startGarminConnect();
  };

  const handleSendToGarminApi = async () => {
    if (segments.length === 0 || garminSending) return;
    setGarminSending(true);
    setGarminError(null);
    setGarminSent(null);
    try {
      const roomUrl = typeof window !== 'undefined' ? window.location.href : undefined;
      const coursePayload = buildGarminCoursePayload({
        meta,
        segments,
        comments,
        includeCommentPins,
        activityType: garminActivityType,
        roomUrl,
      });
      const res = await sendCourseToGarmin(coursePayload);
      if (res.ok) {
        setGarminSent({ courseName: res.courseName, garminUrl: res.garminUrl });
        setGarminStatus((prev) =>
          prev ? { ...prev, connected: true, hasCourseImport: true } : prev
        );
        onExported(`Sent "${res.courseName}" to Garmin Connect`);
      } else {
        setGarminError(res.error);
        if (res.code === 'REAUTH_REQUIRED') {
          setGarminStatus((prev) =>
            prev
              ? { ...prev, connected: false, hasCourseImport: false, syncedToAccount: false }
              : prev
          );
        } else if (res.code === 'PERMISSION_REQUIRED') {
          setGarminStatus((prev) =>
            prev ? { ...prev, connected: true, hasCourseImport: false } : prev
          );
        }
      }
    } catch (err) {
      setGarminError(err instanceof Error ? err.message : 'Unable to prepare Garmin course.');
    } finally {
      setGarminSending(false);
    }
  };

  const handleDisconnectGarmin = async () => {
    if (garminDisconnecting) return;
    setGarminDisconnecting(true);
    setGarminError(null);
    setGarminSent(null);
    try {
      await disconnectGarminAccount();
      setGarminStatus((prev) =>
        prev ? { ...prev, connected: false, hasCourseImport: false, syncedToAccount: false } : prev
      );
      onExported('Disconnected Garmin Connect');
    } finally {
      setGarminDisconnecting(false);
    }
  };

  const showGarminDirect = garminLoading || Boolean(garminStatus?.configured);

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

          {/* Direct Garmin Connect Courses API integration */}
          {showGarminDirect && (
            <div
              className="info-box"
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
                borderColor: garminStatus?.connected
                  ? 'color-mix(in srgb, var(--accent) 32%, var(--border-hairline))'
                  : 'var(--border-hairline)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexWrap: 'wrap',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    fontWeight: 600,
                    color: 'var(--ink-950)',
                  }}
                >
                  <Watch size={15} />
                  <span>Garmin Connect Direct Sync</span>
                </div>

                {garminLoading ? (
                  <span className="status-pill muted">Checking…</span>
                ) : garminStatus?.connected ? (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <span
                      className={`status-pill ${garminStatus.hasCourseImport ? 'ok' : 'warn'}`}
                    >
                      {garminStatus.hasCourseImport ? 'Connected' : 'Permission off'}
                    </span>
                    <button
                      type="button"
                      className="hud-btn"
                      onClick={handleDisconnectGarmin}
                      disabled={garminDisconnecting}
                      style={{ height: 26, padding: '0 8px', fontSize: 11.5 }}
                      title="Disconnect Garmin Connect and revoke access"
                    >
                      <Unlink size={12} />
                      <span>{garminDisconnecting ? 'Disconnecting…' : 'Disconnect'}</span>
                    </button>
                  </div>
                ) : (
                  <span className="status-pill muted">1-Click Watch Sync</span>
                )}
              </div>

              {!garminLoading && garminStatus?.connected ? (
                <>
                  {!garminStatus.hasCourseImport && (
                    <div
                      style={{
                        fontSize: 12,
                        color: 'var(--warning)',
                        lineHeight: 1.45,
                      }}
                    >
                      Course Import permission is turned off in Garmin Connect. Enable it in{' '}
                      <a
                        href="https://connect.garmin.com/modern/settings/accountInformation"
                        target="_blank"
                        rel="noreferrer"
                        style={{ color: 'inherit', textDecoration: 'underline' }}
                      >
                        Garmin Account Settings
                      </a>{' '}
                      or disconnect and reconnect.
                    </div>
                  )}

                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      flexWrap: 'wrap',
                    }}
                  >
                    <label
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 8,
                        fontSize: 12.5,
                        color: 'var(--ink-600)',
                      }}
                    >
                      <span>Activity:</span>
                      <span
                        style={{
                          position: 'relative',
                          display: 'inline-flex',
                          alignItems: 'center',
                        }}
                      >
                        <select
                          aria-label="Garmin activity type"
                          value={garminActivityType}
                          onChange={(e) =>
                            setSelectedActivityType(e.target.value as GarminActivityType)
                          }
                          style={{
                            appearance: 'none',
                            WebkitAppearance: 'none',
                            height: 32,
                            padding: '0 30px 0 10px',
                            borderRadius: 8,
                            border: '1px solid var(--border-hairline)',
                            background: 'var(--surface-solid)',
                            color: 'var(--ink-950)',
                            fontSize: 12.5,
                            fontWeight: 500,
                            cursor: 'pointer',
                          }}
                        >
                          {GARMIN_ACTIVITY_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                        <ChevronDown
                          size={14}
                          aria-hidden="true"
                          style={{
                            position: 'absolute',
                            right: 9,
                            pointerEvents: 'none',
                            color: 'var(--ink-500)',
                          }}
                        />
                      </span>
                    </label>

                    <button
                      id="garmin-direct-send-btn"
                      type="button"
                      className="hud-btn primary"
                      onClick={handleSendToGarminApi}
                      disabled={segments.length === 0 || garminSending}
                    >
                      {garminSending ? (
                        <>
                          <Loader2 size={14.5} className="spin-icon" />
                          <span>Sending…</span>
                        </>
                      ) : (
                        <>
                          <Send size={14} />
                          <span>Send to Garmin</span>
                        </>
                      )}
                    </button>
                  </div>

                  {garminStatus.syncedToAccount && (
                    <div style={{ fontSize: 11.5, color: 'var(--ink-600)' }}>
                      Synced to your account — works on all your devices
                    </div>
                  )}

                  <div style={{ fontSize: 11.5, color: 'var(--ink-500)' }}>
                    Pushes directly to Garmin Connect and syncs to your watch automatically.
                    Garmin calculates turn prompts natively; unresolved map comments are included as
                    course points when checked below.
                  </div>
                </>
              ) : !garminLoading ? (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ flex: '1 1 200px', fontSize: 12.5 }}>
                    Link Garmin Connect once to push routes straight to your watch with a single
                    click.
                  </div>
                  <button
                    id="garmin-connect-btn"
                    type="button"
                    className="hud-btn primary"
                    onClick={handleConnectGarmin}
                  >
                    <Watch size={14.5} />
                    <span>Connect Garmin</span>
                  </button>
                </div>
              ) : null}

              {!garminLoading && !isPro && billingAvailable && !garminStatus?.syncedToAccount && (
                <div style={{ fontSize: 11.5, color: 'var(--ink-500)' }}>
                  Wayline Pro keeps Garmin connected on all your devices.{' '}
                  <button
                    type="button"
                    onClick={() => openUpgrade('garmin-sync')}
                    style={{
                      padding: 0,
                      border: 0,
                      background: 'none',
                      color: 'var(--accent)',
                      font: 'inherit',
                      cursor: 'pointer',
                      textDecoration: 'underline',
                    }}
                  >
                    Learn more
                  </button>
                </div>
              )}

              {garminError && (
                <div
                  role="alert"
                  style={{
                    padding: '8px 10px',
                    borderRadius: 8,
                    background: 'var(--warning-soft)',
                    color: 'var(--warning)',
                    fontSize: 12,
                    lineHeight: 1.45,
                  }}
                >
                  {garminError}
                </div>
              )}

              {garminSent && (
                <div
                  role="status"
                  style={{
                    padding: '9px 11px',
                    borderRadius: 8,
                    background: 'var(--success-soft)',
                    color: 'var(--success)',
                    fontSize: 12.5,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                    <CheckCircle2 size={15} />
                    <span>Sent “{garminSent.courseName}” to Garmin Connect</span>
                  </div>
                  <a
                    href={garminSent.garminUrl}
                    target="_blank"
                    rel="noreferrer"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      color: 'inherit',
                      fontWeight: 600,
                      textDecoration: 'underline',
                    }}
                  >
                    <span>Open in Garmin</span>
                    <ExternalLink size={12.5} />
                  </a>
                </div>
              )}
            </div>
          )}

          {/* Format selector: GPX vs Garmin TCX */}
          <div className="field-group">
            <div className="field-label">
              <span>Or Export File</span>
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
                <div style={{ fontWeight: 500 }}>Embed turn-by-turn cues (GPX/TCX)</div>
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
                  typed watch alerts (Water, Food, Caution, Info)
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

          {!showGarminDirect && (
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
                <span>Manual Garmin Import</span>
              </div>
              {canShare ? (
                <>
                  Tap <strong>Share File</strong> below, pick <strong>Garmin Connect</strong> in the
                  share sheet, then tap <strong>Save → Send to Device</strong>.
                </>
              ) : (
                <>
                  Download <code>{filename}</code> and drop it into{' '}
                  <strong>Garmin Connect Import</strong> — your watch syncs automatically on next
                  Bluetooth/Wi-Fi sync.
                </>
              )}
            </div>
          )}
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
              Close
            </button>

            {canShare ? (
              <button
                id="share-to-garmin-btn"
                type="button"
                className={garminStatus?.connected ? 'hud-btn' : 'hud-btn primary'}
                onClick={handleShareToGarmin}
                disabled={segments.length === 0 || isSharing}
              >
                <Share2 size={14.5} />
                <span>Share {format.toUpperCase()}</span>
              </button>
            ) : (
              <button
                id="confirm-download-gpx-btn"
                type="button"
                className={garminStatus?.connected ? 'hud-btn' : 'hud-btn primary'}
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
