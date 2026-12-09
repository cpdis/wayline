import { ArrowLeft, ShieldCheck } from 'lucide-react';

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
              <img
                src="/favicon.svg"
                alt=""
                width={30}
                height={30}
                className="brand-mark-img"
              />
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
              <p className="privacy-updated">Last updated: December 9, 2026 · wayline.run</p>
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
                <strong>Profile photo (optional):</strong> If you are signed in and add a photo, it
                is cropped and shrunk to a small square in your browser, and only that small image
                is uploaded. It is shown on your avatar to anyone in a room with you, and is
                reachable by its web address. You can replace or remove it in Settings at any time.
              </li>
              <li>
                <strong>Shared route rooms:</strong> Waypoints, route variants, and map comment
                notes created inside a room URL are synchronized in real time so anyone with that
                room link can collaborate.
              </li>
              <li>
                <strong>Account and subscription (optional):</strong> If you sign in, we store your
                email address and your saved route list (titles, sport, distance, folders and
                tags) so it syncs across devices. If you buy Wayline Pro, we store your plan,
                its status and renewal or end dates, and the customer and subscription IDs our
                payment provider gives us. We never receive or store card details.
              </li>
              <li>
                <strong>Imported files:</strong> GPX, TCX and FIT files you import are read
                inside your browser. The file itself is not uploaded. Only the route you choose
                to create from it (waypoints and the track geometry) is saved to the room, like
                any route you draw.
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
                one-time code), cloud synchronization for your saved route list, your Pro
                subscription status, and (Pro only, if you turn it on) your encrypted Garmin
                tokens.
              </li>
              <li>
                <strong>Cloudflare</strong> — web application and API hosting (Workers) and
                real-time route rooms (Durable Objects), including room contents and live cursor
                positions, and storage of profile photos (R2).
              </li>
              <li>
                <strong>Liveblocks</strong> — real-time multiplayer state and cursor
                synchronization for route rooms. Being retired: rooms are moving to Cloudflare,
                and Liveblocks will be removed from this list once the move is complete.
              </li>
              <li>
                <strong>Polar</strong> — payments for Wayline Pro, as merchant of record. Polar
                processes your payment details and billing address; Wayline only receives your
                subscription status, never your card details.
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
                <strong>Vercel</strong> — web application and serverless API hosting (being
                replaced by Cloudflare).
              </li>
            </ul>
          </section>

          <section className="privacy-section">
            <h2>4. Garmin Connect &amp; Fitness Device Integrations</h2>
            <p>
              When exporting courses via GPX/TCX files or connecting your Garmin Connect account
              via OAuth 2.0 (PKCE) for the Garmin Courses API:
            </p>
            <ul>
              <li>
                <strong>How Garmin data is used:</strong> Authorization is strictly opt-in and used
                solely to push routes you explicitly send from Wayline (title, sport type, GPS
                coordinates, elevation, turn cues, and optional notes) to your Garmin Connect
                Courses list. Wayline does <strong>not</strong> request, retrieve, store, or process
                your Garmin health metrics or wellness data. It does not retrieve your recorded
                activities either, with one exception that is off unless you switch it on yourself:
                Garmin activity sync for your heatmap, where it is offered (see section 5).
              </li>
              <li>
                <strong>Where Garmin tokens are kept:</strong> By default your Garmin OAuth tokens
                are kept encrypted in a cookie in your browser only. If you have Wayline Pro and
                turn on cross-device Garmin, the encrypted tokens are instead stored in your
                Wayline account (Supabase) so Send to Garmin works on all your devices. They are
                encrypted before they are stored, and are removed when you disconnect Garmin or
                your Pro plan ends (they move back to that browser&apos;s cookie).
              </li>
              <li>
                <strong>Third parties receiving Garmin data:</strong> Garmin OAuth tokens and
                explicit course push payloads are handled exclusively by Wayline&apos;s server
                functions hosted on <strong>Cloudflare</strong> (previously{' '}
                <strong>Vercel</strong>), with encrypted tokens stored in{' '}
                <strong>Supabase</strong> only for the Pro cross-device option above, in order to
                communicate directly with{' '}
                <strong>Garmin International, Inc.</strong>&apos;s official APIs. No other
                third-party vendor, integration partner, analytics provider, or AI service receives
                Garmin user data.
              </li>
              <li>
                <strong>No sale or sharing:</strong> Wayline does <strong>not</strong> sell, rent,
                or share Garmin user data with third parties, advertisers, or data brokers.
              </li>
              <li>
                <strong>No AI processing:</strong> Wayline does <strong>not</strong> send Garmin
                user data to AI systems and never uses Garmin data or anything derived from it to
                train, evaluate, or improve AI or machine learning models.
              </li>
              <li>
                <strong>Withdrawing consent &amp; disconnecting:</strong> You may disconnect your
                Garmin account at any time from Wayline&apos;s Export menu (which calls Garmin&apos;s
                user deregistration endpoint and clears stored OAuth tokens) or directly in your
                Garmin Connect account under <em>Account Information → Connected Apps</em>.
              </li>
            </ul>
          </section>

          <section className="privacy-section">
            <h2>5. Heatmaps (Wayline Pro)</h2>
            <p>
              A heatmap draws the places you have already run and ridden under the route you are
              planning. It is optional, and nothing is stored until you import something.
            </p>
            <ul>
              <li>
                <strong>Your files stay in your browser:</strong> When you import a Garmin or Strava
                export, a folder, or individual GPX, FIT or TCX files, they are opened and read on
                your device. The files themselves are never uploaded.
              </li>
              <li>
                <strong>What is stored:</strong> For each activity, a simplified line (accurate to
                roughly 15 metres), whether it was a run, a ride or something else, the calendar
                date it started, and its length. Heart rate, pace, power, cadence, elevation,
                device details, titles, notes and the time of day are discarded before anything
                leaves your browser. Up to 5,000 activities are kept, in your Wayline account at{' '}
                <strong>Supabase</strong>, readable only by you.
              </li>
              <li>
                <strong>Privacy zones:</strong> You can mark places such as your home. Every part
                of a track inside a zone is removed before the track is stored, and the track is
                split there, never joined across the gap. Zones you add later are applied to tracks
                already stored. Your zones are saved in your account so the same rule applies on
                all your devices; they necessarily describe the places you chose to hide, and are
                readable only by you. A zone hides where a track starts and ends, but many tracks
                stopping around the same area can still suggest roughly where it is, so use a
                generous radius.
              </li>
              <li>
                <strong>Crew heatmaps are shared, not anonymous:</strong> A heatmap is private
                until you turn on <em>Share my heatmap in this room</em>. From then on, the other
                people in that room who share their own heatmap can see your tracks merged with
                everyone else&apos;s. Names and dates are left out, but people who know you may
                recognise your routes, and when only two or three people share, it is easy to tell
                whose tracks are whose. Your privacy zones still apply. You can stop sharing in a
                room at any time; within about a minute your tracks are no longer sent to anyone
                opening that room&apos;s heatmap (someone who already has it open may keep seeing
                them until they reload).
              </li>
              <li>
                <strong>Garmin activity sync (only where offered, and only if you switch it
                on):</strong> If this option appears in the heatmap panel and you turn it on,
                Garmin tells Wayline when you record a new activity and Wayline&apos;s server
                fetches that activity&apos;s GPS track from Garmin using your connection. Your
                privacy zones are applied on the server before the track is stored, and only the
                same simplified line, sport and date are kept. No heart rate or other health data
                is requested for this, stored, shared, or sent to any AI system. You can turn the
                sync off in the heatmap panel; disconnecting Garmin or withdrawing the activity
                permission in Garmin Connect stops it as well.
              </li>
              <li>
                <strong>Deleting:</strong> <em>Delete all my heatmap data</em> in the heatmap panel
                permanently removes every stored track, your privacy zones and every room share,
                and switches Garmin activity sync off. This stays available if your Pro plan ends.
                Stored tracks are otherwise kept until you delete them or your account.
              </li>
            </ul>
          </section>

          <section className="privacy-section">
            <h2>6. Access, Correction, Export &amp; Deletion</h2>
            <p>
              You can access, edit, or delete your saved routes at any time from the{' '}
              <em>My Routes</em> menu, export any route in standard GPX or TCX formats directly from
              the workspace, delete your heatmap data from the heatmap panel, clear local browser
              preferences via your browser settings, and withdraw
              Garmin consent at any time as described above. You can cancel a Pro subscription at
              any time from the billing portal (see our <a href="/terms">Terms of Service</a>).
              For privacy inquiries or full account deletion requests, contact us via the project
              repository at{' '}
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
