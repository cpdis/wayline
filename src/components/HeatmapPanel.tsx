import { useEffect, useRef, useState } from 'react';
import { Activity, AlertTriangle, FolderOpen, Lock, MapPin, Plus, Trash2, Upload, Users, Watch, X } from 'lucide-react';
import {
  MAX_PRIVACY_ZONES,
  MAX_ZONE_RADIUS_M,
  MIN_ZONE_RADIUS_M,
} from '../../shared/heatmap/privacy';
import { MAX_TRACKS_PER_USER, type HeatmapSport } from '../../shared/heatmap/track';
import { openUpgrade, type BillingState } from '../lib/entitlements';
import { HEATMAP_FILE_ACCEPT, sourcesFromDrop, sourcesFromFileList } from '../lib/heatmap/dropFiles';
import type { ImportSource } from '../lib/heatmap/importPipeline';
import {
  applyPrivacySettings,
  cancelImport,
  countTracks,
  deleteAllHeatmapData,
  discardPrivacyDraft,
  dismissImport,
  removeDraftZone,
  setDateRange,
  setDraftTrimEnds,
  setGarminSync,
  setHeatmapPanelOpen,
  setPlacingZone,
  setSharingInRoom,
  setShowCrew,
  setShowPersonal,
  setSportVisible,
  settingsDirty,
  startImport,
  tracksInRange,
  updateDraftZone,
  useHeatmap,
  type DateRange,
  type ImportState,
} from '../lib/heatmap/store';
import {
  connectStrava,
  disconnectStrava,
  dismissStravaNotice,
  loadStravaStatus,
  refreshStrava,
  setShowStrava,
  useStrava,
} from '../lib/strava/store';

interface HeatmapPanelProps {
  billing: BillingState;
  onRequestSignIn: () => void;
}

const SPORT_LABELS: Record<HeatmapSport, string> = { run: 'Runs', bike: 'Rides', other: 'Other' };
const RANGES: Array<{ id: DateRange; label: string }> = [
  { id: 'all', label: 'All time' },
  { id: '12m', label: '12 months' },
  { id: 'year', label: 'This year' },
];
const TRIM_CHOICES = [0, 200, 500, 1000];
const supportsFolderPicker =
  typeof HTMLInputElement !== 'undefined' && 'webkitdirectory' in HTMLInputElement.prototype;

const n = (value: number): string => value.toLocaleString('en-US');

function hasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes('Files');
}

function Switch({
  id,
  checked,
  disabled,
  onChange,
  label,
}: {
  id: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void;
  label: string;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`heatmap-switch ${checked ? 'on' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  );
}

function ImportStatus({ state }: { state: ImportState }) {
  const p = state.progress;
  const fraction = p.filesTotal > 0 ? Math.min(1, p.filesDone / p.filesTotal) : 0;
  const seconds = state.finishedAt === null ? 0 : Math.max(0, Math.round((state.finishedAt - state.startedAt) / 1000));
  const skipped: string[] = [];
  if (p.skippedNoGps > 0) skipped.push(`${n(p.skippedNoGps)} without GPS`);
  if (p.duplicates > 0) skipped.push(`${n(p.duplicates)} duplicates`);
  if (p.hidden > 0) skipped.push(`${n(p.hidden)} hidden by privacy zones or too short`);
  if (state.uploadFailed > 0) skipped.push(`${n(state.uploadFailed)} not saved`);
  if (p.errors > 0) skipped.push(`${n(p.errors)} unreadable`);

  return (
    <div className="heatmap-import-status" id="heatmap-import-status" data-phase={state.phase}>
      <div className="heatmap-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)}>
        <div style={{ width: `${state.running ? Math.max(3, fraction * 100) : 100}%` }} />
      </div>
      <div className="heatmap-import-line">
        <strong>
          {state.running
            ? state.phase === 'reading'
              ? `Reading ${n(p.filesDone)} of ${n(p.filesTotal)} files`
              : 'Saving the last tracks…'
            : state.cancelled
              ? 'Import cancelled'
              : 'Import finished'}
        </strong>
        <span>
          {n(state.uploaded)} saved{!state.running && ` in ${seconds}s`}
        </span>
      </div>
      {(p.bySport.run > 0 || p.bySport.bike > 0 || p.bySport.other > 0) && (
        <div className="field-hint">
          {n(p.bySport.run)} runs · {n(p.bySport.bike)} rides · {n(p.bySport.other)} other
          {skipped.length > 0 && ` · skipped: ${skipped.join(', ')}`}
        </div>
      )}
      {p.tracks === 0 && skipped.length > 0 && <div className="field-hint">Skipped: {skipped.join(', ')}</div>}
      {state.notice && (
        <div className="heatmap-note warn">
          <AlertTriangle size={13} />
          <span>{state.notice}</span>
        </div>
      )}
      {state.errors.length > 0 && (
        <details className="heatmap-errors">
          <summary>
            {n(p.errors)} {p.errors === 1 ? 'file' : 'files'} could not be read
          </summary>
          <ul>
            {state.errors.slice(0, 100).map((error, i) => (
              <li key={`${error.name}-${i}`}>
                <span>{error.name}</span> {error.message}
              </li>
            ))}
            {p.errors > 100 && <li>…and {n(p.errors - 100)} more</li>}
          </ul>
        </details>
      )}
      <div className="heatmap-row-actions">
        {state.running ? (
          <button type="button" className="hud-btn" id="heatmap-import-cancel" onClick={cancelImport}>
            Cancel
          </button>
        ) : (
          <button type="button" className="hud-btn" id="heatmap-import-dismiss" onClick={dismissImport}>
            Done
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * "My Strava runs": the signed-in athlete's own Strava activities as a map layer. Rendered only
 * when the server says the feature is on for this account. Free on every plan: Strava's API
 * Policy bars charging for Strava data, so nothing here checks Pro.
 */
function StravaSection() {
  const strava = useStrava();
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);

  useEffect(() => {
    void loadStravaStatus();
  }, []);

  if (!strava.available) return null;
  const count = strava.activities.length;
  return (
    <div className="heatmap-section" id="heatmap-strava">
      <div className="heatmap-section-title">
        <Activity size={13} /> Strava
      </div>
      {strava.connected ? (
        <>
          <div className="heatmap-toggle-row">
            <div>
              <div className="heatmap-toggle-title">My Strava runs</div>
              <div className="field-hint" id="strava-count">
                {strava.loadState === 'loading'
                  ? 'Loading from Strava…'
                  : strava.loadState === 'ready'
                    ? count === 0
                      ? 'No activities with a map yet'
                      : `${n(count)} activities`
                    : strava.loadState === 'error'
                      ? 'Could not load your Strava runs'
                      : 'Show where you have run, straight from Strava'}
              </div>
            </div>
            <Switch id="strava-toggle" label="Show my Strava runs" checked={strava.show} onChange={setShowStrava} />
          </div>
          <div className="field-hint">
            Fetched from Strava when you turn this on and kept on this device for up to 6 days. Wayline does not
            store your Strava activities, and only you can see this layer.
          </div>
          <div className="heatmap-row-actions">
            {strava.show && (
              <button type="button" className="hud-btn" id="strava-refresh" disabled={strava.loadState === 'loading'} onClick={() => void refreshStrava()}>
                Refresh
              </button>
            )}
            {confirmDisconnect ? (
              <>
                <button type="button" className="hud-btn" onClick={() => setConfirmDisconnect(false)} disabled={strava.busy}>
                  Keep
                </button>
                <button
                  type="button"
                  className="hud-btn danger"
                  id="strava-disconnect-confirm"
                  disabled={strava.busy}
                  onClick={() => void disconnectStrava().then(() => setConfirmDisconnect(false))}
                >
                  {strava.busy ? 'Disconnecting…' : 'Disconnect Strava'}
                </button>
              </>
            ) : (
              <button type="button" className="hud-btn" id="strava-disconnect" onClick={() => setConfirmDisconnect(true)}>
                Disconnect
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="field-hint">
            See every run you have recorded on Strava on the map you plan on, to find new routes near the ones you know.
            Free, and only you can see it.
          </div>
          {strava.full ? (
            <div className="heatmap-note" id="strava-full">
              <span>
                All Strava places are taken for now. Strava limits new apps to a handful of accounts until it approves
                them for more; Wayline will open it to everyone once that happens.
              </span>
            </div>
          ) : (
          <div className="heatmap-row-actions">
            <button type="button" className="hud-btn strava-connect" id="strava-connect" disabled={strava.busy} onClick={() => void connectStrava()}>
              {strava.busy ? 'Opening Strava…' : 'Connect with Strava'}
            </button>
          </div>
          )}
        </>
      )}
      {strava.notice && (
        <div className={`heatmap-note ${strava.error ? 'warn' : ''}`} id="strava-notice" role="status">
          {strava.error && <AlertTriangle size={13} />}
          <span>{strava.notice}</span>
          <button type="button" className="heatmap-note-dismiss" onClick={dismissStravaNotice} aria-label="Dismiss">
            <X size={12} />
          </button>
        </div>
      )}
      <div className="strava-powered">Powered by Strava</div>
    </div>
  );
}

/**
 * The Heatmap drawer: layers and filters, import, privacy zones, crew sharing, optional Garmin
 * sync and deletion. A side panel on desktop and a bottom sheet on phones, so the map stays
 * visible for placing privacy zones.
 */
export function HeatmapPanel({ billing, onRequestSignIn }: HeatmapPanelProps) {
  const heatmap = useHeatmap();
  const [dragging, setDragging] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const folderInput = useRef<HTMLInputElement | null>(null);

  const signedIn = heatmap.userId !== null;
  const isPro = billing.isPro;
  const importing = heatmap.importState?.running === true;
  const canImport = signedIn && isPro && !importing && !heatmap.settingsBusy && !heatmap.deleting;
  const canImportRef = useRef(canImport);
  const gateRef = useRef({ signedIn, isPro });
  useEffect(() => {
    canImportRef.current = canImport;
    gateRef.current = { signedIn, isPro };
  });

  const begin = (sources: ImportSource[]): void => {
    if (sources.length === 0) return;
    if (!gateRef.current.signedIn) return onRequestSignIn();
    if (!gateRef.current.isPro) return openUpgrade('heatmaps');
    if (canImportRef.current) void startImport(sources);
  };
  const beginRef = useRef(begin);
  useEffect(() => {
    beginRef.current = begin;
  });

  // While the drawer is open, files dropped anywhere on the page are a heatmap import. Capture
  // phase, so the workspace's own "drop a route file" handler never sees them.
  useEffect(() => {
    let depth = 0;
    const onEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      depth += 1;
      setDragging(true);
    };
    const onOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };
    const onLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.stopPropagation();
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      depth = 0;
      setDragging(false);
      void sourcesFromDrop(e.dataTransfer).then((sources) => beginRef.current(sources));
    };
    window.addEventListener('dragenter', onEnter, true);
    window.addEventListener('dragover', onOver, true);
    window.addEventListener('dragleave', onLeave, true);
    window.addEventListener('drop', onDrop, true);
    return () => {
      window.removeEventListener('dragenter', onEnter, true);
      window.removeEventListener('dragover', onOver, true);
      window.removeEventListener('dragleave', onLeave, true);
      window.removeEventListener('drop', onDrop, true);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // A dialog on top (the upgrade modal) takes this Escape; the panel stays open beneath it.
      if (document.querySelector('.modal-backdrop')) return;
      if (heatmap.placingZone) setPlacingZone(false);
      else setHeatmapPanelOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [heatmap.placingZone]);

  const counts = countTracks(heatmap.tracks);
  const shown = heatmap.range === 'all' ? counts : countTracks(tracksInRange(heatmap.tracks, heatmap.range));
  const dirty = settingsDirty(heatmap);
  const crew = heatmap.crew;
  const hasData = counts.total > 0 || heatmap.zones.length > 0;
  const emptyState = counts.total === 0 && heatmap.loadState !== 'loading' && heatmap.loadState !== 'error';

  return (
    <section className="heatmap-panel" id="heatmap-panel" aria-label="Heatmap">
      <header className="heatmap-panel-header">
        <h2>Heatmap</h2>
        <button type="button" className="hud-btn icon-only" onClick={() => setHeatmapPanelOpen(false)} aria-label="Close heatmap">
          <X size={16} />
        </button>
      </header>

      <div className="heatmap-panel-body">
        {!signedIn ? (
          <div className="info-box">
            <strong>Everywhere you have run and ridden, on the map you plan on.</strong>
            <div style={{ marginTop: 6 }}>
              Sign in to build your heatmap from a Garmin or Strava export. Heatmaps are part of Wayline Pro.
            </div>
            <div className="heatmap-row-actions">
              <button type="button" className="hud-btn primary" onClick={onRequestSignIn}>
                Sign in
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Layers and filters */}
            <div className="heatmap-section">
              <div className="heatmap-toggle-row">
                <div>
                  <div className="heatmap-toggle-title">My heatmap</div>
                  <div className="field-hint" id="heatmap-count">
                    {heatmap.loadState === 'loading' && counts.total === 0
                      ? 'Loading…'
                      : heatmap.loadState === 'error'
                        ? 'Could not load your heatmap. Check your connection.'
                        : counts.total === 0
                          ? 'Nothing imported yet'
                          : `${n(counts.total)} activities · ${n(Math.round(counts.distanceMeters / 1000))} km`}
                  </div>
                </div>
                {/* Nothing to switch on before the first import: keep the empty state to the import step. */}
                {!emptyState && (
                  <Switch id="heatmap-toggle-personal" label="Show my heatmap" checked={heatmap.showPersonal} onChange={setShowPersonal} />
                )}
              </div>

              {counts.total > 0 && (
                <>
                  <div className="heatmap-chips">
                    {(['run', 'bike', 'other'] as HeatmapSport[]).map((sport) => (
                      <button
                        key={sport}
                        type="button"
                        className={`heatmap-chip ${heatmap.sports[sport] ? 'on' : ''}`}
                        aria-pressed={heatmap.sports[sport]}
                        data-sport={sport}
                        onClick={() => setSportVisible(sport, !heatmap.sports[sport])}
                      >
                        <i className={`heatmap-dot ${sport}`} />
                        {SPORT_LABELS[sport]} <span>{n(shown.bySport[sport])}</span>
                      </button>
                    ))}
                  </div>
                  <div className="segmented heatmap-range">
                    {RANGES.map((range) => (
                      <button
                        key={range.id}
                        type="button"
                        className={`seg-item ${heatmap.range === range.id ? 'active' : ''}`}
                        onClick={() => setDateRange(range.id)}
                      >
                        {range.label}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>

            {/* Import */}
            <div className="heatmap-section">
              <div className="heatmap-section-title">Import your history</div>
              {heatmap.importState ? (
                <ImportStatus state={heatmap.importState} />
              ) : (
                <>
                  <div className={`heatmap-drop ${dragging ? 'dragging' : ''}`} id="heatmap-drop">
                    <Upload size={18} />
                    <div>
                      <strong>Drop a Garmin or Strava export ZIP here</strong>
                      <div className="field-hint">or a folder, or any number of .gpx, .fit and .tcx files</div>
                    </div>
                  </div>
                  <div className="heatmap-row-actions start">
                    {isPro ? (
                      <>
                        <button type="button" className="hud-btn primary" disabled={!canImport} onClick={() => fileInput.current?.click()}>
                          <Upload size={14} /> Choose files
                        </button>
                        {supportsFolderPicker && (
                          <button type="button" className="hud-btn heatmap-outline" disabled={!canImport} onClick={() => folderInput.current?.click()}>
                            <FolderOpen size={14} /> Choose folder
                          </button>
                        )}
                      </>
                    ) : (
                      <button type="button" className="hud-btn primary" id="heatmap-upgrade-btn" onClick={() => openUpgrade('heatmaps')}>
                        <Lock size={13} /> Import with Wayline Pro
                      </button>
                    )}
                  </div>
                  <div className="field-hint">
                    Your files are read in this browser and never uploaded. Wayline keeps only a simplified line, the
                    sport and the date of each activity, with your privacy zones cut out first. No heart rate or pace.
                    Up to {n(MAX_TRACKS_PER_USER)} activities.
                    {!isPro && hasData && ' Your plan has ended: you can still view and delete what you imported.'}
                  </div>
                </>
              )}
              <input
                ref={fileInput}
                id="heatmap-file-input"
                type="file"
                multiple
                accept={HEATMAP_FILE_ACCEPT}
                hidden
                onChange={(e) => {
                  begin(sourcesFromFileList(e.target.files));
                  e.target.value = '';
                }}
              />
              <input
                ref={(el) => {
                  folderInput.current = el;
                  // Not in React's attribute list; a folder picker where the browser has one.
                  el?.setAttribute('webkitdirectory', '');
                }}
                id="heatmap-folder-input"
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  begin(sourcesFromFileList(e.target.files));
                  e.target.value = '';
                }}
              />
            </div>

            {/* Privacy zones */}
            <div className="heatmap-section">
              <div className="heatmap-section-title">
                <MapPin size={13} /> Privacy zones
              </div>
              <div className="field-hint">
                Anything inside a zone is removed from your tracks before they leave this browser. Add your home and
                anywhere else you often start from.
              </div>
              {heatmap.draftZones.map((zone, index) => (
                <div className="heatmap-zone" key={`${zone.lat},${zone.lng},${index}`}>
                  <div className="heatmap-zone-head">
                    <span>
                      Zone {index + 1} · {zone.radiusM} m
                    </span>
                    <button
                      type="button"
                      className="hud-btn icon-only danger"
                      onClick={() => removeDraftZone(index)}
                      aria-label={`Remove zone ${index + 1}`}
                      disabled={Boolean(heatmap.settingsBusy) || importing}
                    >
                      <Trash2 size={13.5} />
                    </button>
                  </div>
                  <input
                    type="range"
                    className="heatmap-range-input"
                    min={MIN_ZONE_RADIUS_M}
                    max={MAX_ZONE_RADIUS_M}
                    step={50}
                    value={zone.radiusM}
                    aria-label={`Radius of zone ${index + 1} in metres`}
                    disabled={Boolean(heatmap.settingsBusy) || importing}
                    onChange={(e) => updateDraftZone(index, Number(e.target.value))}
                  />
                </div>
              ))}
              <div className="heatmap-row-actions start">
                <button
                  type="button"
                  id="heatmap-add-zone"
                  className={`hud-btn heatmap-outline ${heatmap.placingZone ? 'active' : ''}`}
                  disabled={heatmap.draftZones.length >= MAX_PRIVACY_ZONES || Boolean(heatmap.settingsBusy) || importing || !heatmap.settingsLoaded}
                  onClick={() => setPlacingZone(!heatmap.placingZone)}
                >
                  <Plus size={14} /> {heatmap.placingZone ? 'Click the map…' : 'Add a zone'}
                </button>
              </div>
              <label className="heatmap-inline-field">
                <span>Also trim the start and end of every activity</span>
                <select
                  id="heatmap-trim-ends"
                  value={heatmap.draftTrimEndsM}
                  disabled={Boolean(heatmap.settingsBusy) || importing}
                  onChange={(e) => setDraftTrimEnds(Number(e.target.value))}
                >
                  {TRIM_CHOICES.map((meters) => (
                    <option key={meters} value={meters}>
                      {meters === 0 ? 'Off' : meters >= 1000 ? `${meters / 1000} km` : `${meters} m`}
                    </option>
                  ))}
                </select>
              </label>
              {(dirty || heatmap.settingsBusy) && (
                <div className="heatmap-apply">
                  <div className="field-hint">
                    {heatmap.settingsBusy ??
                      'Applying also re-cuts the tracks you have already stored. Making a zone smaller later does not bring back what was removed; import again for that. The start and end trim applies to new imports.'}
                  </div>
                  <div className="heatmap-row-actions">
                    <button type="button" className="hud-btn" disabled={Boolean(heatmap.settingsBusy)} onClick={discardPrivacyDraft}>
                      Discard
                    </button>
                    <button
                      type="button"
                      id="heatmap-apply-zones"
                      className="hud-btn primary"
                      disabled={Boolean(heatmap.settingsBusy) || importing}
                      onClick={() => void applyPrivacySettings()}
                    >
                      Apply
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Crew */}
            {crew.roomId && (!emptyState || heatmap.sharing.on) && (
              <div className="heatmap-section">
                <div className="heatmap-section-title">
                  <Users size={13} /> Crew heatmap
                </div>
                <div className="heatmap-toggle-row">
                  <div>
                    <div className="heatmap-toggle-title">Share my heatmap in this room</div>
                    <div className="field-hint">
                      Your tracks are shared with people in this room who share theirs too. They are shown without
                      names or dates, but they are not anonymous.
                    </div>
                  </div>
                  <Switch
                    id="heatmap-toggle-share"
                    label="Share my heatmap in this room"
                    checked={heatmap.sharing.on}
                    disabled={heatmap.sharing.busy || (!isPro && !heatmap.sharing.on)}
                    onChange={(on) => (on && !isPro ? openUpgrade('heatmaps') : void setSharingInRoom(on))}
                  />
                </div>
                <div className="heatmap-toggle-row">
                  <div>
                    <div className="heatmap-toggle-title">Show the crew heatmap</div>
                    <div className="field-hint" id="heatmap-crew-status">
                      {!isPro
                        ? 'Seeing the crew heatmap needs Wayline Pro.'
                        : !heatmap.sharing.on
                          ? 'Share yours in this room to see everyone else’s.'
                          : crew.status === 'loading'
                            ? 'Loading…'
                            : crew.status === 'error'
                              ? 'Could not load the crew heatmap.'
                              : crew.status === 'ready'
                                ? `${n(crew.tracks.length)} tracks from ${n(crew.contributors)} ${crew.contributors === 1 ? 'person' : 'people'}${crew.truncated ? ' (most recent shown)' : ''}`
                                : 'Dashed lines on the map.'}
                    </div>
                  </div>
                  <Switch
                    id="heatmap-toggle-crew"
                    label="Show the crew heatmap"
                    checked={heatmap.showCrew && heatmap.sharing.on && isPro}
                    disabled={!isPro || !heatmap.sharing.on}
                    onChange={setShowCrew}
                  />
                </div>
                {heatmap.sharing.on && crew.status === 'ready' && crew.contributors < 3 && (
                  <div className="heatmap-note warn" id="heatmap-crew-few">
                    <AlertTriangle size={13} />
                    <span>
                      {crew.contributors <= 1
                        ? 'Only one person is sharing tracks here, so anyone who can see this heatmap knows they are that person’s.'
                        : 'Only two people are sharing tracks here, so each of you can tell which tracks are the other’s.'}
                    </span>
                  </div>
                )}
              </div>
            )}

            <StravaSection />

            {/* Garmin auto-sync: rendered only where the server has the feature switched on */}
            {heatmap.garmin.available && (
              <div className="heatmap-section" id="heatmap-garmin-sync">
                <div className="heatmap-section-title">
                  <Watch size={13} /> Garmin auto-sync
                </div>
                <div className="heatmap-toggle-row">
                  <div>
                    <div className="heatmap-toggle-title">Add new Garmin activities automatically</div>
                    <div className="field-hint">
                      {heatmap.garmin.connected
                        ? 'When Garmin tells Wayline about a new run or ride, Wayline fetches it, cuts out your privacy zones on the server and keeps only the simplified line.'
                        : 'Connect Garmin to your Wayline account first (Export, Send to Garmin).'}
                    </div>
                  </div>
                  <Switch
                    id="heatmap-toggle-garmin"
                    label="Add new Garmin activities automatically"
                    checked={heatmap.garmin.enabled}
                    disabled={heatmap.garmin.busy || (!heatmap.garmin.enabled && (!heatmap.garmin.connected || !isPro))}
                    onChange={(on) => void setGarminSync(on)}
                  />
                </div>
                {heatmap.garmin.error && (
                  <div className="heatmap-note warn">
                    <AlertTriangle size={13} />
                    <span>{heatmap.garmin.error}</span>
                  </div>
                )}
              </div>
            )}

            {heatmap.notice && (
              <div className="heatmap-note" id="heatmap-notice" role="status">
                {heatmap.notice}
              </div>
            )}

            {/* Delete */}
            {hasData && (
            <div className="heatmap-section heatmap-danger">
              {confirmDelete ? (
                <>
                  <div className="field-hint">
                    This permanently deletes all {n(counts.total)} stored tracks, your privacy zones and every room
                    share from Wayline, and the copy cached on this device. It cannot be undone.
                  </div>
                  <div className="heatmap-row-actions">
                    <button type="button" className="hud-btn" onClick={() => setConfirmDelete(false)} disabled={heatmap.deleting}>
                      Keep
                    </button>
                    <button
                      type="button"
                      id="heatmap-delete-confirm"
                      className="hud-btn heatmap-delete"
                      disabled={heatmap.deleting}
                      onClick={() => void deleteAllHeatmapData().then(() => setConfirmDelete(false))}
                    >
                      <Trash2 size={14} /> {heatmap.deleting ? 'Deleting…' : 'Delete everything'}
                    </button>
                  </div>
                </>
              ) : (
                <button
                  type="button"
                  id="heatmap-delete-all"
                  className="hud-btn danger"
                  disabled={importing || Boolean(heatmap.settingsBusy)}
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={14} /> Delete all my heatmap data
                </button>
              )}
            </div>
            )}
          </>
        )}
      </div>

      {dragging && (
        <div className="track-drop-overlay" aria-hidden="true">
          <div className="track-drop-card">
            <Upload size={20} style={{ color: 'var(--accent)' }} />
            <div>
              <div style={{ fontWeight: 650, color: 'var(--ink-950)' }}>Drop to add to your heatmap</div>
              <div className="field-hint">ZIP exports, folders, GPX, FIT and TCX. Read in your browser.</div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
