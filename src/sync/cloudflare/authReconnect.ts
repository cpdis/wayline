/**
 * When signing in or out mid-session, the room socket must be reopened once so its ticket carries
 * the new identity (ownership, Pro). This is the decision, kept pure so it can be driven by the
 * real entitlements store in tests.
 *
 * It reconnects only when: the plan has finished loading, the room is synced, the server issues
 * tickets at all, the socket's verified identity differs from the client's signed-in state, and
 * this exact transition has not already been answered. The last rule is what stops a loop when the
 * server will not verify the user (e.g. it lacks Supabase settings): one attempt, then it settles.
 */
export interface AuthReconnectInput {
  /** `useEntitlements().loading` */
  authLoading: boolean;
  /** `useEntitlements().signedIn` */
  signedIn: boolean;
  /** The room session has the document. */
  synced: boolean;
  /** The server issued a ticket for the current socket (false: local dev without tickets). */
  ticketed: boolean;
  /** The server verified a signed-in user on the current socket. */
  ticketSignedIn: boolean;
}

export function createAuthReconnectGate(): (input: AuthReconnectInput) => boolean {
  let lastAnswered: boolean | null = null;
  return (input) => {
    if (input.authLoading || !input.synced) return false;
    if (!input.ticketed || input.ticketSignedIn === input.signedIn) return false;
    if (lastAnswered === input.signedIn) return false;
    lastAnswered = input.signedIn;
    return true;
  };
}
