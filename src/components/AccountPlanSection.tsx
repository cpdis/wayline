import { ChevronRight } from 'lucide-react';
import { openUpgrade, useBilling } from '../lib/entitlements';
import { describePlan } from '../lib/planCopy';

/**
 * Plan line for Settings: the plan in words and one left-aligned link that opens the Wayline Pro
 * dialog ("Manage subscription" for subscribers, "Upgrade to Pro" for free accounts). Renders
 * nothing on hosts without billing, and nothing until the plan is known. `onLeave` closes the
 * dialog this sits in before the Pro dialog opens.
 */
export function AccountPlanSection({ onLeave }: { onLeave?: () => void }) {
  const billing = useBilling();
  if (billing.loading || !billing.billingAvailable) return null;

  const plan = describePlan(billing);
  const label =
    plan.action === 'manage' ? 'Manage subscription' : plan.action === 'sign-in' ? 'See Wayline Pro' : 'Upgrade to Pro';

  return (
    <div className="account-plan">
      <div className="field-hint">{billing.signedIn ? plan.short : `Wayline Pro: ${plan.short.toLowerCase()}`}</div>
      <button id="account-plan-btn" type="button" className="settings-link-btn" onClick={() => {
          onLeave?.();
          openUpgrade();
        }}>
        <span>{label}</span>
        <ChevronRight size={14} />
      </button>
    </div>
  );
}
