import { useEffect, useState } from 'react';
import { Check, Clock, Sparkles, X } from 'lucide-react';
import {
  openBillingPortal,
  startCheckout,
  type BillingState,
  type ProFeature,
} from '../lib/entitlements';
import { describePlan, FEATURE_PROMPTS, formatOfferPrice, PRO_FEATURES } from '../lib/planCopy';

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
              <span style={{ fontSize: 12.5, color: 'var(--ink-500)' }}>USD per year</span>
              <span className="status-pill" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
                {offer.label}
              </span>
            </div>
          )}

          <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 7 }}>
            {included.map((f) => (
              <li
                key={f.text}
                style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12.5, color: 'var(--ink-800)', lineHeight: 1.4 }}
              >
                <Check size={14} style={{ color: 'var(--success)', flexShrink: 0, marginTop: 2 }} />
                <span>{f.text}</span>
              </li>
            ))}
          </ul>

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
              {plan.action === 'sign-in'
                ? plan.detail
                : 'Billed once a year. Cancel any time and keep Pro until the end of the year you paid for.'}{' '}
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
