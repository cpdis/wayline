import type { BillingState, ProFeature } from './entitlements';

/**
 * Words for the plan UI (UpgradeModal, AccountPlanSection). Pure, so every subscription state has
 * a test. Principle: a plan ending never takes anything away, and the copy says so.
 */

export type PlanAction =
  /** Start a checkout (never subscribed, or the old subscription has fully ended). */
  | 'upgrade'
  /** Open the billing portal (payment method, invoices, cancel, resume). */
  | 'manage'
  /** Sign in first. */
  | 'sign-in';

export interface PlanSummary {
  tone: 'ok' | 'warn' | 'muted';
  /** Short state for a pill: "Active", "Cancelled", "Payment due", "Free", "Ended". */
  badge: string;
  title: string;
  detail: string;
  /** One short line for compact rows (settings). */
  short: string;
  action: PlanAction;
  actionLabel: string;
}

/** Names of plans a user may already hold. What is for sale comes from `activeOffer` instead. */
const PLAN_NAMES: Record<BillingState['planCode'], string> = {
  free: 'Free',
  founding_999: 'Founding member',
  standard_1499: 'Pro',
};

export function formatPlanDate(iso: string | null, month: 'long' | 'short' = 'long'): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month, day: 'numeric' });
}

export function formatOfferPrice(priceUsd: number): string {
  return `$${priceUsd.toFixed(2)}`;
}

const KEEPS_EVERYTHING =
  'Nothing is deleted: every route, folder and tag stays, and you can still open, edit and export them.';

export function describePlan(billing: BillingState): PlanSummary {
  const offer = billing.activeOffer;
  const offerLabel = offer ? `Upgrade for ${formatOfferPrice(offer.priceUsd)} USD a year` : 'Upgrade';

  if (!billing.signedIn) {
    return {
      tone: 'muted',
      badge: 'Free',
      title: 'Wayline Pro',
      detail: 'Sign in to upgrade. No password: we email you an 8-digit code.',
      short: 'Unlimited routes, view-only links and more',
      action: 'sign-in',
      actionLabel: 'Sign in to continue',
    };
  }

  const planName = PLAN_NAMES[billing.planCode];

  if (billing.isPro) {
    if (billing.status === 'cancelled' || billing.cancelAtPeriodEnd) {
      const until = formatPlanDate(billing.endsAt);
      const untilShort = formatPlanDate(billing.endsAt, 'short');
      return {
        tone: 'warn',
        badge: 'Cancelled',
        title: 'Wayline Pro',
        detail: `Your plan is cancelled and stays active${until ? ` until ${until}` : ' until the end of the period you paid for'}. ${KEEPS_EVERYTHING} You can resume before then to keep your price.`,
        short: untilShort ? `Active until ${untilShort}` : 'Active until the period ends',
        action: 'manage',
        actionLabel: 'Manage subscription',
      };
    }
    if (billing.status === 'past_due') {
      return {
        tone: 'warn',
        badge: 'Payment due',
        title: 'Wayline Pro',
        detail:
          'Your renewal payment did not go through. Pro stays on for a few days while it is retried. Update your payment method to keep it.',
        short: 'Renewal payment needs attention',
        action: 'manage',
        actionLabel: 'Update payment method',
      };
    }
    const renews = formatPlanDate(billing.renewsAt);
    const renewsShort = formatPlanDate(billing.renewsAt, 'short');
    return {
      tone: 'ok',
      badge: billing.status === 'on_trial' ? 'Trial' : 'Active',
      title: 'Wayline Pro',
      detail: `${renews ? `Renews on ${renews}.` : 'Renews yearly.'}${
        billing.planCode === 'founding_999' ? ' Your Founding member price is kept at every renewal.' : ''
      }`,
      short: renewsShort ? `${planName}, renews ${renewsShort}` : planName,
      action: 'manage',
      actionLabel: 'Manage subscription',
    };
  }

  // Not Pro from here on.
  if (billing.planCode !== 'free' && ['past_due', 'unpaid', 'paused'].includes(billing.status)) {
    // The subscription still exists at the provider: fix it there instead of buying a second one.
    return {
      tone: 'warn',
      badge: billing.status === 'paused' ? 'Paused' : 'Payment due',
      title: 'Wayline Pro',
      detail:
        billing.status === 'paused'
          ? `Your plan is paused, so Pro features are off for now. ${KEEPS_EVERYTHING} Resume it any time.`
          : `Your renewal payment did not go through, so Pro features are off for now. ${KEEPS_EVERYTHING} Update your payment method to switch them back on.`,
      short: billing.status === 'paused' ? 'Paused. Your routes are kept' : 'Payment due. Your routes are kept',
      action: 'manage',
      actionLabel: billing.status === 'paused' ? 'Manage subscription' : 'Update payment method',
    };
  }

  if (billing.planCode !== 'free') {
    const ended = formatPlanDate(billing.endsAt);
    return {
      tone: 'muted',
      badge: 'Ended',
      title: 'Your Wayline Pro plan has ended',
      detail: `${ended ? `It ended on ${ended}. ` : ''}${KEEPS_EVERYTHING} New routes sync up to the free limit until you renew.`,
      short: 'Plan ended. Your routes are kept',
      action: 'upgrade',
      actionLabel: offer ? `Renew for ${formatOfferPrice(offer.priceUsd)} USD a year` : 'Renew',
    };
  }

  return {
    tone: 'muted',
    badge: 'Free',
    title: 'Free plan',
    detail: `Planning together, GPX export and Send to Garmin are free. ${
      billing.savedRouteLimit === null ? '' : `Up to ${billing.savedRouteLimit} routes sync to your account.`
    }`.trim(),
    short: billing.savedRouteLimit === null ? 'Free plan' : `Free plan, syncs up to ${billing.savedRouteLimit} routes`,
    action: 'upgrade',
    actionLabel: offerLabel,
  };
}

/** Why the prompt opened, when a Pro-only control triggered it. */
export const FEATURE_PROMPTS: Record<ProFeature, string> = {
  'view-only-links': 'View-only links and choosing who can edit are part of Wayline Pro.',
  'route-library': 'Unlimited saved routes with folders, tags and search are part of Wayline Pro.',
  'route-import': 'Importing GPX, FIT and TCX files is part of Wayline Pro.',
  'garmin-sync': 'Keeping Garmin connected across your devices is part of Wayline Pro. Send to Garmin itself stays free.',
  'poi-overlay': 'Water, toilets and cafes on the map are part of Wayline Pro.',
  'route-coloring': 'Colouring the route by gradient is part of Wayline Pro.',
  'pace-card': 'Pace cards are part of Wayline Pro.',
  voting: 'Turning on voting is part of Wayline Pro. Everyone on the route can vote for free.',
  heatmaps: 'Personal and group heatmaps are part of Wayline Pro.',
  'loop-generator': 'Generating loops is part of Wayline Pro.',
};

export interface ProFeatureLine {
  text: string;
  /** Not built yet: listed separately so nobody pays for something they cannot use today. */
  comingSoon: boolean;
  /** Heading the line sits under in the Pro dialog. */
  group: ProFeatureGroup;
  /** The gated control(s) this line covers: highlighted when one of them opened the dialog. */
  features: readonly ProFeature[];
}

export type ProFeatureGroup = 'Plan routes' | 'Plan together' | 'Your routes' | 'On the map';
export const PRO_FEATURE_GROUPS: readonly ProFeatureGroup[] = [
  'Plan routes',
  'Plan together',
  'Your routes',
  'On the map',
];

/**
 * The Pro column of the plan's tier table (docs/plans/cloudflare-and-pro-plan.md, Part B 3.1,
 * as amended in Part A). "Included now" is exactly what has shipped; later waves stay listed as
 * on the way. Distance markers are free for everyone, so they are not listed here.
 */
export const PRO_FEATURES: readonly ProFeatureLine[] = [
  {
    text: 'Loops of any distance, from any start',
    comingSoon: false,
    group: 'Plan routes',
    features: ['loop-generator'],
  },
  {
    text: 'GPX, FIT and TCX import',
    comingSoon: false,
    group: 'Plan routes',
    features: ['route-import'],
  },
  { text: 'Pace cards with splits and arrival times', comingSoon: false, group: 'Plan routes', features: ['pace-card'] },
  { text: 'Personal and group heatmaps', comingSoon: false, group: 'Plan routes', features: ['heatmaps'] },
  {
    text: 'View-only links and edit invites',
    comingSoon: false,
    group: 'Plan together',
    features: ['view-only-links'],
  },
  { text: 'Voting on alternatives', comingSoon: false, group: 'Plan together', features: ['voting'] },
  {
    text: 'Unlimited saved routes, folders and tags',
    comingSoon: false,
    group: 'Your routes',
    features: ['route-library'],
  },
  {
    text: 'Garmin connected on all your devices',
    comingSoon: false,
    group: 'Your routes',
    features: ['garmin-sync'],
  },
  { text: 'Water, toilets and cafes on the map', comingSoon: false, group: 'On the map', features: ['poi-overlay'] },
  { text: 'Route coloured by gradient', comingSoon: false, group: 'On the map', features: ['route-coloring'] },
];

/** The four lines the Pro dialog shows up front; the rest fold into "See all". */
const HIGHLIGHT_ORDER: readonly ProFeature[] = ['route-library', 'route-import', 'pace-card', 'view-only-links'];

const SHORT_LINES: Record<ProFeature, string> = {
  'route-library': 'Unlimited routes, folders and tags',
  'route-import': 'GPX, FIT and TCX import',
  'pace-card': 'Pace cards and heatmaps',
  heatmaps: 'Personal and group heatmaps',
  'view-only-links': 'View-only links and voting',
  voting: 'Voting on alternatives',
  'garmin-sync': 'Garmin connected on all your devices',
  'poi-overlay': 'Water, toilets and cafes on the map',
  'route-coloring': 'Route coloured by gradient',
  'loop-generator': 'Loops from any start',
};

/** Up to four short benefit lines, the triggering feature first. */
export function proHighlights(feature?: ProFeature): string[] {
  const order = feature ? [feature, ...HIGHLIGHT_ORDER.filter((f) => f !== feature)] : [...HIGHLIGHT_ORDER];
  // Heatmaps share a line with pace cards; voting shares one with view-only links.
  const merged = order.map((f) => (f === 'heatmaps' ? 'pace-card' : f === 'voting' ? 'view-only-links' : f));
  const lines = [...new Set(merged)].map((f) => SHORT_LINES[f]);
  return lines.slice(0, 4);
}
