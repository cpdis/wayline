import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { VISIT_RANGES, VISIT_STEPS, type VisitCounts, type VisitStep } from '../../shared/visits';
import { getAccessToken } from '../lib/entitlements';
import type { useSavedRoutes } from '../lib/savedRoutes';
import { stopCountingThisBrowser } from '../lib/visitCounter';
import { axisTop, summariseVisits, type DayRow } from '../lib/visitSummary';
import { SignInForm } from './SignInForm';
import './visits.css';

type Load =
  | { state: 'loading' | 'missing' | 'failed'; data: VisitCounts | null }
  | { state: 'ready'; data: VisitCounts };

const STEP_LABELS: Record<VisitStep, string> = {
  visit: 'Visits',
  route: 'First routes',
  second_person: 'Second person joined',
  account: 'New accounts',
};

const number = new Intl.NumberFormat('en-AU');
const dayFormat = new Intl.DateTimeFormat('en-AU', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const dayLabel = (day: string) => dayFormat.format(new Date(`${day}T00:00:00Z`));

/** The owner's numbers at /visits (worker/visits). Anyone else is told there is no such page. */
export function VisitsPage({ savedRoutes }: { savedRoutes: ReturnType<typeof useSavedRoutes> }) {
  const { user, authLoading, sendMagicLink, verifyEmailCode } = savedRoutes;
  const userId = user?.id ?? null;
  const [days, setDays] = useState<number>(30);
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<Load>({ state: 'loading', data: null });

  useEffect(() => {
    if (!userId) return;
    let live = true;
    void (async () => {
      setLoad((prev) => ({ state: 'loading', data: prev.data }));
      try {
        const token = await getAccessToken();
        const res = await fetch(`/api/visits?days=${days}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          cache: 'no-store',
        });
        if (!live) return;
        if (res.status === 404) {
          setLoad({ state: 'missing', data: null });
          return;
        }
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as VisitCounts;
        if (!live) return;
        stopCountingThisBrowser();
        setLoad({ state: 'ready', data });
      } catch {
        if (live) setLoad((prev) => ({ state: 'failed', data: prev.data }));
      }
    })();
    return () => {
      live = false;
    };
    // `attempt` is the Refresh button.
    // oxlint-disable-next-line react/exhaustive-effect-dependencies
  }, [userId, days, attempt]);

  let body = null;
  if (!authLoading && !userId) {
    body = (
      <div className="visits-signin">
        <SignInForm
          title="Sign in"
          onSendMagicLink={sendMagicLink}
          onVerifyEmailCode={verifyEmailCode}
          onNotify={() => undefined}
        />
      </div>
    );
  } else if (load.state === 'missing') {
    body = <p>This page does not exist.</p>;
  } else if (userId) {
    body = (
      <>
        <div className="visits-controls">
          <div className="segmented" role="group" aria-label="Period">
            {VISIT_RANGES.map((range) => (
              <button
                key={range}
                type="button"
                className={`seg-item ${range === days ? 'active' : ''}`}
                aria-pressed={range === days}
                onClick={() => setDays(range)}
              >
                {range} days
              </button>
            ))}
          </div>
          <button
            type="button"
            className="hud-btn"
            disabled={load.state === 'loading'}
            onClick={() => setAttempt((n) => n + 1)}
          >
            Refresh
          </button>
        </div>
        {load.state === 'failed' && <p role="alert">Could not load the numbers. Try Refresh.</p>}
        {load.data && (
          <div className={load.state === 'loading' ? 'visits-stale' : undefined}>
            <Numbers data={load.data} />
          </div>
        )}
      </>
    );
  }

  const showTitle = load.state !== 'missing';
  return (
    <div className="privacy-page visits-page">
      <div className="privacy-container">
        <header className="privacy-header">
          <a href="/" className="hud-btn" style={{ textDecoration: 'none', paddingLeft: 6 }}>
            <ArrowLeft size={15} />
            <span>Back to Wayline</span>
          </a>
        </header>
        <main className="privacy-card">
          {showTitle && <h1>Visits</h1>}
          {body}
        </main>
      </div>
    </div>
  );
}

function Numbers({ data }: { data: VisitCounts }) {
  const { sources, total, days } = useMemo(() => summariseVisits(data), [data]);
  const cells = (totals: Record<VisitStep, number>) =>
    VISIT_STEPS.map((step) => <td key={step}>{number.format(totals[step])}</td>);
  const head = (first: string) => (
    <thead>
      <tr>
        <th scope="col">{first}</th>
        {VISIT_STEPS.map((step) => (
          <th key={step} scope="col">
            {STEP_LABELS[step]}
          </th>
        ))}
      </tr>
    </thead>
  );
  return (
    <div className="visits-numbers">
      <div className="visits-scroll">
        <table className="visits-table">
          {head('Link')}
          <tbody>
            {sources.map((row) => (
              <tr key={row.source}>
                <th scope="row">
                  {row.label.split(':')[0]}
                  <span className="visits-name">{row.label.slice(row.label.split(':')[0]!.length)}</span>
                </th>
                {cells(row.totals)}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">Total</th>
              {cells(total)}
            </tr>
          </tfoot>
        </table>
      </div>
      <section>
        <h2>Visits per day</h2>
        <VisitsChart days={days} />
      </section>
      <details>
        <summary>Daily numbers</summary>
        <div className="visits-scroll">
          <table className="visits-table">
            {head('Day')}
            <tbody>
              {[...days].reverse().map((row) => (
                <tr key={row.day}>
                  <th scope="row">{dayLabel(row.day)}</th>
                  {cells(row.totals)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      <p className="visits-note">
        Days are in UTC. Visits are not people: the same person can visit twice. Someone who opens a
        link to another person&apos;s route counts under Second person joined, once per route. This
        browser is no longer counted.
      </p>
    </div>
  );
}

const PLOT_HEIGHT = 160;

function VisitsChart({ days }: { days: DayRow[] }) {
  const [active, setActive] = useState<number | null>(null);
  const top = axisTop(Math.max(0, ...days.map((d) => d.totals.visit)));
  const shown = active === null ? null : (days[active] ?? null);
  const at = active === null ? 0 : ((active + 0.5) / days.length) * 100;
  const middle = days[Math.floor((days.length - 1) / 2)];
  return (
    <div className="visits-chart">
      <div className="visits-axis" style={{ height: PLOT_HEIGHT }} aria-hidden="true">
        {[top, top / 2, 0].map((v) => (
          <span key={v}>{number.format(v)}</span>
        ))}
      </div>
      <div className="visits-plot">
        <div
          className="visits-bars"
          style={{ height: PLOT_HEIGHT }}
          onPointerLeave={() => setActive(null)}
        >
          {days.map((d, i) => (
            <button
              key={d.day}
              type="button"
              className={`visits-slot ${i === active ? 'active' : ''}`}
              aria-label={`${dayLabel(d.day)}: ${number.format(d.totals.visit)} visits`}
              onPointerEnter={() => setActive(i)}
              onFocus={() => setActive(i)}
              onBlur={() => setActive(null)}
            >
              <span style={{ height: `${(d.totals.visit / top) * 100}%` }} />
            </button>
          ))}
          {shown && (
            <div
              className="visits-tip"
              style={at > 50 ? { right: `${100 - at}%` } : { left: `${at}%` }}
            >
              <strong>{number.format(shown.totals.visit)}</strong> on {dayLabel(shown.day)}
              {shown.visits.map((v) => (
                <div key={v.label}>
                  <strong>{number.format(v.total)}</strong> {v.label}
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="visits-days" aria-hidden="true">
          <span>{dayLabel(days[0]!.day)}</span>
          <span>{dayLabel(middle!.day)}</span>
          <span>{dayLabel(days.at(-1)!.day)}</span>
        </div>
      </div>
    </div>
  );
}
