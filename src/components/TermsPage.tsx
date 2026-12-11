import { ArrowLeft, FileText } from 'lucide-react';
import { LegalToc } from './LegalToc';

export function TermsPage() {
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
              <img src="/favicon.svg" alt="" width={30} height={30} className="brand-mark-img" />
            </div>
            <span style={{ fontWeight: 700, fontSize: 15, letterSpacing: '-0.02em' }}>
              Wayline
            </span>
          </div>
        </header>

        <article className="privacy-card" id="terms-article">
          <div className="privacy-title-row">
            <FileText size={20} style={{ color: 'var(--accent)', flexShrink: 0 }} />
            <div>
              <h1>Terms of Service</h1>
              <p className="privacy-updated">Last updated: December 10, 2026 · wayline.run</p>
            </div>
          </div>

          <LegalToc articleId="terms-article" />
          <p className="legal-crosslink">
            See also the <a href="/privacy">Privacy Policy</a>.
          </p>

          <section className="privacy-section">
            <h2>1. The short version</h2>
            <p>
              Wayline is a route planner for running and cycling. Planning routes, sharing room
              links and exporting courses is free, with or without an account. Wayline Pro is an
              optional annual subscription that adds extra features. You can cancel at any time,
              and if you change your mind within 14 days of being charged we will refund you, no
              questions asked.
            </p>
            <p style={{ marginTop: 8 }}>
              Wayline is run by an independent developer based in Western Australia. In these
              terms, &quot;we&quot; and &quot;us&quot; mean the operator of wayline.run.
            </p>
            <aside className="legal-summary" aria-label="Billing at a glance">
              <div className="legal-summary-title">Billing at a glance</div>
              <ul>
                <li>
                  Pro is billed once a year and renews automatically. Turn renewal off any
                  time. <a href="#wayline-pro-annual-plan-and-renewal">Section 3</a>
                </li>
                <li>
                  Cancel and you keep Pro until the paid year ends, then drop to the free plan
                  with nothing deleted. <a href="#wayline-pro-annual-plan-and-renewal">Section 3</a>
                </li>
                <li>
                  Full refund if you ask within 14 days of any charge.{' '}
                  <a href="#14-day-refunds">Section 4</a>
                </li>
                <li>
                  Polar is the seller on your receipt and handles tax. We never see your card.{' '}
                  <a href="#who-charges-you">Section 5</a>
                </li>
              </ul>
            </aside>
          </section>

          <section className="privacy-section">
            <h2>2. Accounts and the free plan</h2>
            <ul>
              <li>
                <strong>No account needed.</strong> You can plan, share and export routes without
                signing in. Anyone with a room link can open that room, and can edit it unless
                its owner has locked it.
              </li>
              <li>
                <strong>Signing in.</strong> An account uses your email address and a one-time
                code or link; there is no password. Keep access to your email secure, because it
                is the key to your account. You are responsible for what is done from your
                account.
              </li>
              <li>
                <strong>Free accounts.</strong> A free account syncs up to 10 saved routes across
                your devices and can add a profile photo. Routes beyond that stay in the browser
                you made them in.
              </li>
              <li>
                <strong>What Pro adds.</strong> The current list of Pro features and the price are
                shown in Wayline before you pay. We may add to or change Pro features over time;
                if we remove something significant that you paid for, the refund terms below
                still apply and you can contact us.
              </li>
            </ul>
          </section>

          <section className="privacy-section">
            <h2 id="wayline-pro-annual-plan-and-renewal">3. Wayline Pro: annual plan and renewal</h2>
            <ul>
              <li>
                <strong>Billed yearly.</strong> Pro is sold as an annual plan. The price is shown
                in US dollars before you pay; taxes such as GST or VAT are added at checkout where
                they apply.
              </li>
              <li>
                <strong>Renews automatically.</strong> Your plan renews each year at the end of the
                billing period, at the price you signed up at unless we tell you about a change
                before your renewal date. You can turn renewal off at any time.
              </li>
              <li>
                <strong>Cancelling.</strong> You can cancel from the billing portal linked in
                Wayline. When you cancel, Pro stays active until the end of the period you have
                already paid for, then your account goes back to the free plan. Nothing you made
                is deleted when that happens: rooms and saved routes stay readable, editable and
                exportable, routes already synced stay synced, and your heatmap data is kept until
                you delete it. Pro-only controls, such as locking a room, stop being available.
              </li>
            </ul>
          </section>

          <section className="privacy-section">
            <h2 id="14-day-refunds">4. 14-day refunds</h2>
            <p>
              If you ask within 14 days of a charge (your first payment or a renewal), we will
              refund that charge in full, without asking why. Email{' '}
              <a href="mailto:hello@wayline.run">hello@wayline.run</a> from the address on your
              account. A refunded plan ends straight away. Refunds go back to the original payment
              method through Polar and can take a few business days to appear.
            </p>
          </section>

          <section className="privacy-section">
            <h2 id="who-charges-you">5. Who charges you</h2>
            <p>
              Payments are handled by <strong>Polar</strong> (polar.sh), which acts as the
              merchant of record. That means Polar is the seller on your receipt, the charge on
              your statement comes from Polar, and Polar takes care of sales tax, VAT and GST.
              Wayline never sees or stores your card details. Polar&apos;s own terms apply to the
              purchase alongside these.
            </p>
          </section>

          <section className="privacy-section">
            <h2>6. Acceptable use</h2>
            <p>Please don&apos;t use Wayline to:</p>
            <ul>
              <li>break the law, or harass, threaten or impersonate other people;</li>
              <li>
                put content in shared rooms, comments or your profile photo that you don&apos;t
                have the right to share, or that is obscene, hateful or misleading about who you
                are;
              </li>
              <li>
                overload, probe or attack the service, or scrape or resell its routing, map or
                elevation data;
              </li>
              <li>
                get around plan limits or access controls such as locked rooms, or manipulate
                votes in a shared room.
              </li>
            </ul>
            <p style={{ marginTop: 8 }}>
              We may remove content or suspend access that breaks these rules. Anyone with a room
              link can see that room, so don&apos;t put private information in one you share. If
              you share your heatmap in a room, the other people sharing there can see where you
              have run and ridden (see the <a href="/privacy">Privacy Policy</a>).
            </p>
          </section>

          <section className="privacy-section">
            <h2>7. Your content</h2>
            <p>
              Routes, comments, activity tracks, photos and files you create or import stay yours.
              You give us permission to store, process and display them only as needed to run
              Wayline for you and the people you share rooms with. A shared room belongs to the
              people using it together: other people with the link can change or remove what is
              in it unless the room is locked.
            </p>
          </section>

          <section className="privacy-section">
            <h2>8. The service is provided &quot;as is&quot;</h2>
            <p>
              Wayline is provided as is and as available. Routes, distances, elevation and maps
              come from third-party data and can be wrong or out of date. The same goes for
              generated loops, pace estimates and the water, toilet and cafe overlay, which comes
              from OpenStreetMap. Always check that a route is safe, legal and open before you use
              it, and follow local rules and conditions. You are responsible for your own safety
              when you run or ride. We don&apos;t promise the service will be uninterrupted or error-free,
              and we may change or retire features. To the extent the law allows, we are not
              liable for indirect or consequential loss, and our total liability is limited to
              what you paid us in the 12 months before the claim.
            </p>
            <p style={{ marginTop: 8 }}>
              Nothing in these terms limits rights you have under consumer protection laws that
              cannot be excluded, such as the guarantees under the Australian Consumer Law.
            </p>
          </section>

          <section className="privacy-section">
            <h2>9. Changes to these terms</h2>
            <p>
              If we make a material change, we will update the date above and, for Pro
              subscribers, give notice before it affects a renewal. Using Wayline after a change
              means you accept the updated terms.
            </p>
          </section>

          <section className="privacy-section">
            <h2>10. Governing law</h2>
            <p>
              These terms are governed by the laws of Western Australia, Australia, and the courts
              of Western Australia have non-exclusive jurisdiction. If you are a consumer living
              elsewhere, this does not take away protections your local law gives you that cannot
              be excluded.
            </p>
          </section>

          <section className="privacy-section">
            <h2>11. Contact</h2>
            <p>
              Questions about these terms, billing or refunds: email{' '}
              <a href="mailto:hello@wayline.run">hello@wayline.run</a>. See also our{' '}
              <a href="/privacy">Privacy Policy</a>.
            </p>
          </section>
        </article>
      </div>
    </div>
  );
}
