import { ArrowLeft, Route, ShieldCheck } from 'lucide-react';

export function PrivacyPage() {
  return (
    <div className="privacy-page">
      <div className="privacy-container">
        <header className="privacy-header">
          <a href="/" className="hud-btn" style={{ textDecoration: 'none', paddingLeft: 6 }}>
            <ArrowLeft size={15} />
            <span>Back to Wayline</span>
          </a>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <div className="brand-mark" aria-hidden="true">
              <Route size={16} strokeWidth={2.4} />
            </div>
            <span style={{ fontWeight: 700, fontSize: 15, letterSpacing: '-0.02em' }}>
              Wayline
            </span>
          </div>
        </header>

        <article className="privacy-card">
          <div className="privacy-title-row">
            <ShieldCheck size={20} style={{ color: 'var(--accent)', flexShrink: 0 }} />
            <div>
              <h1>Privacy Policy</h1>
              <p className="privacy-updated">Last updated: December 6, 2026 · wayline.run</p>
            </div>
          </div>

          <section className="privacy-section">
            <h2>1. Overview</h2>
            <p>
              Wayline is a collaborative running and cycling route planner. We are committed to
              collecting the minimum data necessary to plan routes together and export courses to
              your GPS watch or bike computer.
            </p>
          </section>

          <section className="privacy-section">
            <h2>2. Information We Process</h2>
            <ul>
              <li>
                <strong>Local profile preferences:</strong> Your chosen display name, cursor color,
                distance unit (km/mi), appearance theme, and last map center are stored locally in
                your browser (<code>localStorage</code>).
              </li>
              <li>
                <strong>Shared route rooms:</strong> Waypoints, route variants, and map comment
                notes created inside a room URL are synchronized in real time so anyone with that
                room link can collaborate.
              </li>
              <li>
                <strong>Optional location access:</strong> If you grant browser geolocation
                permission, your coordinates are used solely to center the map on your current
                location. Wayline does not track or store background location history.
              </li>
            </ul>
          </section>

          <section className="privacy-section">
            <h2>3. Third-Party Services &amp; Sub-Processors</h2>
            <p>Wayline relies on the following infrastructure providers to deliver core features:</p>
            <ul>
              <li>
                <strong>Supabase</strong> — optional passwordless email sign-in (magic link /
                one-time code) and cloud synchronization for your saved route list.
              </li>
              <li>
                <strong>Liveblocks</strong> — real-time multiplayer state and cursor
                synchronization for route rooms.
              </li>
              <li>
                <strong>Mapbox</strong> — map tile rendering (Outdoors, Night, and Satellite
                imagery).
              </li>
              <li>
                <strong>Stadia Maps (Valhalla)</strong> — trail/road snapping and elevation lookups
                proxied through Wayline&apos;s server functions.
              </li>
              <li>
                <strong>Vercel</strong> — web application and serverless API hosting.
              </li>
            </ul>
          </section>

          <section className="privacy-section">
            <h2>4. Garmin Connect &amp; Fitness Device Integrations</h2>
            <p>
              When exporting courses via GPX/TCX files or (where enabled) connecting your Garmin
              Connect account via OAuth 2.0:
            </p>
            <ul>
              <li>
                Garmin Connect authorization is strictly opt-in and used solely to push routes you
                explicitly send from Wayline to your Garmin Connect Courses list.
              </li>
              <li>
                Wayline does <strong>not</strong> sell, rent, or redistribute Garmin user data to
                third parties, advertisers, or data brokers.
              </li>
              <li>
                Wayline does <strong>not</strong> use Garmin user data or connected fitness data to
                train artificial intelligence or machine learning models.
              </li>
              <li>
                You may disconnect your Garmin account at any time from Wayline or from your Garmin
                Connect account settings, which immediately revokes access and clears stored OAuth
                tokens.
              </li>
            </ul>
          </section>

          <section className="privacy-section">
            <h2>5. Data Retention &amp; Deletion</h2>
            <p>
              Local browser preferences can be cleared at any time via your browser settings. You
              can clear waypoints or comments directly in any route room. For privacy inquiries or
              data deletion requests, contact us via the project repository at{' '}
              <a
                href="https://github.com/cpdis/wayline"
                target="_blank"
                rel="noreferrer"
              >
                github.com/cpdis/wayline
              </a>
              .
            </p>
          </section>
        </article>
      </div>
    </div>
  );
}
