import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type * as maplibregl from 'maplibre-gl';
import {
  AlertTriangle,
  Crosshair,
  FileUp,
  GitBranch,
  Link2,
  Lock,
  MapPin,
  Shuffle,
  X,
} from 'lucide-react';
import type { ApiKeysConfig, DistanceUnit, RouteSegment, Sport } from '../types/route';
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
  connectorGapMeters,
  shouldOfferReverse,
  SNAP_GAP_METERS,
  type ConnectorChoice,
  type LngLat,
} from '../lib/appendImport';
import {
  closestRouteSpot,
  isLoopTrack,
  lineMeters,
  orientTrack,
  planAtSpot,
  planBeforeRoute,
  planFromStart,
  planAfterRoute,
  seedConnectPlan,
  toWaypoints,
  type FileEntry,
  type InsertPlan,
  type JoinPlace,
  type TrackBody,
} from '../lib/connectImport';
import { getAccessToken, openUpgrade, useEntitlements } from '../lib/entitlements';
import { searchPlaces, type PlaceResult } from '../lib/geocodeClient';
import { pointVerb } from '../lib/pointer';
import { useRoomActions, useRoomDocument } from '../sync/RoomContext';

/**
 * Where the imported track goes: a new variant (or Main in an empty room), joined to the active
 * route, or a new variant that starts somewhere else and runs to the file first.
 */
export type ImportDestination = 'variant' | 'connect' | 'new-start';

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
  /** The active route's legs as drawn, to find where it passes closest to the file. */
  routeSegments: RouteSegment[];
  getMap: () => maplibregl.Map | null;
  /** True while the dialog is hidden and waiting for a tap on the map. */
  onPickingChange: (picking: boolean) => void;
  /** Shows (or clears with null) the original track as a ghost line and frames it. */
  onPreview: (ghost: [number, number][] | null) => void;
  onImported: (info: ImportDoneInfo) => void;
  onClose: () => void;
  onNotify: (message: string) => void;
}

const SPORT_LABEL: Record<Sport, string> = { run: 'running', bike: 'cycling' };

const PLACE_LABEL: Record<JoinPlace, string> = {
  closest: 'Closest point',
  end: 'Its end',
  start: 'Its start',
};

type SearchState =
  | { kind: 'idle' }
  | { kind: 'searching' }
  | { kind: 'results'; places: PlaceResult[] }
  | { kind: 'message'; text: string };

type ParseState =
  | { kind: 'parsing' }
  | { kind: 'done'; result: ParseTrackResult }
  | { kind: 'failed'; message: string };

export function ImportRouteDialog({
  file,
  apiKeys,
  unit,
  getActiveSegmentKeys,
  routeSegments,
  getMap,
  onPickingChange,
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
  const [placeChoice, setPlaceChoice] = useState<JoinPlace | null>(null);
  const [entryChoice, setEntryChoice] = useState<FileEntry | null>(null);
  const [finishChoice, setFinishChoice] = useState<boolean | null>(null);
  const [start, setStart] = useState<(LngLat & { label: string }) | null>(null);
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<SearchState>({ kind: 'idle' });
  const searchAbortRef = useRef<AbortController | null>(null);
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

  const name = importVariantName(parsed?.track.name, file.name);
  const fileSport = parsed?.track.sport;
  const sportDiffers = Boolean(fileSport && fileSport !== meta.sport);
  const roomEmpty = mainWaypoints.length === 0 && variants.length === 0;
  // Default: switch automatically into an empty room, ask otherwise.
  const willSwitchSport = sportDiffers && (switchSport ?? roomEmpty);
  const usable = Boolean(parsed && trace && remix && trace.legs.length > 0 && remix.waypoints.length >= 2);

  const trackPoints = parsed?.track.points;
  const isLoop = useMemo(() => (trackPoints ? isLoopTrack(trackPoints) : false), [trackPoints]);

  // Joining the active route: only onto one that has points, and never for viewers.
  const routeStart = waypoints[0];
  const routeEnd = waypoints[waypoints.length - 1];
  const canConnect = role === 'edit' && !roomEmpty && routeStart !== undefined;
  const connecting = canConnect && destination === 'connect';
  const newStart = destination === 'new-start';
  const routeLabel = activeVariant ? `“${activeVariant.name}”` : 'Main';
  const canMeet = waypoints.length >= 2;
  const place: JoinPlace = canMeet ? (placeChoice ?? (isLoop ? 'closest' : 'end')) : 'end';

  /** The fixed spot the file is joined to; "Closest point" works its own out below. */
  const target: LngLat | null | undefined = newStart
    ? start
    : !connecting || place === 'closest'
      ? null
      : place === 'end'
        ? routeEnd
        : routeStart;
  const entry: FileEntry = entryChoice ?? (isLoop ? 'nearest' : 'start');
  // A one-way file put before the route always runs to its own end.
  const offerEntry = (newStart || place === 'end') || (place === 'start' && isLoop);
  const fileStart = trackPoints?.[0];
  const fileEnd = trackPoints?.[trackPoints.length - 1];
  // The file most likely runs the other way when its far end is the one nearby.
  const reverseHelps = Boolean(
    target && fileStart && fileEnd && !isLoop && entry === 'start' &&
      (connecting && place === 'start'
        ? shouldOfferReverse(target, fileEnd, fileStart)
        : shouldOfferReverse(target, fileStart, fileEnd))
  );
  const willReverse = reverseChoice ?? reverseHelps;
  const finishAtStart = finishChoice ?? isLoop;

  const targetLng = target?.lng;
  const targetLat = target?.lat;
  const joined = useMemo(() => {
    if (!trackPoints) return null;
    if (connecting && place === 'closest') {
      const run = orientTrack(trackPoints, { reverse: willReverse });
      const spot = closestRouteSpot(waypoints, routeSegments, run.points);
      if (!spot) return null;
      return { spot, at: spot as LngLat, track: isLoop ? orientTrack(trackPoints, { reverse: willReverse, near: spot }) : run };
    }
    if (targetLng === undefined || targetLat === undefined) return null;
    const at: LngLat = { lng: targetLng, lat: targetLat };
    const near = offerEntry && entry === 'nearest' ? at : null;
    return { spot: null, at, track: orientTrack(trackPoints, { reverse: willReverse, near }) };
  }, [trackPoints, connecting, place, willReverse, waypoints, routeSegments, isLoop, targetLng, targetLat, offerEntry, entry]);

  // Straight-line gaps either side of the file; a missing one is null.
  const gaps = useMemo(() => {
    if (!joined) return null;
    const first = joined.track.points[0];
    const last = joined.track.points[joined.track.points.length - 1];
    if (!first || !last) return null;
    const before = connecting && place === 'start';
    const comesBack = newStart ? finishAtStart : connecting && place !== 'end';
    return {
      to: before ? null : connectorGapMeters(joined.at, first),
      back: comesBack ? connectorGapMeters(joined.at, last) : null,
      file: lineMeters(joined.track.points),
      skipped: joined.track.skippedMeters,
    };
  }, [joined, connecting, place, newStart, finishAtStart]);
  const gapToRoute = Math.max(gaps?.to ?? 0, gaps?.back ?? 0);

  // Preview: draw the original as a ghost and frame it (free users see this too). With a new
  // start, straight lines show how it reaches the file.
  const preview = useMemo(() => {
    if (!remix || remix.ghost.length < 2) return null;
    if (!newStart || !joined) return remix.ghost;
    const at: [number, number] = [joined.at.lng, joined.at.lat];
    return [at, ...toRemixWaypoints(joined.track.points).ghost, ...(finishAtStart ? [at] : [])];
  }, [remix, newStart, joined, finishAtStart]);
  useEffect(() => {
    if (preview) onPreviewRef.current(preview);
  }, [preview]);

  // Tap-the-map pick mode: the dialog steps aside until a tap or Escape.
  const onPickingChangeRef = useRef(onPickingChange);
  useEffect(() => {
    onPickingChangeRef.current = onPickingChange;
  });
  useEffect(() => () => {
    onPickingChangeRef.current(false);
    searchAbortRef.current?.abort();
  }, []);
  useEffect(() => {
    onPickingChangeRef.current(picking);
    const map = picking ? getMap() : null;
    if (!map) return;
    const container = map.getContainer();
    container.classList.add('loop-picking');
    const onClick = (e: maplibregl.MapMouseEvent) => {
      setStart({ lng: e.lngLat.lng, lat: e.lngLat.lat, label: 'Picked on the map' });
      setSearch({ kind: 'idle' });
      setPicking(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPicking(false);
    };
    map.on('click', onClick);
    window.addEventListener('keydown', onKey);
    return () => {
      container.classList.remove('loop-picking');
      map.off('click', onClick);
      window.removeEventListener('keydown', onKey);
    };
  }, [picking, getMap]);

  const handleSearch = useCallback(async () => {
    const q = query.trim();
    if (q.length < 2) return;
    if (!isPro) {
      setUpgradeAsked(true);
      openUpgrade('route-import');
      return;
    }
    searchAbortRef.current?.abort();
    const ac = new AbortController();
    searchAbortRef.current = ac;
    setSearch({ kind: 'searching' });
    try {
      const outcome = await searchPlaces(q, fileStart ? { lng: fileStart.lng, lat: fileStart.lat } : null, { token: await getAccessToken(), signal: ac.signal });
      if (ac.signal.aborted) return;
      if (!outcome.ok) setSearch({ kind: 'message', text: outcome.message });
      else if (outcome.results.length === 0) {
        setSearch({ kind: 'message', text: 'Nothing found. Add the town, or pick the start on the map.' });
      } else {
        setSearch({ kind: 'results', places: outcome.results });
        setStart(outcome.results[0]!);
      }
    } catch {
      // Aborted: a newer search or a closed dialog.
    }
  }, [query, isPro, fileStart]);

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

      if (connecting || newStart) {
        if (!joined) return;
        let filled = true;
        let body: TrackBody;
        if (mode === 'exact') {
          const ac = new AbortController();
          const timer = window.setTimeout(() => ac.abort(), 10_000);
          const res = await fillMissingElevation(toExactTrace(joined.track.points), apiKeys, ac.signal);
          window.clearTimeout(timer);
          if (!mountedRef.current) return;
          filled = trace.hasElevation || res.filled;
          body = { kind: 'exact', trace: res.trace };
        } else {
          body = { kind: 'remix', keypoints: toRemixWaypoints(joined.track.points).waypoints };
        }
        const opts = {
          body,
          sport,
          defaultMode: meta.defaultMode,
          remixMode: remixRoutingMode(meta.defaultMode),
          connector,
        };
        const flat = filled ? '' : ' The elevation lookup failed, so it is flat.';

        if (newStart) {
          const plan = planFromStart(joined.at, finishAtStart, opts);
          // Exact geometry is cached before the points that use it are written.
          seedConnectPlan(plan, actions, getActiveSegmentKeys());
          commitImportedWaypoints(actions, toWaypoints(plan.points), name, asMain);
          if (asMain && (!meta.title.trim() || meta.title.trim() === 'Untitled Course')) actions.setTitle(name);
          onNotify(`Imported "${name}" from your new start.${flat}`);
        } else {
          let plan: InsertPlan | null = null;
          if (joined.spot) plan = planAtSpot(waypoints, routeSegments, joined.spot, opts);
          else if (place === 'start' && routeStart) plan = planBeforeRoute(routeStart, opts);
          else if (routeEnd) plan = planAfterRoute(routeEnd, opts);
          if (!plan) return;
          seedConnectPlan(plan, actions, getActiveSegmentKeys());
          if (plan.beforeId === null) actions.appendWaypoints(plan.points);
          else actions.insertWaypoints(plan.beforeId, plan.points, plan.nextMode);
          onNotify(`Connected "${name}" to ${routeLabel}.${flat}`);
        }
        onImported({ mode, destination, name, ghost: remix.ghost });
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

  if (picking) {
    return (
      <div className="status-banner-wrap loop-pick-banner">
        <div className="status-banner" role="status">
          <MapPin size={14} />
          <span>{pointVerb()} the map where the route should start</span>
          <button type="button" id="import-pick-cancel-btn" onClick={() => setPicking(false)}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  const km = (m: number) => formatDistance(m, unit);
  const segButton = (id: string, active: boolean, label: string, onClick: () => void) => (
    <button
      key={id}
      id={id}
      type="button"
      role="radio"
      aria-checked={active}
      className={`seg-item ${active ? 'active' : ''}`}
      style={{ flex: 1, justifyContent: 'center' }}
      onClick={onClick}
    >
      {label}
    </button>
  );
  const joinedTo = newStart ? 'your start' : place === 'closest' ? 'your route' : place === 'end' ? "your route's end" : "your route's start";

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

              <div className="import-group-head">Where to put it</div>
              <div className="import-modes" role="radiogroup" aria-label="Where to put it">
                <button
                  id="import-dest-variant-btn"
                  type="button"
                  role="radio"
                  aria-checked={!connecting && !newStart}
                  className={`import-mode-option ${!connecting && !newStart ? 'selected' : ''}`}
                  onClick={() => setDestination('variant')}
                >
                  <GitBranch size={16} />
                  <span className="import-mode-text">
                    <strong>{roomEmpty ? 'As it is' : 'As an alternative'}</strong>
                    <span className="field-hint">
                      {roomEmpty
                        ? "Becomes this room's main route."
                        : 'Shown next to your route, which stays as it is.'}
                    </span>
                  </span>
                </button>
                {canConnect && (
                  <button
                    id="import-dest-connect-btn"
                    type="button"
                    role="radio"
                    aria-checked={connecting}
                    className={`import-mode-option ${connecting ? 'selected' : ''}`}
                    onClick={() => setDestination('connect')}
                  >
                    <Link2 size={16} />
                    <span className="import-mode-text">
                      <strong>Connect it to {routeLabel}</strong>
                      <span className="field-hint">
                        Makes one longer route out of both. One undo removes it again.
                      </span>
                    </span>
                  </button>
                )}
                <button
                  id="import-dest-start-btn"
                  type="button"
                  role="radio"
                  aria-checked={newStart}
                  className={`import-mode-option ${newStart ? 'selected' : ''}`}
                  onClick={() => setDestination('new-start')}
                >
                  <MapPin size={16} />
                  <span className="import-mode-text">
                    <strong>Start from somewhere else</strong>
                    <span className="field-hint">
                      Runs from an address or a spot you pick to the file, then along it.
                      {roomEmpty ? '' : ' Added as an alternative.'}
                    </span>
                  </span>
                </button>
              </div>

              {(connecting || newStart) && (
                <div className="import-connect">
                  {newStart && (
                    <div className="import-connect-field">
                      <form
                        className="import-search-row"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleSearch();
                        }}
                      >
                        <input
                          id="import-start-input"
                          className="text-input"
                          type="text"
                          autoComplete="street-address"
                          placeholder="Address or place"
                          aria-label="Start address"
                          value={query}
                          onChange={(e) => setQuery(e.target.value)}
                        />
                        <button
                          id="import-start-search-btn"
                          type="submit"
                          className="hud-btn"
                          disabled={query.trim().length < 2 || search.kind === 'searching'}
                        >
                          {search.kind === 'searching' ? 'Searching…' : 'Search'}
                        </button>
                        <button
                          id="import-start-pick-btn"
                          type="button"
                          className="hud-btn"
                          onClick={() => setPicking(true)}
                        >
                          <MapPin size={13} />
                          <span>Map</span>
                        </button>
                      </form>
                      {search.kind === 'message' && (
                        <span className="field-hint" role="status">{search.text}</span>
                      )}
                      {search.kind === 'results' && (
                        <div className="import-places" role="radiogroup" aria-label="Search results">
                          {search.places.map((p) => {
                            const active = start?.lng === p.lng && start.lat === p.lat;
                            return (
                              <button
                                key={`${p.lng},${p.lat}`}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                className={`import-place ${active ? 'active' : ''}`}
                                onClick={() => setStart(p)}
                              >
                                {p.label}
                              </button>
                            );
                          })}
                        </div>
                      )}
                      <span className="field-hint import-search-credit">
                        Address search{' '}
                        <a href="https://www.geoapify.com/" target="_blank" rel="noopener">
                          Powered by Geoapify
                        </a>
                      </span>
                      {start && search.kind !== 'results' && (
                        <span className="field-hint" data-testid="import-start-label">
                          Start: {start.label}
                        </span>
                      )}
                    </div>
                  )}

                  {connecting && canMeet && (
                    <div className="import-connect-field">
                      <span className="field-hint">Join your route at</span>
                      <div className="segmented" role="radiogroup" aria-label="Join your route at">
                        {(['closest', 'end', 'start'] as const).map((p) =>
                          segButton(`import-place-${p}-btn`, place === p, PLACE_LABEL[p], () => setPlaceChoice(p))
                        )}
                      </div>
                    </div>
                  )}

                  {joined && offerEntry && (
                    <div className="import-connect-field">
                      <span className="field-hint">Join the file at</span>
                      <div className="segmented" role="radiogroup" aria-label="Join the file at">
                        {segButton('import-entry-nearest-btn', entry === 'nearest', 'Its nearest point', () => setEntryChoice('nearest'))}
                        {segButton('import-entry-start-btn', entry === 'start', 'Its own start', () => setEntryChoice('start'))}
                      </div>
                    </div>
                  )}

                  {joined && gapToRoute >= SNAP_GAP_METERS && (
                    <div className="import-connect-field">
                      <span className="field-hint">Fill the gap with</span>
                      <div className="segmented" role="radiogroup" aria-label="Fill the gap with">
                        {segButton('import-gap-route-btn', connector === 'route', 'Paths and roads', () => setConnector('route'))}
                        {segButton('import-gap-straight-btn', connector === 'straight', 'A straight line', () => setConnector('straight'))}
                      </div>
                    </div>
                  )}

                  {newStart && joined && (
                    <label className="checkbox-row" style={{ gap: 10 }}>
                      <span>Finish back at the start</span>
                      <input
                        id="import-finish-checkbox"
                        type="checkbox"
                        checked={finishAtStart}
                        onChange={(e) => setFinishChoice(e.target.checked)}
                      />
                    </label>
                  )}
                  {joined && (
                    <label className="checkbox-row" style={{ gap: 10 }}>
                      <span>
                        Run the file the other way round
                        {reverseHelps ? ' (its other end is closer)' : ''}
                      </span>
                      <input
                        id="import-reverse-checkbox"
                        type="checkbox"
                        checked={willReverse}
                        onChange={(e) => setReverseChoice(e.target.checked)}
                      />
                    </label>
                  )}

                  {gaps && (
                    <div className="field-hint" data-testid="import-gap">
                      {gapToRoute < SNAP_GAP_METERS
                        ? `The file comes within ${Math.max(1, Math.round(gapToRoute))} m of ${joinedTo}, so it joins straight on.`
                        : `${newStart ? 'About' : 'Adds about'} ${km((gaps.to ?? 0) + gaps.file + (gaps.back ?? 0))}: ${[
                            gaps.to === null ? null : `${km(gaps.to)} to reach the file`,
                            `${km(gaps.file)} on it`,
                            gaps.back === null
                              ? null
                              : `${km(gaps.back)} ${newStart || place === 'closest' ? 'back' : 'on to your route'}`,
                          ]
                            .filter(Boolean)
                            .join(', ')}. Gaps are measured in a straight line.`}
                      {gaps.skipped >= SNAP_GAP_METERS ? ` Leaves out the first ${km(gaps.skipped)} of the file.` : ''}
                      {connecting && place === 'closest'
                        ? ' You leave your route there, run the file, come back and carry on.'
                        : ''}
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
            disabled={!usable || busy || ((connecting || newStart) && !joined)}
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
                    : connecting
                      ? 'Connect to route'
                      : 'Import as variant'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
