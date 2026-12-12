import { useEffect, useState } from 'react';
import { Check, Clock, Sparkles, X } from 'lucide-react';
import {
  openBillingPortal,
  startCheckout,
  type BillingState,
  type ProFeature,
} from '../lib/entitlements';
import {
  DEFAULT_PRO_HEADLINE,
  describePlan,
  FEATURE_HEADLINES,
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
        <div className="field-hint" style={{ display: 'flex', gap: 6 }}>
          <Clock size={13} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>On the way, included with Pro: {comingSoon.map((f) => f.text).join(' · ')}</span>
        </div>
      )}
    </div>
  );

  // Free and signed-out: a focused paywall. Headline from the control that opened it, four
  // benefits, the price, one button, and what stays free. The full list folds away.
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
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Sparkles size={17} style={{ color: 'var(--accent)' }} />
              <h2>Wayline Pro</h2>
            </div>
            <button type="button" className="hud-btn icon-only" onClick={onClose} aria-label="Close">
              <X size={16} />
            </button>
          </div>

          <div className="modal-body upgrade-body">
            <h3 className="upgrade-headline">{feature ? FEATURE_HEADLINES[feature] : DEFAULT_PRO_HEADLINE}</h3>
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
                <span className="status-pill upgrade-offer-pill">{offer.label}</span>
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
              Planning together, GPX export and Send to Garmin stay free.{' '}
              {plan.action === 'sign-in'
                ? 'No password: we email you an 8-digit code. Renews yearly, cancel any time.'
                : 'Renews each year. Cancel any time and keep Pro to the end of the year you paid for.'}
              {offer?.planCode === 'founding_999' && ' The Founding member price stays at every renewal.'}
            </div>
            <button type="button" className="upgrade-not-now" onClick={onClose}>
              Not now
            </button>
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
            <Sparkles size={17} style={{ color: 'var(--accent)' }} />
            <h2>Wayline Pro</h2>
            {hasPlan && (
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
              <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--ink-950)' }}>{plan.title}</div>
              <div className="field-hint" style={{ marginTop: 3 }}>
                {plan.detail}
              </div>
            </div>
          )}

          {canBuy && offer && (
            <div style={{ display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: 8 }}>
              <span
                className="mono"
                style={{ fontSize: 26, fontWeight: 700, letterSpacing: '-0.03em', color: 'var(--ink-950)' }}
              >
                {formatOfferPrice(offer.priceUsd)}
              </span>
              <span style={{ fontSize: 12.5, color: 'var(--ink-500)' }}>USD/year</span>
              <span className="status-pill" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
                {offer.label}
              </span>
            </div>
          )}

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
          </div>

          {comingSoon.length > 0 && (
            <div className="info-box" style={{ padding: '10px 12px' }}>
              <div
                style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600, color: 'var(--ink-800)', marginBottom: 5 }}
              >
                <Clock size={13} />
                <span>On the way, included with Pro</span>
              </div>
              <div className="field-hint">{comingSoon.map((f) => f.text).join(' · ')}</div>
            </div>
          )}

          {canBuy && (
            <div className="field-hint">
              Planning together, GPX export and Send to Garmin stay free for everyone.
              {offer?.planCode === 'founding_999' &&
                ' The Founding member price is kept at every renewal for as long as you stay subscribed.'}
            </div>
          )}

          {error && (
            <div role="alert" style={{ fontSize: 12, color: 'var(--danger)' }}>
              {error}
            </div>
          )}
        </div>

        {canBuy && (
          <div className="upgrade-terms-note">
            {plan.action === 'sign-in'
              ? 'No password: we email you an 8-digit code. Renews yearly, cancel any time.'
              : 'Renews automatically each year. Cancel any time and keep Pro until the end of the year you paid for.'}
          </div>
        )}
        <div className="modal-footer">
          <button type="button" className="hud-btn" style={{ height: 34 }} onClick={onClose}>
            {canBuy ? 'Not now' : 'Close'}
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
