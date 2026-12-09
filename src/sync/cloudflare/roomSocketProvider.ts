import * as Y from 'yjs';
import {
  CLOSE_FRAME_TOO_LARGE,
  decodeServerFrame,
  encodePresenceFrame,
  encodeSyncFrame,
  encodeVoteFrame,
  KEEPALIVE_PING,
  MAX_FRAME_BYTES,
  SYNC_STEP1,
  SYNC_STEP2,
  SYNC_UPDATE,
  type RoomRole,
  type VotesMessage,
} from '../../../shared/protocol';

export type RoomSocketStatus = 'connecting' | 'connected' | 'reconnecting';

export interface RoomSocketError {
  code: string;
  message: string;
  /** False when reconnecting cannot help; the provider has stopped. */
  retryable: boolean;
}

/** The subset of the browser WebSocket the provider uses (lets tests supply a fake). */
export interface SocketLike {
  binaryType: string;
  readyState: number;
  onopen: (() => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

/** Lock state as the server reports it for this connection. */
export interface RoomAccessInfo {
  locked: boolean;
  isOwner: boolean;
}

export interface RoomSocketOptions {
  /**
   * The WebSocket URL, or a function resolving a fresh one for every (re)connection: room
   * tickets are single-use and last 60 seconds, so each attempt needs its own.
   */
  url: string | (() => Promise<string>);
  doc: Y.Doc;
  /** Serialised local presence, read at send time so a burst of changes costs one stringify. */
  getPresenceJson: () => string;
  onStatus: (status: RoomSocketStatus) => void;
  /** Fired once, when the first server state has been applied. */
  onSynced: () => void;
  /** A (re)connection was accepted: every previously known peer is gone, `peers` are present. */
  onHello: (connId: number, role: RoomRole, peers: number[], access: RoomAccessInfo) => void;
  onPresence: (connId: number, json: string) => void;
  onPeerLeave: (connId: number) => void;
  /** The socket dropped: nobody is known to be present any more. */
  onPeersLost: () => void;
  onRole: (role: RoomRole) => void;
  /** The room was locked or unlocked, or its ownership changed, while connected. */
  onRoomState?: (access: RoomAccessInfo) => void;
  /** Voting mode, tallies and this connection's own votes: after every hello and on every change. */
  onVotes?: (votes: VotesMessage) => void;
  onError: (error: RoomSocketError) => void;
  createSocket?: (url: string) => SocketLike;
  presenceThrottleMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  keepaliveMs?: number;
  random?: () => number;
}

const SOCKET_OPEN = 1;

/** Exponential backoff with jitter: a uniformly random delay in the upper half of the window. */
export function reconnectDelay(attempt: number, baseMs: number, maxMs: number, random: () => number): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 16));
  return Math.round(ceiling * (0.5 + random() * 0.5));
}

/**
 * Keeps a Y.Doc and the local presence in sync with a room Durable Object over one WebSocket.
 * Reconnects with backoff and re-syncs in both directions every time the socket opens, so edits
 * made while offline merge instead of being lost.
 */
export class RoomSocketProvider {
  private readonly opts: RoomSocketOptions;
  private readonly presenceThrottleMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly keepaliveMs: number;
  private readonly random: () => number;

  private socket: SocketLike | null = null;
  private status: RoomSocketStatus = 'connecting';
  private role: RoomRole = 'edit';
  private attempt = 0;
  private everSynced = false;
  private syncedThisConnection = false;
  private destroyed = false;
  private stopped = false;
  /** Bumped per connection attempt so a slow URL (ticket) lookup cannot open a stale socket. */
  private connectSeq = 0;

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPresenceSentAt = 0;
  private lastMessageAt = 0;

  constructor(options: RoomSocketOptions) {
    this.opts = options;
    this.presenceThrottleMs = options.presenceThrottleMs ?? 32;
    this.backoffBaseMs = options.backoffBaseMs ?? 500;
    this.backoffMaxMs = options.backoffMaxMs ?? 15_000;
    this.keepaliveMs = options.keepaliveMs ?? 25_000;
    this.random = options.random ?? Math.random;

    options.doc.on('update', this.handleDocUpdate);
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.handleOnline);
    }
    this.connect();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.opts.doc.off('update', this.handleDocUpdate);
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.handleOnline);
    }
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = socket.onclose = socket.onerror = socket.onmessage = null;
      try {
        socket.close(1000, 'Leaving room');
      } catch {
        // Already closed.
      }
    }
  }

  getRole(): RoomRole {
    return this.role;
  }

  /** Call whenever local presence changed; sends at most once per throttle window (leading + trailing). */
  notifyPresenceChanged(): void {
    if (this.presenceTimer !== null || !this.isOpen()) return;
    const wait = this.presenceThrottleMs - (Date.now() - this.lastPresenceSentAt);
    if (wait <= 0) {
      this.sendPresenceNow();
      return;
    }
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = null;
      this.sendPresenceNow();
    }, wait);
  }

  /**
   * Sends one vote frame. Unlike document updates this is sent whatever the role: the server
   * accepts votes from view sockets. False when there is no open socket (nothing is queued).
   */
  sendVote(variantId: string, on: boolean): boolean {
    if (!this.isOpen()) return false;
    this.send(encodeVoteFrame(variantId, on));
    return true;
  }

  private isOpen(): boolean {
    return this.socket !== null && this.socket.readyState === SOCKET_OPEN;
  }

  private setStatus(status: RoomSocketStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.opts.onStatus(status);
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    if (this.keepaliveTimer !== null) clearInterval(this.keepaliveTimer);
    if (this.presenceTimer !== null) clearTimeout(this.presenceTimer);
    this.reconnectTimer = this.keepaliveTimer = this.presenceTimer = null;
  }

  private connect(): void {
    if (this.destroyed || this.stopped) return;
    const seq = ++this.connectSeq;
    const { url } = this.opts;
    if (typeof url === 'string') {
      this.openSocket(url);
      return;
    }
    url().then(
      (resolved) => {
        if (seq === this.connectSeq && !this.destroyed && !this.stopped) this.openSocket(resolved);
      },
      () => {
        // No ticket (offline, rate limited, server error): retry with backoff like a failed socket.
        if (seq === this.connectSeq) this.scheduleReconnect();
      }
    );
  }

  private openSocket(url: string): void {
    const create = this.opts.createSocket ?? ((target: string) => new WebSocket(target) as unknown as SocketLike);
    let socket: SocketLike;
    try {
      socket = create(url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    this.syncedThisConnection = false;

    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.lastMessageAt = Date.now();
      // Step 1 of the handshake: ask for everything we are missing. The server answers with
      // SyncStep2 and (for editors) its own SyncStep1, which we answer with our missing edits.
      this.send(encodeSyncFrame(SYNC_STEP1, Y.encodeStateVector(this.opts.doc)));
      this.keepaliveTimer = setInterval(this.keepalive, this.keepaliveMs);
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.lastMessageAt = Date.now();
      if (event.data instanceof ArrayBuffer) this.handleFrame(new Uint8Array(event.data));
    };
    socket.onerror = () => {
      // Always followed by onclose, which owns the reconnect.
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.clearTimers();
      this.opts.onPeersLost();
      if (event.code === CLOSE_FRAME_TOO_LARGE) {
        // Reconnecting would resend the same oversized frame forever.
        this.stopped = true;
        this.opts.onError({
          code: 'frame_too_large',
          message: 'This change is too large to sync. Reload to continue from the last synced state.',
          retryable: false,
        });
        return;
      }
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.destroyed || this.stopped) return;
    this.setStatus(this.everSynced ? 'reconnecting' : 'connecting');
    const delay = reconnectDelay(this.attempt, this.backoffBaseMs, this.backoffMaxMs, this.random);
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private handleOnline = (): void => {
    if (this.reconnectTimer === null) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.attempt = 0;
    this.connect();
  };

  private keepalive = (): void => {
    const socket = this.socket;
    if (!socket) return;
    // Two missed pongs: the connection is dead even if the browser has not noticed.
    if (Date.now() - this.lastMessageAt > this.keepaliveMs * 2 + 5000) {
      try {
        socket.close(4000, 'Keepalive timeout');
      } catch {
        // Already closed.
      }
      return;
    }
    this.send(KEEPALIVE_PING);
  };

  private send(data: string | Uint8Array): void {
    if (!this.isOpen()) return;
    try {
      this.socket?.send(data);
    } catch {
      // The close event will trigger a reconnect and a full resync.
    }
  }

  private sendPresenceNow(): void {
    if (!this.isOpen()) return;
    this.lastPresenceSentAt = Date.now();
    this.send(encodePresenceFrame(this.opts.getPresenceJson()));
  }

  private sendPresenceImmediately(): void {
    if (this.presenceTimer !== null) {
      clearTimeout(this.presenceTimer);
      this.presenceTimer = null;
    }
    this.sendPresenceNow();
  }

  private handleDocUpdate = (update: Uint8Array, origin: unknown): void => {
    // Remote updates are applied with the provider as origin; viewers have nothing to send.
    if (origin === this || this.role !== 'edit') return;
    const frame = encodeSyncFrame(SYNC_UPDATE, update);
    if (frame.byteLength > MAX_FRAME_BYTES) {
      this.opts.onError({
        code: 'frame_too_large',
        message: 'A change was too large to sync.',
        retryable: true,
      });
      return;
    }
    this.send(frame);
  };

  private handleFrame(bytes: Uint8Array): void {
    const frame = decodeServerFrame(bytes);
    if (!frame) return;

    if (frame.type === 'sync') {
      if (frame.subType === SYNC_STEP1) {
        this.send(encodeSyncFrame(SYNC_STEP2, Y.encodeStateAsUpdate(this.opts.doc, frame.payload)));
        return;
      }
      try {
        Y.applyUpdate(this.opts.doc, frame.payload, this);
      } catch {
        return;
      }
      if (frame.subType === SYNC_STEP2 && !this.syncedThisConnection) {
        this.syncedThisConnection = true;
        this.attempt = 0;
        this.setStatus('connected');
        if (!this.everSynced) {
          this.everSynced = true;
          this.opts.onSynced();
        }
      }
      return;
    }

    if (frame.type === 'presence') {
      this.opts.onPresence(frame.connId, frame.json);
      return;
    }

    if (frame.type === 'votes') {
      this.opts.onVotes?.({ enabled: frame.enabled, tallies: frame.tallies, mine: frame.mine });
      return;
    }

    const message = frame.message;
    switch (message.kind) {
      case 'hello':
        this.role = message.role;
        this.opts.onHello(message.connId, message.role, message.peers, {
          locked: message.locked === true,
          isOwner: message.isOwner === true,
        });
        this.sendPresenceImmediately();
        break;
      case 'presence-request':
        this.sendPresenceImmediately();
        break;
      case 'peer-leave':
        this.opts.onPeerLeave(message.connId);
        break;
      case 'role-changed':
        this.role = message.role;
        this.opts.onRole(message.role);
        break;
      case 'room-state':
        this.opts.onRoomState?.({ locked: message.locked, isOwner: message.isOwner });
        break;
      case 'error':
        this.opts.onError({ code: message.code, message: message.message, retryable: message.retryable });
        break;
      case 'peer-join':
        // The newcomer's presence frame follows; nothing to show until then.
        break;
    }
  }
}
