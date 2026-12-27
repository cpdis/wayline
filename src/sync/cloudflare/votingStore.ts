import {
  ERROR_VOTE_RATE_LIMITED,
  type VotesMessage,
} from '../../../shared/protocol';
import type { RoomAccessOutcome, RoomVotingState } from '../RoomContext';

/** How long an unanswered vote stays optimistic before it is given up on. */
const DEFAULT_VOTE_TIMEOUT_MS = 6000;

interface PendingVote {
  on: boolean;
  seq: number;
  resolve: (outcome: RoomAccessOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface VotingStore {
  /** Server state with this client's unconfirmed votes applied. Same reference until it changes. */
  getSnapshot: () => RoomVotingState;
  subscribe: (listener: () => void) => () => void;
  /** A votes frame arrived: the server's word replaces everything it confirms or contradicts. */
  applyServer: (message: VotesMessage) => void;
  /** The server refused a vote frame (`vote_*` error): the oldest unanswered vote is undone. */
  applyVoteError: (code: string, message: string) => void;
  /** The socket dropped: unanswered votes fail. The last known tallies stay on screen. */
  connectionLost: () => void;
  /**
   * Shows the vote at once and resolves when the server has confirmed or refused it. `send`
   * returns false when there is no open socket.
   */
  cast: (variantId: string, on: boolean, send: (variantId: string, on: boolean) => boolean) => Promise<RoomAccessOutcome>;
  destroy: () => void;
}

const fail = (code: 'unsupported' | 'rate_limited' | 'unavailable' | 'network', message: string): RoomAccessOutcome => ({
  ok: false,
  code,
  message,
});

/**
 * Voting state for one room session, with no React in it. It changes only when a votes frame
 * arrives or the user votes, never on presence traffic, so cursors cost it nothing.
 *
 * Optimistic UI: a cast vote is overlaid on the server's last state until the server's next
 * votes frame agrees with it (confirmed), a `vote_*` error arrives (refused), or it times out.
 * The server answers every vote frame, in order, with a votes frame (preceded by an error when
 * it refused), so the overlay can never outlive the truth.
 */
export function createVotingStore(options: { timeoutMs?: number } = {}): VotingStore {
  const timeoutMs = options.timeoutMs ?? DEFAULT_VOTE_TIMEOUT_MS;
  let supported = false;
  let server: VotesMessage = { enabled: false, tallies: {}, mine: [] };
  const pending = new Map<string, PendingVote>();
  /** Vote frames sent and not yet answered, oldest first. */
  let inFlight: { variantId: string; seq: number }[] = [];
  let seq = 0;
  let snapshot: RoomVotingState = { supported: false, enabled: false, tallies: {}, mine: [] };
  const listeners = new Set<() => void>();

  const publish = () => {
    let tallies = server.tallies;
    let mine = server.mine;
    if (server.enabled && pending.size > 0) {
      const mineSet = new Set(server.mine);
      const counts = new Map(Object.entries(server.tallies));
      for (const [variantId, vote] of pending) {
        if (mineSet.has(variantId) === vote.on) continue;
        const count = (counts.get(variantId) ?? 0) + (vote.on ? 1 : -1);
        if (count > 0) counts.set(variantId, count);
        else counts.delete(variantId);
        if (vote.on) mineSet.add(variantId);
        else mineSet.delete(variantId);
      }
      tallies = Object.fromEntries(counts);
      mine = [...mineSet];
    }
    snapshot = { supported, enabled: server.enabled, tallies, mine };
    for (const listener of listeners) listener();
  };

  const settle = (variantId: string, outcome: RoomAccessOutcome) => {
    const vote = pending.get(variantId);
    if (!vote) return;
    pending.delete(variantId);
    clearTimeout(vote.timer);
    vote.resolve(outcome);
  };

  const settleAll = (outcome: RoomAccessOutcome) => {
    for (const variantId of [...pending.keys()]) settle(variantId, outcome);
    inFlight = [];
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    applyServer: (message) => {
      supported = true;
      server = message;
      if (!message.enabled) {
        settleAll(fail('unsupported', 'Voting is not turned on for this route.'));
      } else {
        const mine = new Set(message.mine);
        for (const [variantId, vote] of [...pending]) {
          if (mine.has(variantId) === vote.on) settle(variantId, { ok: true });
        }
        inFlight = inFlight.filter((entry) => pending.get(entry.variantId)?.seq === entry.seq);
      }
      publish();
    },
    applyVoteError: (code, message) => {
      // Errors arrive in the order the frames were sent: this one answers the oldest.
      const refused = inFlight.shift();
      if (!refused || pending.get(refused.variantId)?.seq !== refused.seq) return;
      settle(refused.variantId, fail(code === ERROR_VOTE_RATE_LIMITED ? 'rate_limited' : 'unavailable', message));
      publish();
    },
    connectionLost: () => {
      if (pending.size === 0) return;
      settleAll(fail('network', 'Connection lost before your vote was recorded.'));
      publish();
    },
    cast: (variantId, on, send) => {
      if (!supported || !server.enabled) {
        return Promise.resolve(fail('unsupported', 'Voting is not turned on for this route.'));
      }
      if (!send(variantId, on)) {
        return Promise.resolve(fail('network', 'You are offline. Your vote was not recorded.'));
      }
      // A newer choice for the same option supersedes one still in flight.
      settle(variantId, { ok: true });
      const mySeq = ++seq;
      const promise = new Promise<RoomAccessOutcome>((resolve) => {
        const timer = setTimeout(() => {
          if (pending.get(variantId)?.seq !== mySeq) return;
          settle(variantId, fail('network', 'Your vote was not confirmed. Please try again.'));
          inFlight = inFlight.filter((entry) => entry.seq !== mySeq);
          publish();
        }, timeoutMs);
        pending.set(variantId, { on, seq: mySeq, resolve, timer });
      });
      inFlight.push({ variantId, seq: mySeq });
      publish();
      return promise;
    },
    destroy: () => {
      settleAll(fail('network', 'Left the room.'));
      listeners.clear();
    },
  };
}
