import { Sparkles } from 'lucide-react';
import { openUpgrade, useBilling } from '../lib/entitlements';
import { describePlan } from '../lib/planCopy';

/**
 * One-row plan summary for account/settings surfaces: the current plan and a button that opens
 * the Wayline Pro dialog (upgrade for free accounts, "Manage subscription" for subscribers).
 * Renders nothing on hosts without billing, and nothing until the plan is known.
 */
export function AccountPlanSection() {
  const billing = useBilling();
  if (billing.loading || !billing.billingAvailable) return null;

  const plan = describePlan(billing);
  const buttonLabel =
    plan.action === 'manage' ? 'Manage subscription' : plan.action === 'sign-in' ? 'About Pro' : 'Upgrade';

  return (
    <div className="info-box account-plan-card">
      <div style={{ minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 500, color: 'var(--ink-800)' }}>
          <Sparkles size={13.5} style={{ color: 'var(--accent)', flexShrink: 0 }} />
          <span>Wayline Pro</span>
          {billing.signedIn && billing.planCode !== 'free' && (
            <span className={`status-pill ${plan.tone}`}>{plan.badge}</span>
          )}
        </div>
        <div className="field-hint">{plan.short}</div>
      </div>
      <button
        id="account-plan-btn"
        type="button"
        // Secondary on purpose: Save is the one primary action in Settings.
        className="hud-btn account-plan-btn"
        onClick={() => openUpgrade()}
      >
        {buttonLabel}
      </button>
    </div>
  );
}
