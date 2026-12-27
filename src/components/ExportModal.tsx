import { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  Download,
  ExternalLink,
  Loader2,
  Send,
  Share2,
  X,
} from 'lucide-react';
import type { MapComment, RouteMeta, RouteSegment } from '../types/route';
import {
  canNativeShareRouteFile,
  downloadRouteFile,
  GARMIN_CONNECT_IMPORT_URL,
  shareRouteFile,
  type ExportFormat,
} from '../lib/gpx';
import { GarminMark } from './BrandMarks';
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
  onExported: (message: string) => void;
}

export function ExportModal({
  open,
  onClose,
  meta,
  segments,
  comments,
  onExported,
}: ExportModalProps) {
  // GPX only: it works with every watch, bike computer and app, and Send to Garmin covers
  // Garmin's native turn alerts. (generateTcxString stays in lib/gpx.ts, unused by the UI.)
  const format: ExportFormat = 'gpx';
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
  const garminActivityType = selectedActivityType ?? defaultGarminActivityType(meta);
  const canShare = useMemo(() => canNativeShareRouteFile(format), []);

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

  const openComments = comments.filter((c) => !c.resolved).length;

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
      setGarminError(err instanceof Error ? err.message : 'Could not prepare the route for Garmin.');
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
  const garminReady = Boolean(garminStatus?.connected && garminStatus.hasCourseImport);
  const noRoute = segments.length === 0;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card export-card"
        role="dialog"
        aria-modal="true"
        aria-label="Export route"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2>Export route</h2>
          <button
            type="button"
            className="hud-btn icon-only"
            onClick={onClose}
            aria-label="Close export"
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body export-body">
          {/* 1. Garmin: straight to the watch. */}
          {showGarminDirect && (
            <div className="export-garmin">
              {garminLoading ? (
                <button type="button" className="hud-btn primary export-big-btn" disabled>
                  <Loader2 size={15} className="spin-icon" />
                  <span>Checking Garmin…</span>
                </button>
              ) : garminStatus?.connected ? (
                <>
                  <div className="export-garmin-row">
                    <label className="export-activity">
                      <span>Garmin activity</span>
                      <span className="export-select-wrap">
                        <select
                          aria-label="Garmin activity type"
                          value={garminActivityType}
                          onChange={(e) => setSelectedActivityType(e.target.value as GarminActivityType)}
                        >
                          {GARMIN_ACTIVITY_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                        <ChevronDown size={14} aria-hidden="true" />
                      </span>
                    </label>
                    <button
                      type="button"
                      className="export-text-btn"
                      onClick={handleDisconnectGarmin}
                      disabled={garminDisconnecting}
                      title="Disconnect Garmin Connect and revoke access"
                    >
                      {garminDisconnecting ? 'Disconnecting…' : 'Disconnect'}
                    </button>
                  </div>
                  <button
                    id="garmin-direct-send-btn"
                    type="button"
                    className="hud-btn primary export-big-btn"
                    onClick={handleSendToGarminApi}
                    disabled={noRoute || garminSending || !garminReady}
                  >
                    {garminSending ? <Loader2 size={15} className="spin-icon" /> : <Send size={15} />}
                    <span>{garminSending ? 'Sending…' : 'Send to Garmin'}</span>
                  </button>
                  {!garminStatus.hasCourseImport && (
                    <div className="export-note warn">
                      Course Import permission is off in Garmin Connect. Turn it on in{' '}
                      <a
                        href="https://connect.garmin.com/modern/settings/accountInformation"
                        target="_blank"
                        rel="noreferrer"
                      >
                        Garmin account settings
                      </a>
                      , or disconnect and connect again.
                    </div>
                  )}
                </>
              ) : (
                <>
                  <button
                    id="garmin-connect-btn"
                    aria-label="Connect Garmin"
                    type="button"
                    className="hud-btn primary export-big-btn"
                    onClick={handleConnectGarmin}
                  >
                    <span>Connect</span>
                    <GarminMark />
                  </button>
                </>
              )}

              {garminError && (
                <div role="alert" className="export-note warn">
                  {garminError}
                </div>
              )}

              {garminSent && (
                <div role="status" className="export-sent">
                  <CheckCircle2 size={15} />
                  <span>Sent. It reaches your watch at its next sync.</span>
                  <a href={garminSent.garminUrl} target="_blank" rel="noreferrer">
                    Open <ExternalLink size={12} />
                  </a>
                </div>
              )}
            </div>
          )}

          {/* 2. A file for any other device or app. */}
          <div className="export-download">
            {canShare ? (
              <>
                <button
                  id="share-to-garmin-btn"
                  type="button"
                  className={`hud-btn export-big-btn ${showGarminDirect ? '' : 'primary'}`}
                  onClick={handleShareToGarmin}
                  disabled={noRoute || isSharing}
                >
                  <Share2 size={15} />
                  <span>Share GPX file</span>
                </button>
                <button
                  id="confirm-download-gpx-btn"
                  type="button"
                  className="export-text-btn"
                  onClick={handleDownload}
                  disabled={noRoute}
                >
                  Save to Files
                </button>
              </>
            ) : (
              <button
                id="confirm-download-gpx-btn"
                type="button"
                className={`hud-btn export-big-btn ${showGarminDirect ? '' : 'primary'}`}
                onClick={handleDownload}
                disabled={noRoute}
              >
                <Download size={15} />
                <span>Download GPX</span>
              </button>
            )}
            {!showGarminDirect && !canShare && (
              <div className="export-note">
                For Garmin, open the file in{' '}
                <a href={GARMIN_CONNECT_IMPORT_URL} target="_blank" rel="noreferrer">
                  Garmin Connect
                </a>
                .
              </div>
            )}
          </div>

          {/* Options: apply to Garmin and the file alike. */}
          <div className="export-options">
            <button
              type="button"
              role="switch"
              aria-checked={includeTurnCues}
              className={`spice-toggle-row ${includeTurnCues ? 'on' : ''}`}
              onClick={() => setIncludeTurnCues((v) => !v)}
            >
              <div className="spice-toggle-copy">
                <div className="spice-toggle-title">Turn-by-turn cues</div>
              </div>
              <span className={`spice-switch ${includeTurnCues ? 'on' : ''}`} aria-hidden="true">
                <span className="spice-switch-thumb" />
              </span>
            </button>
            {openComments > 0 && (
              <button
                type="button"
                role="switch"
                aria-checked={includeCommentPins}
                className={`spice-toggle-row ${includeCommentPins ? 'on' : ''}`}
                onClick={() => setIncludeCommentPins((v) => !v)}
              >
                <div className="spice-toggle-copy">
                  <div className="spice-toggle-title">Comments as alerts</div>
                </div>
                <span className={`spice-switch ${includeCommentPins ? 'on' : ''}`} aria-hidden="true">
                  <span className="spice-switch-thumb" />
                </span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
