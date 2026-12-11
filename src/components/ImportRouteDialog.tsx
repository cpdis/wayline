import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRightToLine,
  Crosshair,
  FileUp,
  GitBranch,
  Lock,
  Shuffle,
  X,
} from 'lucide-react';
import type { ApiKeysConfig, DistanceUnit, Sport } from '../types/route';
import { formatDistance, formatElevation } from '../lib/geo';
import {
  importTrackFile,
  toExactTrace,
  toRemixWaypoints,
  type ParseTrackResult,
} from '../lib/routeImport';
import {
  buildExactImport,
  buildRemixWaypoints,
  commitImportedWaypoints,
  fillMissingElevation,
  importVariantName,
  remixRoutingMode,
  seedExactSegments,
  type ImportMode,
} from '../lib/importToRoom';
import {
  commitExactAppend,
  connectorGapMeters,
  planExactAppend,
  planRemixAppend,
  shouldOfferReverse,
  SNAP_GAP_METERS,
  type ConnectorChoice,
} from '../lib/appendImport';
import { openUpgrade, useEntitlements } from '../lib/entitlements';
import { useRoomActions, useRoomDocument } from '../sync/RoomContext';

/** Where the imported track goes: a new variant (or Main in an empty room), or onto the active route. */
export type ImportDestination = 'variant' | 'append';

export interface ImportDoneInfo {
  mode: ImportMode;
  destination: ImportDestination;
  name: string;
  /** Original geometry (simplified) for the dashed ghost overlay. */
  ghost: [number, number][];
}

interface ImportRouteDialogProps {
  file: File;
  apiKeys: ApiKeysConfig;
  unit: DistanceUnit;
  /** Segment keys the other variants are showing, so cache pruning keeps them. */
  getActiveSegmentKeys: () => string[];
  /** Shows (or clears with null) the original track as a ghost line and frames it. */
  onPreview: (ghost: [number, number][] | null) => void;
  onImported: (info: ImportDoneInfo) => void;
  onClose: () => void;
  onNotify: (message: string) => void;
}

const SPORT_LABEL: Record<Sport, string> = { run: 'running', bike: 'cycling' };

type ParseState =
  | { kind: 'parsing' }
  | { kind: 'done'; result: ParseTrackResult }
  | { kind: 'failed'; message: string };

export function ImportRouteDialog({
  file,
  apiKeys,
  unit,
  getActiveSegmentKeys,
  onPreview,
  onImported,
  onClose,
  onNotify,
}: ImportRouteDialogProps) {
  const { isPro } = useEntitlements();
  const { meta, mainWaypoints, variants, waypoints, activeVariant, role } = useRoomDocument();
  const actions = useRoomActions();

  const [parse, setParse] = useState<ParseState>({ kind: 'parsing' });
  const [mode, setMode] = useState<ImportMode>('remix');
  const [switchSport, setSwitchSport] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [upgradeAsked, setUpgradeAsked] = useState(false);
  const [destination, setDestination] = useState<ImportDestination>('variant');
  const [connector, setConnector] = useState<ConnectorChoice>('route');
  const [reverseChoice, setReverseChoice] = useState<boolean | null>(null);
  const mountedRef = useRef(true);
  const onPreviewRef = useRef(onPreview);

  useEffect(() => {
    onPreviewRef.current = onPreview;
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    importTrackFile(file, { signal: ac.signal }).then(
      (result) => setParse({ kind: 'done', result }),
      (err: unknown) => {
        if (ac.signal.aborted) return;
        setParse({
          kind: 'failed',
          message: err instanceof Error ? err.message : 'Could not read the file.',
        });
      }
    );
    return () => ac.abort();
  }, [file]);

  const parsed = parse.kind === 'done' && parse.result.ok ? parse.result : null;
  const remix = useMemo(() => (parsed ? toRemixWaypoints(parsed.track.points) : null), [parsed]);
  const trace = useMemo(() => (parsed ? toExactTrace(parsed.track.points) : null), [parsed]);

  // Preview: draw the original as a ghost and frame it (free users see this too).
  useEffect(() => {
    if (remix && remix.ghost.length >= 2) onPreviewRef.current(remix.ghost);
  }, [remix]);

  const name = importVariantName(parsed?.track.name, file.name);
  const fileSport = parsed?.track.sport;
  const sportDiffers = Boolean(fileSport && fileSport !== meta.sport);
  const roomEmpty = mainWaypoints.length === 0 && variants.length === 0;
  // Default: switch automatically into an empty room, ask otherwise.
  const willSwitchSport = sportDiffers && (switchSport ?? roomEmpty);
  const usable = Boolean(parsed && trace && remix && trace.legs.length > 0 && remix.waypoints.length >= 2);

  // "Add to the end of this route": only onto a route that has an end, and never for viewers.
  const routeEnd = waypoints.length > 0 ? waypoints[waypoints.length - 1] : undefined;
  const canAppend = role === 'edit' && !roomEmpty && routeEnd !== undefined;
  const appending = canAppend && destination === 'append';
  const routeLabel = activeVariant ? `“${activeVariant.name}”` : 'Main';
  const trackStart = trace?.anchors[0];
  const trackEnd = trace?.anchors[trace.anchors.length - 1];
  const offerReverse = Boolean(
    routeEnd && trackStart && trackEnd && shouldOfferReverse(routeEnd, trackStart, trackEnd)
  );
  // Default on when offered: the file most likely runs the other way.
  const willReverse = offerReverse && (reverseChoice ?? true);
  const joinPoint = willReverse ? trackEnd : trackStart;
  const gapMeters = routeEnd && joinPoint ? connectorGapMeters(routeEnd, joinPoint) : 0;
  const snapsToEnd = gapMeters < SNAP_GAP_METERS;

  const handleCancel = () => {
    onPreview(null);
    onClose();
  };

  const handleImport = async () => {
    if (!parsed || !trace || !remix || busy) return;
    if (!isPro) {
      setUpgradeAsked(true);
      openUpgrade('route-import');
      return;
    }
    setBusy(true);
    try {
      const sport: Sport = willSwitchSport && fileSport ? fileSport : meta.sport;
      if (sport !== meta.sport) actions.setSport(sport);
      const asMain = roomEmpty;

      if (appending && routeEnd) {
        if (mode === 'exact') {
          const ac = new AbortController();
          const timer = window.setTimeout(() => ac.abort(), 10_000);
          const { trace: withEle, filled } = await fillMissingElevation(trace, apiKeys, ac.signal);
          window.clearTimeout(timer);
          if (!mountedRef.current) return;
          const plan = planExactAppend({
            routeEnd,
            trace: withEle,
            reverse: willReverse,
            sport,
            defaultMode: meta.defaultMode,
            connector,
          });
          // Exact geometry is cached first, then every anchor is appended as one undo step.
          commitExactAppend(actions, plan, getActiveSegmentKeys());
          onNotify(
            !trace.hasElevation && !filled
              ? `Added "${name}" to the end of ${routeLabel} — elevation lookup failed, so it is flat.`
              : `Added "${name}" to the end of ${routeLabel} as an exact trace`
          );
        } else {
          const plan = planRemixAppend({
            routeEnd,
            keypoints: remix.waypoints,
            reverse: willReverse,
            remixMode: remixRoutingMode(meta.defaultMode),
            defaultMode: meta.defaultMode,
            connector,
          });
          actions.appendWaypoints(plan.points);
          onNotify(`Added "${name}" to the end of ${routeLabel} — routing ${plan.points.length} keypoints…`);
        }
        onImported({ mode, destination: 'append', name, ghost: remix.ghost });
        return;
      }

      if (mode === 'exact') {
        const ac = new AbortController();
        const timer = window.setTimeout(() => ac.abort(), 10_000);
        const { trace: withEle, filled } = await fillMissingElevation(trace, apiKeys, ac.signal);
        window.clearTimeout(timer);
        if (!mountedRef.current) return;
        const route = buildExactImport(withEle, sport);
        seedExactSegments(route, actions, getActiveSegmentKeys());
        commitImportedWaypoints(actions, route.waypoints, name, asMain);
        if (!trace.hasElevation && !filled) {
          onNotify(`Imported "${name}" — elevation lookup failed, so the profile is flat.`);
        } else {
          onNotify(`Imported "${name}" as an exact trace`);
        }
      } else {
        const remixWaypoints = buildRemixWaypoints(remix, remixRoutingMode(meta.defaultMode));
        commitImportedWaypoints(actions, remixWaypoints, name, asMain);
        onNotify(`Imported "${name}" — routing ${remixWaypoints.length} keypoints…`);
      }
      if (asMain && (!meta.title.trim() || meta.title.trim() === 'Untitled Course')) {
        actions.setTitle(name);
      }
      onImported({ mode, destination: 'variant', name, ghost: remix.ghost });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const failure =
    parse.kind === 'failed'
      ? parse.message
      : parse.kind === 'done' && !parse.result.ok
        ? parse.result.error.message
        : parsed && !usable
          ? 'This file has too few positions to make a route.'
          : null;
  const warnings = parse.kind === 'done' ? parse.result.warnings : [];

  return (
    <div className="modal-backdrop" onClick={handleCancel}>
      <div
        className="modal-card"
        style={{ maxWidth: 470 }}
        role="dialog"
        aria-modal="true"
        aria-label="Import route file"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <FileUp size={17} style={{ color: 'var(--accent)' }} />
            <h2>Import route</h2>
            {!isPro && <span className="status-pill muted">Pro</span>}
          </div>
          <button
            type="button"
            className="hud-btn icon-only"
            onClick={handleCancel}
            aria-label="Close import"
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body" style={{ gap: 14 }}>
          <div className="import-file-card">
            <div className="import-file-name" title={file.name}>
              {file.name}
            </div>
            {parse.kind === 'parsing' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <div className="spinner" style={{ width: 14, height: 14, borderWidth: 2 }} />
                <span className="field-hint">Reading file in your browser…</span>
              </div>
            )}
            {parsed && trace && (
              <div className="saved-route-meta mono" data-testid="import-stats">
                <span className="status-pill muted">{parsed.format.toUpperCase()}</span>
                <span data-testid="import-distance">
                  {formatDistance(trace.totalDistanceMeters, unit)}
                </span>
                <span>·</span>
                <span>{parsed.stats.sourcePointCount.toLocaleString()} points</span>
                <span>·</span>
                <span>
                  {trace.hasElevation
                    ? `↗ ${formatElevation(trace.totalAscentMeters, unit)}`
                    : 'No elevation in file'}
                </span>
              </div>
            )}
          </div>

          {failure && (
            <div className="info-box import-error" role="alert">
              <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
              <span>{failure}</span>
            </div>
          )}

          {parsed && usable && trace && remix && (
            <>
              {sportDiffers && fileSport && (
                <label className="checkbox-row" style={{ gap: 10 }}>
                  <span>
                    This file looks like {SPORT_LABEL[fileSport]}; the room is set to{' '}
                    {SPORT_LABEL[meta.sport]}. Switch the room to {SPORT_LABEL[fileSport]}?
                  </span>
                  <input
                    type="checkbox"
                    checked={willSwitchSport}
                    onChange={(e) => setSwitchSport(e.target.checked)}
                  />
                </label>
              )}

              <div className="import-group-head">How to bring it in</div>
              <div className="import-modes" role="radiogroup" aria-label="How to bring it in">
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === 'remix'}
                  className={`import-mode-option ${mode === 'remix' ? 'selected' : ''}`}
                  onClick={() => setMode('remix')}
                >
                  <Shuffle size={16} />
                  <span className="import-mode-text">
                    <strong>Make it editable</strong>
                    <span className="field-hint">
                      Redrawn through {remix.waypoints.length} points on real paths, so you can drag
                      and change it. It may differ a little from the file, which stays on the map as
                      a dashed line.
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === 'exact'}
                  className={`import-mode-option ${mode === 'exact' ? 'selected' : ''}`}
                  onClick={() => setMode('exact')}
                >
                  <Crosshair size={16} />
                  <span className="import-mode-text">
                    <strong>Keep the exact line</strong>
                    <span className="field-hint">
                      Uses the recorded line as it is, with no redrawing. Best for race courses and
                      routes you have to follow exactly.
                    </span>
                  </span>
                </button>
              </div>

              {canAppend ? (
                <>
                <div className="import-group-head">Where to put it</div>
                <div className="import-modes" role="radiogroup" aria-label="Where to put it">
                  <button
                    id="import-dest-variant-btn"
                    type="button"
                    role="radio"
                    aria-checked={!appending}
                    className={`import-mode-option ${!appending ? 'selected' : ''}`}
                    onClick={() => setDestination('variant')}
                  >
                    <GitBranch size={16} />
                    <span className="import-mode-text">
                      <strong>As an alternative</strong>
                      <span className="field-hint">Shown next to your route, which stays as it is.</span>
                    </span>
                  </button>
                  <button
                    id="import-dest-append-btn"
                    type="button"
                    role="radio"
                    aria-checked={appending}
                    className={`import-mode-option ${appending ? 'selected' : ''}`}
                    onClick={() => setDestination('append')}
                  >
                    <ArrowRightToLine size={16} />
                    <span className="import-mode-text">
                      <strong>Add to the end of this route</strong>
                      <span className="field-hint">
                        Joins it onto {routeLabel}, after the last point. One undo removes it again.
                      </span>
                    </span>
                  </button>
                </div>
                </>
              ) : (
                <div className="field-hint">
                  {roomEmpty
                    ? `“${name}” becomes this room's main route.`
                    : `“${name}” is added as an alternative; your current route stays as it is.`}
                </div>
              )}

              {appending && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {offerReverse && (
                    <label className="checkbox-row" style={{ gap: 10 }}>
                      <span>
                        The file ends nearer your route&apos;s end than it starts. Reverse it so it
                        continues from there?
                      </span>
                      <input
                        id="import-reverse-checkbox"
                        type="checkbox"
                        checked={willReverse}
                        onChange={(e) => setReverseChoice(e.target.checked)}
                      />
                    </label>
                  )}
                  {snapsToEnd ? (
                    <div className="field-hint" data-testid="import-gap">
                      Starts {Math.round(gapMeters)} m from your route&apos;s end, so it joins
                      straight on.
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <span className="field-hint" data-testid="import-gap">
                        {formatDistance(gapMeters, unit)} gap from your route&apos;s end to the
                        file&apos;s start:
                      </span>
                      <div
                        className="segmented"
                        role="radiogroup"
                        aria-label="Join the gap"
                        style={{ width: '100%' }}
                      >
                        <button
                          id="import-gap-route-btn"
                          type="button"
                          role="radio"
                          aria-checked={connector === 'route'}
                          className={`seg-item ${connector === 'route' ? 'active' : ''}`}
                          style={{ flex: 1, justifyContent: 'center' }}
                          onClick={() => setConnector('route')}
                        >
                          Route the gap
                        </button>
                        <button
                          id="import-gap-straight-btn"
                          type="button"
                          role="radio"
                          aria-checked={connector === 'straight'}
                          className={`seg-item ${connector === 'straight' ? 'active' : ''}`}
                          style={{ flex: 1, justifyContent: 'center' }}
                          onClick={() => setConnector('straight')}
                        >
                          Straight line
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {!isPro && (
                <div className="info-box" style={{ display: 'flex', gap: 8 }}>
                  <Lock size={14} style={{ flexShrink: 0, marginTop: 2, color: 'var(--accent)' }} />
                  <span>
                    {upgradeAsked
                      ? 'Importing routes is part of Wayline Pro. Upgrade, then import this file again.'
                      : 'Previewing is free. Adding imported routes to a room is part of Wayline Pro.'}
                  </span>
                </div>
              )}
            </>
          )}

          {warnings.length > 0 && (
            <ul className="import-warnings field-hint">
              {warnings.slice(0, 4).map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="hud-btn" onClick={handleCancel}>
            Cancel
          </button>
          <button
            id="import-route-confirm-btn"
            type="button"
            className="hud-btn primary"
            disabled={!usable || busy}
            onClick={() => void handleImport()}
          >
            {!isPro && <Lock size={13.5} />}
            <span>
              {busy
                ? 'Importing…'
                : !isPro
                  ? 'Upgrade to import'
                  : roomEmpty
                    ? 'Import route'
                    : appending
                      ? 'Add to route'
                      : 'Import as variant'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
