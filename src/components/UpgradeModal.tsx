import { useEffect, useState } from 'react';
import { Check, X } from 'lucide-react';
import {
  openBillingPortal,
  startCheckout,
  type BillingState,
  type ProFeature,
} from '../lib/entitlements';
import {
  describePlan,
  FEATURE_PROMPTS,
  formatOfferPrice,
  PRO_FEATURE_GROUPS,
  PRO_FEATURES,
  proHighlights,
} from '../lib/planCopy';

interface UpgradeModalProps {
  billing: BillingState;
  /** The Pro-only control that opened the prompt, if any. */
  feature?: ProFeature;
  onClose: () => void;
  /** Hands over to the existing email-code sign-in (My Routes). */
  onRequestSignIn: () => void;
}

/**
 * Wayline Pro: the upgrade prompt for free and signed-out users, and the plan summary with
 * "Manage subscription" for subscribers. Rendered by BillingHost only where billing exists.
 */
export function UpgradeModal({ billing, feature, onClose, onRequestSignIn }: UpgradeModalProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const plan = describePlan(billing);
  const offer = billing.activeOffer;
  const hasPlan = billing.signedIn && billing.planCode !== 'free';
  const canBuy = plan.action !== 'manage';

  const handleAction = async () => {
    if (plan.action === 'sign-in') {
      onRequestSignIn();
      return;
    }
    setError(null);
    setBusy(true);
    try {
      // Both navigate away on success; the page comes back through the return URL.
      await (plan.action === 'manage' ? openBillingPortal() : startCheckout());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong. Please try again.');
      setBusy(false);
    }
  };

  const included = PRO_FEATURES.filter((f) => !f.comingSoon);
  const comingSoon = PRO_FEATURES.filter((f) => f.comingSoon);

  const fullList = (
    <div className="pro-feature-groups">
      {PRO_FEATURE_GROUPS.map((group) => {
        const lines = included.filter((f) => f.group === group);
        if (lines.length === 0) return null;
        return (
          <div key={group} className="pro-feature-group">
            <div className="pro-feature-group-head">{group}</div>
            <ul>
              {lines.map((f) => {
                const highlighted = Boolean(feature && f.features.includes(feature));
                return (
                  <li key={f.text} className={highlighted ? 'highlighted' : undefined}>
                    <Check size={14} aria-hidden="true" />
                    <span>{f.text}</span>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
      {comingSoon.length > 0 && (
        <div className="field-hint">Coming to Pro: {comingSoon.map((f) => f.text).join(', ')}</div>
      )}
    </div>
  );

  // Free and signed-out: four benefits (the one that opened the dialog first), the price, one
  // button and the renewal terms. The full list folds away.
  if (canBuy) {
    return (
      <div className="modal-backdrop" onClick={onClose}>
        <div
          className="modal-card upgrade-card"
          role="dialog"
          aria-modal="true"
          aria-label="Wayline Pro"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="modal-header">
            <h2>Wayline Pro</h2>
            <button type="button" className="hud-btn icon-only" onClick={onClose} aria-label="Close">
              <X size={16} />
            </button>
          </div>

          <div className="modal-body upgrade-body">
            {hasPlan && <div className="field-hint">{plan.detail}</div>}
            <ul className="upgrade-highlights">
              {proHighlights(feature).map((line) => (
                <li key={line}>
                  <Check size={15} aria-hidden="true" />
                  <span>{line}</span>
                </li>
              ))}
            </ul>
            <details className="upgrade-all">
              <summary>See all {included.length} Pro features</summary>
              {fullList}
            </details>

            {offer && (
              <div className="upgrade-price">
                <span className="upgrade-price-num">{formatOfferPrice(offer.priceUsd)}</span>
                <span className="upgrade-price-per">USD a year</span>
              </div>
            )}

            {error && (
              <div role="alert" style={{ fontSize: 12, color: 'var(--danger)' }}>
                {error}
              </div>
            )}

            <button
              id="upgrade-primary-btn"
              type="button"
              className="hud-btn primary upgrade-cta"
              disabled={busy}
              onClick={() => void handleAction()}
            >
              <span>
                {busy ? 'Opening…' : plan.action === 'upgrade' && offer ? 'Upgrade to Pro' : plan.actionLabel}
              </span>
            </button>
            <div className="upgrade-reassure">
              {offer?.planCode === 'founding_999' ? 'Renews yearly at this price.' : 'Renews yearly.'} Cancel any
              time.
            </div>
            {feature && <span className="visually-hidden">{FEATURE_PROMPTS[feature]}</span>}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        style={{ maxWidth: 440 }}
        role="dialog"
        aria-modal="true"
        aria-label="Wayline Pro"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <h2>Wayline Pro</h2>
            {hasPlan && plan.tone === 'warn' && (
              <span className={`status-pill ${plan.tone}`}>{plan.badge}</span>
            )}
          </div>
          <button type="button" className="hud-btn icon-only" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <div className="modal-body" style={{ gap: 14 }}>
          {feature && !billing.isPro && (
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink-950)', lineHeight: 1.45 }}>
              {FEATURE_PROMPTS[feature]}
            </div>
          )}

          {hasPlan && (
            <div className="sync-card">
              <div className="field-hint">{plan.detail}</div>
            </div>
          )}

          {fullList}

          {error && (
            <div role="alert" style={{ fontSize: 12, color: 'var(--danger)' }}>
              {error}
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="hud-btn" style={{ height: 34 }} onClick={onClose}>
            Close
          </button>
          <button
            id="upgrade-primary-btn"
            type="button"
            className="hud-btn primary"
            style={{ height: 34 }}
            disabled={busy}
            onClick={() => void handleAction()}
          >
            <span>{busy ? 'Opening…' : plan.actionLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
