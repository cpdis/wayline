import { ArrowLeft, ShieldCheck } from 'lucide-react';
import { LegalToc } from './LegalToc';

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

        <article className="privacy-card" id="privacy-article">
          <div className="privacy-title-row">
            <ShieldCheck size={20} style={{ color: 'var(--accent)', flexShrink: 0 }} />
            <div>
              <h1>Privacy Policy</h1>
              <p className="privacy-updated">Last updated: December 28, 2026 · wayline.run</p>
            </div>
          </div>

          <LegalToc articleId="privacy-article" />
          <p className="legal-crosslink">
            See also the <a href="/terms">Terms of Service</a>.
          </p>

          <section className="privacy-section">
            <h2>1. Overview</h2>
            <p>
              Wayline is a collaborative running and cycling route planner. We are committed to
              collecting the minimum data necessary to plan routes together and export courses to
              your GPS watch or bike computer. Wayline has no advertising, no cross-site
              tracking and no tracking cookies, counts visits only as daily totals, and does not
              sell personal information.
            </p>
            <p style={{ marginTop: 8 }}>
              Wayline is run by an independent developer based in Western Australia. Contact:{' '}
              <a href="mailto:hello@wayline.run">hello@wayline.run</a>.
            </p>
          </section>

          <section className="privacy-section">
            <h2>2. Information We Process</h2>
            <ul>
              <li>
                <strong>Local profile preferences:</strong> Your chosen display name, cursor color,
                distance unit (km/mi), appearance theme, and last map center are saved in your
                browser on this device, not on our servers.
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
                room link can collaborate. While you are in a room, the other people there see
                your display name, cursor colour, avatar and live cursor position. A room also
                keeps the votes cast in it, and, if a signed-in person creates or locks it, which
                account owns it. Votes from signed-in people are tied to their account so each
                person counts once; other people see the totals, not who voted.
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
                any route you draw. If you search for an address to start it from, that text is sent
                to our address search provider. We do not save it, though a small sample of server
                requests, which may include the text, is kept for up to 7 days to diagnose
                problems. The start you pick becomes a point of the route.
              </li>
              <li>
                <strong>Optional location access:</strong> If you grant browser geolocation
                permission, your coordinates are used only on your device: to center the map
                and, when you turn on Show my location, to draw your position and direction on the
                map. They are never sent to Wayline&apos;s server or to other people in the room,
                and Wayline does not track or store location history.
              </li>
              <li>
                <strong>Map and routing requests:</strong> Drawing a route sends its coordinates
                through Wayline&apos;s server to our routing provider. If you turn on the water,
                toilet and cafe overlay (Pro), the area of the map you are viewing is sent through
                Wayline&apos;s server to an OpenStreetMap data service. These requests carry no
                account details.
              </li>
              <li>
                <strong>Server logs:</strong> Like most websites, our hosting provider records
                technical request details (such as IP address, time and the page or API
                requested). We use them to keep the service running, limit abuse and fix faults.
                They are kept for a short period and are not used to profile you.
              </li>
              <li>
                <strong>Visit totals:</strong> Wayline counts visits, first routes, routes joined by
                a second person and new accounts as daily totals, split by the campaign code in the
                link you followed (such as <em>?ref=1a</em>), with no cookies and nothing that
                identifies you; your browser keeps the code and a note of what was already counted.
              </li>
              <li>
                <strong>Email:</strong> If you email us, we keep the message so we can answer it.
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
                positions, storage of profile photos (R2), and forwarding of email sent to
                hello@wayline.run.
              </li>
              <li>
                <strong>Liveblocks</strong> — hosted route rooms until 10 December 2026, when
                rooms moved to Cloudflare. It no longer receives new data. The old copies are
                being deleted and Liveblocks will then be removed from this list.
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
                <strong>Geoapify</strong> — address search when you look up a start for an imported
                route. It receives the text you search for and the area the file is in, from
                Wayline&apos;s server, not from your browser.
              </li>
              <li>
                <strong>OpenStreetMap data services (Geofabrik Postpass, Overpass API)</strong> —
                the water, toilet and cafe overlay. They receive the map area requested, from
                Wayline&apos;s server, not from your browser.
              </li>
              <li>
                <strong>Garmin</strong> — only if you connect your Garmin account (see section 4).
              </li>
              <li>
                <strong>Strava</strong> — only if you connect your Strava account (see section 6).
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
                functions hosted on <strong>Cloudflare</strong>, with encrypted tokens stored in{' '}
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
                <strong>Group heatmaps are shared, not anonymous:</strong> A heatmap is private
                until you turn on <em>Share my heatmap on this route</em>. From then on, the other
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
            <h2>6. Strava</h2>
            <p>
              If you connect your Strava account, Wayline can draw the activities you recorded on
              Strava as a layer on your map, so you can see where you have already run while you
              plan. It is optional, free, and off until you connect.
            </p>
            <ul>
              <li>
                <strong>What Wayline asks Strava for:</strong> read access to your profile and to
                activities you can see on Strava (the <em>read</em> and <em>activity:read</em>{' '}
                permissions). That excludes activities set to <em>Only You</em> and the parts of
                an activity inside your Strava privacy zones.
              </li>
              <li>
                <strong>What is stored:</strong> Only your Strava login tokens, encrypted before
                they are stored, in your Wayline account at <strong>Supabase</strong>. Your
                activities are not stored by Wayline. When the layer is on, your browser fetches
                each activity&apos;s map line, sport and start time from Strava through
                Wayline&apos;s server, and keeps that copy on your device for at most six days.
              </li>
              <li>
                <strong>Who can see it:</strong> Only you, signed in to your own account. Strava
                activities are never added to your heatmap, never shared in a room or a view
                link, and never shown to anyone else.
              </li>
              <li>
                <strong>No AI processing:</strong> Wayline does not send Strava data to AI
                systems, including Wayline&apos;s own agent interface, and never uses it to train
                or evaluate any model.
              </li>
              <li>
                <strong>Disconnecting:</strong> Disconnect from the Strava section of the heatmap
                panel, or in Strava under <em>Settings → My Apps</em>. Wayline then revokes its
                access, deletes the stored tokens and clears the copy on your device. Activities
                you delete or make private on Strava disappear from the layer the next time it
                loads.
              </li>
            </ul>
          </section>

          <section className="privacy-section">
            <h2>7. Access, Correction, Export &amp; Deletion</h2>
            <p>
              You can access, edit, or delete your saved routes at any time from the{' '}
              <em>My routes</em> menu, export any route in standard GPX or TCX formats directly from
              the workspace, delete your heatmap data from the heatmap panel, clear local browser
              preferences via your browser settings, and withdraw
              Garmin or Strava consent at any time as described above. You can cancel a Pro subscription at
              any time from the billing portal (see our <a href="/terms">Terms of Service</a>).
              For privacy questions, a copy of your data, or full account deletion, email{' '}
              <a href="mailto:hello@wayline.run">hello@wayline.run</a> from the address on your
              account. Deleting your account removes your saved route list, subscription record,
              stored Garmin and Strava tokens, heatmap data and profile photo. Shared rooms are not tied to
              one account and stay available to the people who have the link; tell us which rooms
              you want removed. Payment and invoice records are held by Polar, which keeps them
              for as long as tax law requires.
            </p>
          </section>

          <section className="privacy-section">
            <h2>8. Where Data Is Kept, and For How Long</h2>
            <p>
              Account data (saved routes, subscription status, heatmaps) is stored by Supabase in
              Australia. Rooms and profile photos are stored on Cloudflare&apos;s network, which
              operates worldwide, and our other providers may process data outside Australia.
              Rooms are kept until they are deleted, and account data until you delete it or your
              account. We handle personal information in line with the Australian Privacy
              Principles, and if you are in the EU or UK you can ask to access, correct, export or
              erase your data at the address above.
            </p>
          </section>

          <section className="privacy-section">
            <h2>9. Changes to This Policy</h2>
            <p>
              If we change how Wayline handles personal information, we will update this page and
              the date at the top.
            </p>
          </section>
        </article>
      </div>
    </div>
  );
}
