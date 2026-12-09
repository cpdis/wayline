import { ArrowLeft, FileText, Route } from 'lucide-react';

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
              <Route size={16} strokeWidth={2.4} />
            </div>
            <span style={{ fontWeight: 700, fontSize: 15, letterSpacing: '-0.02em' }}>
              Wayline
            </span>
          </div>
        </header>

        <article className="privacy-card">
          <div className="privacy-title-row">
            <FileText size={20} style={{ color: 'var(--accent)', flexShrink: 0 }} />
            <div>
              <h1>Terms of Service</h1>
              <p className="privacy-updated">Last updated: December 8, 2026 · wayline.run</p>
            </div>
          </div>

          <section className="privacy-section">
            <h2>1. The short version</h2>
            <p>
              Wayline is a route planner for running and cycling. Planning routes, sharing room
              links and exporting courses is free. Wayline Pro is an optional annual subscription
              that adds extra features. You can cancel at any time, and if you change your mind
              within 14 days of being charged we will refund you, no questions asked.
            </p>
          </section>

          <section className="privacy-section">
            <h2>2. Wayline Pro: annual plan and renewal</h2>
            <ul>
              <li>
                <strong>Billed yearly.</strong> Pro is sold as an annual plan. The price is shown
                before you pay.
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
                exportable.
              </li>
            </ul>
          </section>

          <section className="privacy-section">
            <h2>3. 14-day refunds</h2>
            <p>
              If you ask within 14 days of a charge (your first payment or a renewal), we will
              refund that charge in full, without asking why. Ask through the billing portal or
              the contact link below. A refunded plan ends straight away.
            </p>
          </section>

          <section className="privacy-section">
            <h2>4. Who charges you</h2>
            <p>
              Payments are handled by <strong>Polar</strong> (polar.sh), which acts as the
              merchant of record. That means Polar is the seller on your receipt, the charge on
              your statement comes from Polar, and Polar takes care of sales tax, VAT and GST.
              Wayline never sees or stores your card details.
            </p>
          </section>

          <section className="privacy-section">
            <h2>5. Acceptable use</h2>
            <p>Please don&apos;t use Wayline to:</p>
            <ul>
              <li>break the law, or harass, threaten or impersonate other people;</li>
              <li>put content in shared rooms or comments that you don&apos;t have the right to share;</li>
              <li>
                overload, probe or attack the service, or scrape or resell its routing, map or
                elevation data;
              </li>
              <li>get around plan limits or access controls such as locked rooms.</li>
            </ul>
            <p style={{ marginTop: 8 }}>
              We may remove content or suspend access that breaks these rules. Anyone with a room
              link can see that room, so don&apos;t put private information in one you share.
            </p>
          </section>

          <section className="privacy-section">
            <h2>6. Your routes</h2>
            <p>
              Routes, comments and files you create or import stay yours. You give us permission
              to store and process them only as needed to run Wayline for you and the people you
              share rooms with.
            </p>
          </section>

          <section className="privacy-section">
            <h2>7. The service is provided &quot;as is&quot;</h2>
            <p>
              Wayline is provided as is and as available. Routes, distances, elevation and maps
              come from third-party data and can be wrong or out of date. Always check that a
              route is safe, legal and open before you use it, and follow local rules and
              conditions. We don&apos;t promise the service will be uninterrupted or error-free,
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
            <h2>8. Changes to these terms</h2>
            <p>
              If we make a material change, we will update the date above and, for Pro
              subscribers, give notice before it affects a renewal. Using Wayline after a change
              means you accept the updated terms.
            </p>
          </section>

          <section className="privacy-section">
            <h2>9. Governing law</h2>
            <p className="terms-placeholder" data-placeholder="governing-law">
              <strong>Placeholder, to be confirmed by the owner:</strong> suggested wording is
              &quot;These terms are governed by the laws of Western Australia, Australia.&quot;
              This has not been confirmed.
            </p>
          </section>

          <section className="privacy-section">
            <h2>10. Contact</h2>
            <p>
              Questions about these terms, billing or refunds: contact us via the project
              repository at{' '}
              <a href="https://github.com/cpdis/wayline" target="_blank" rel="noreferrer">
                github.com/cpdis/wayline
              </a>
              . See also our <a href="/privacy">Privacy Policy</a>.
            </p>
          </section>
        </article>
      </div>
    </div>
  );
}
