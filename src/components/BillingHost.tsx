import { Suspense, useEffect, useRef, useState } from 'react';
import {
  consumeCheckoutReturn,
  getBillingState,
  UPGRADE_EVENT,
  useBilling,
  waitForPro,
  type ProFeature,
} from '../lib/entitlements';
import { lazyWithReload } from '../lib/lazyWithReload';

const UpgradeModal = lazyWithReload(() =>
  import('./UpgradeModal').then((m) => ({ default: m.UpgradeModal }))
);

/** How long a "sign in to upgrade" hand-off waits for the sign-in before it is forgotten. */
const SIGN_IN_HANDOFF_MS = 10 * 60 * 1000;

interface BillingHostProps {
  onNotify: (message: string) => void;
  /** Opens the existing email-code sign-in UI (My Routes). */
  onRequestSignIn: () => void;
}

interface UpgradeRequest {
  feature?: ProFeature;
  /** True while the user is away signing in; the prompt returns once they are. */
  awaitingSignIn?: boolean;
}

/**
 * Always-mounted, renders nothing until needed: listens for `wayline:upgrade` (openUpgrade) and
 * shows the Wayline Pro dialog, and finishes the return from checkout. On hosts without billing
 * (404/503 from /api/me/entitlements) it never renders anything.
 */
export function BillingHost({ onNotify, onRequestSignIn }: BillingHostProps) {
  const billing = useBilling();
  const [request, setRequest] = useState<UpgradeRequest | null>(null);
  const handoffTimer = useRef<number | undefined>(undefined);
  const notifyRef = useRef(onNotify);
  useEffect(() => {
    notifyRef.current = onNotify;
  }, [onNotify]);
  useEffect(() => () => window.clearTimeout(handoffTimer.current), []);

  useEffect(() => {
    const onUpgrade = (event: Event) => {
      const current = getBillingState();
      // Known to have no billing here: there is nothing to show.
      if (!current.loading && !current.billingAvailable) return;
      const detail = (event as CustomEvent<{ feature?: ProFeature } | undefined>).detail;
      window.clearTimeout(handoffTimer.current);
      setRequest({ feature: detail?.feature });
    };
    window.addEventListener(UPGRADE_EVENT, onUpgrade);
    return () => window.removeEventListener(UPGRADE_EVENT, onUpgrade);
  }, []);

  // Back from the hosted checkout: the webhook may trail the redirect by a few seconds.
  useEffect(() => {
    if (!consumeCheckoutReturn()) return;
    notifyRef.current('Confirming your Wayline Pro payment…');
    void waitForPro().then((isPro) => {
      notifyRef.current(
        isPro
          ? 'Welcome to Wayline Pro. Thanks for backing Wayline!'
          : 'Payment received. Pro will switch on shortly; reload if it has not in a minute.'
      );
    });
  }, []);

  if (!request || billing.loading || !billing.billingAvailable) return null;
  // Away signing in: stay hidden until that succeeds.
  if (request.awaitingSignIn && !billing.signedIn) return null;

  return (
    <Suspense fallback={null}>
      <UpgradeModal
        billing={billing}
        feature={request.feature}
        onClose={() => setRequest(null)}
        onRequestSignIn={() => {
          setRequest({ feature: request.feature, awaitingSignIn: true });
          // Forgotten after a while, so a much later sign-in does not pop a dialog out of nowhere.
          window.clearTimeout(handoffTimer.current);
          handoffTimer.current = window.setTimeout(
            () => setRequest((current) => (current?.awaitingSignIn ? null : current)),
            SIGN_IN_HANDOFF_MS
          );
          onRequestSignIn();
        }}
      />
    </Suspense>
  );
}
