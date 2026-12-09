import { DurableObject } from 'cloudflare:workers';
import * as Y from 'yjs';
import {
  CLOSE_FRAME_TOO_LARGE,
  encodeControlFrame,
  encodePresenceRelayFrame,
  encodeSyncFrame,
  ERROR_BAD_FRAME,
  ERROR_DOC_TOO_LARGE,
  ERROR_FRAME_TOO_LARGE,
  ERROR_READ_ONLY,
  KEEPALIVE_PING,
  KEEPALIVE_PONG,
  SYNC_STEP1,
  SYNC_STEP2,
  SYNC_UPDATE,
  type ControlMessage,
  type RoomRole,
} from '../../shared/protocol';
import { roomDocToJson } from '../../shared/roomDoc';
import { isValidRoomId, USER_ID_PATTERN } from '../../shared/roomId';
import type { RoomEnv } from './access';
import { classifyInboundFrame } from './inbound';
import { fetchLiveblocksStorage } from './liveblocksBridge';
import { PersistedRoomDoc, RoomPersistence } from './persistence';
import {
  initializeFromLiveblocks,
  initializeNewRoom,
  initializeViaBridge,
  isRoomInitialized,
  META_MIGRATED,
} from './roomInit';

/** Survives hibernation via serializeAttachment; must stay far below the 2 KB attachment limit. */
interface SocketAttachment {
  connId: number;
  userId: string;
  role: RoomRole;
}

const MAX_IMPORT_BYTES = 16 * 1024 * 1024;
const NO_STORE = { 'Cache-Control': 'no-store' };

/** One instance per room (`env.ROUTE_ROOMS.idFromName(roomId)`). */
export class RouteRoomDO extends DurableObject<RoomEnv> {
  /** In-memory only: rebuilt lazily from SQLite after every wake from hibernation. */
  private room: PersistedRoomDoc | null = null;
  private initialized = false;
  /** Diagnostic only: changes whenever the object was evicted (hibernation) and woken again. */
  private readonly startedAt = Date.now();

  constructor(ctx: DurableObjectState, env: RoomEnv) {
    super(ctx, env);
    // Runs on every wake, so keep it cheap. Keepalive pings are answered without waking the DO.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(KEEPALIVE_PING, KEEPALIVE_PONG));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    switch (url.pathname) {
      case '/ws':
        return this.handleConnect(request, url);
      case '/import':
        return this.handleImport(request);
      case '/export':
        return this.handleExport();
      default:
        return Response.json({ error: 'Not found' }, { status: 404 });
    }
  }

  /** Synchronous lazy hydration: SQLite reads never yield, so no other event can interleave. */
  private getRoom(): PersistedRoomDoc {
    if (!this.room) {
      const room = new PersistedRoomDoc(new RoomPersistence(this.ctx.storage));
      room.onUpdate((update, origin) => {
        this.broadcast(encodeSyncFrame(SYNC_UPDATE, update), origin);
      });
      this.room = room;
    }
    return this.room;
  }

  private isInitialized(): boolean {
    if (!this.initialized) this.initialized = isRoomInitialized(this.getRoom());
    return this.initialized;
  }

  /** Makes sure the room has its first document before any socket is accepted. */
  private async ensureInitialized(roomId: string): Promise<boolean> {
    if (this.isInitialized()) return true;

    const secret = this.env.LIVEBLOCKS_SECRET_KEY?.trim() ?? '';
    if (!secret) {
      initializeNewRoom(this.getRoom(), roomId);
      return this.isInitialized();
    }

    // The only await in initialisation: hold every other event until the bridge settles.
    await this.ctx.blockConcurrencyWhile(async () => {
      const outcome = await initializeViaBridge(this.getRoom(), roomId, () =>
        fetchLiveblocksStorage(roomId, secret, liveblocksApiBase(this.env))
      );
      if (!outcome.initialized) {
        console.warn('Liveblocks bridge did not initialise room', roomId, outcome.detail);
      }
    });
    return this.isInitialized();
  }

  private async handleConnect(request: Request, url: URL): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'Expected a WebSocket upgrade' }, { status: 426 });
    }
    const roomId = url.searchParams.get('room') ?? '';
    const userId = url.searchParams.get('uid') ?? '';
    if (!isValidRoomId(roomId) || !USER_ID_PATTERN.test(userId)) {
      return Response.json({ error: 'Invalid room request' }, { status: 400 });
    }
    const role: RoomRole = url.searchParams.get('role') === 'view' ? 'view' : 'edit';

    if (!(await this.ensureInitialized(roomId))) {
      return Response.json(
        { error: 'This room is still being migrated. Please retry shortly.', retryable: true },
        { status: 503, headers: { ...NO_STORE, 'Retry-After': '5' } }
      );
    }

    const room = this.getRoom();
    const peers = this.ctx.getWebSockets();
    const peerIds = peers.map((ws) => this.attachmentOf(ws)?.connId).filter((id) => id !== undefined);

    const attachment: SocketAttachment = { connId: allocateConnId(peerIds), userId, role };
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);

    server.send(encodeControlFrame({ kind: 'hello', connId: attachment.connId, role, peers: peerIds }));
    // Only editors are asked for their state: a viewer is never sent SyncStep1.
    if (role === 'edit') {
      server.send(encodeSyncFrame(SYNC_STEP1, Y.encodeStateVector(room.doc)));
    }
    // Presence lives only in clients (nothing survives hibernation), so ask peers to re-announce.
    this.broadcast(encodeControlFrame({ kind: 'peer-join', connId: attachment.connId }), server);
    this.broadcast(encodeControlFrame({ kind: 'presence-request' }), server);

    return new Response(null, { status: 101, webSocket: client });
  }

  private async handleImport(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const roomId = url.searchParams.get('room') ?? '';
    if (request.method !== 'POST' || !isValidRoomId(roomId)) {
      return Response.json({ error: 'Invalid import request' }, { status: 400 });
    }
    const raw = await request.text();
    if (raw.length > MAX_IMPORT_BYTES) {
      return Response.json({ error: 'Import payload too large' }, { status: 413 });
    }
    let storage: unknown;
    try {
      storage = JSON.parse(raw);
    } catch {
      return Response.json({ error: 'Malformed JSON body' }, { status: 400 });
    }

    // Checked after the body is read, with no await before the write, so nothing can interleave.
    if (this.isInitialized()) {
      return Response.json(
        { imported: false, error: 'already_initialized' },
        { status: 409, headers: NO_STORE }
      );
    }
    try {
      initializeFromLiveblocks(this.getRoom(), roomId, storage);
    } catch {
      return Response.json({ error: 'Storage is not a JSON object' }, { status: 400 });
    }
    this.initialized = true;
    const doc = roomDocToJson(this.getRoom().doc);
    return Response.json(
      {
        imported: true,
        waypoints: doc.waypointOrder.length,
        variants: Object.keys(doc.variants).length,
        comments: Object.keys(doc.comments).length,
        segments: Object.keys(doc.segmentCache).length,
      },
      { headers: NO_STORE }
    );
  }

  private handleExport(): Response {
    const initialized = this.isInitialized();
    const room = this.getRoom();
    return Response.json(
      {
        initialized,
        instanceStartedAt: this.startedAt,
        migratedFromLiveblocks: room.persistence.getMeta(META_MIGRATED) === '1',
        connections: this.ctx.getWebSockets().length,
        persistence: room.persistence.getStats(),
        doc: initialized ? roomDocToJson(room.doc) : null,
      },
      { headers: NO_STORE }
    );
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Text frames are keepalives handled by the auto-response; anything else textual is ignored.
    if (typeof message === 'string') return;
    const attachment = this.attachmentOf(ws);
    if (!attachment) return;

    const action = classifyInboundFrame(attachment.role, new Uint8Array(message));
    switch (action.kind) {
      case 'reject-too-large':
        this.sendError(ws, ERROR_FRAME_TOO_LARGE, 'Frame exceeds the 1 MB limit.', false);
        ws.close(CLOSE_FRAME_TOO_LARGE, 'Frame too large');
        return;
      case 'drop':
        if (action.reason === 'read-only') {
          this.sendError(ws, ERROR_READ_ONLY, 'This room is view-only for you.', false);
        }
        return;
      case 'sync-step1': {
        let reply: Uint8Array;
        try {
          reply = Y.encodeStateAsUpdate(this.getRoom().doc, action.stateVector);
        } catch {
          this.sendError(ws, ERROR_BAD_FRAME, 'Malformed state vector.', false);
          return;
        }
        ws.send(encodeSyncFrame(SYNC_STEP2, reply));
        return;
      }
      case 'apply-update': {
        const result = this.getRoom().applyUpdate(action.update, ws);
        if (result === 'too-large') {
          this.sendError(ws, ERROR_DOC_TOO_LARGE, 'This room has reached its size limit.', false);
        } else if (result === 'invalid') {
          this.sendError(ws, ERROR_BAD_FRAME, 'Malformed document update.', false);
        }
        return;
      }
      case 'presence':
        // The connection id comes from the socket, never from the payload, so it cannot be spoofed.
        this.broadcast(encodePresenceRelayFrame(attachment.connId, action.payload), ws);
        return;
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.announceLeave(ws);
    try {
      // 1005/1006 are reserved and cannot be echoed back.
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // Already closed.
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.announceLeave(ws);
    try {
      ws.close(1011, 'Socket error');
    } catch {
      // Already closed.
    }
  }

  private announceLeave(ws: WebSocket): void {
    const attachment = this.attachmentOf(ws);
    if (!attachment) return;
    this.broadcast(encodeControlFrame({ kind: 'peer-leave', connId: attachment.connId }), ws);
  }

  private attachmentOf(ws: WebSocket): SocketAttachment | null {
    try {
      return (ws.deserializeAttachment() as SocketAttachment | null) ?? null;
    } catch {
      return null;
    }
  }

  private sendError(ws: WebSocket, code: string, message: string, retryable: boolean): void {
    const frame: ControlMessage = { kind: 'error', code, message, retryable };
    try {
      ws.send(encodeControlFrame(frame));
    } catch {
      // Socket already gone.
    }
  }

  /** Sends to every accepted socket except `except` (the sender, or the socket being closed). */
  private broadcast(frame: Uint8Array, except?: unknown): void {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try {
        ws.send(frame);
      } catch {
        // A socket mid-close: its own close event announces the leave.
      }
    }
  }
}

/**
 * Local e2e only: lets the bridge be exercised against a fake Liveblocks on loopback.
 * Any non-loopback value is ignored, so the secret key can never be sent elsewhere.
 */
function liveblocksApiBase(env: RoomEnv): string | undefined {
  const override = env.ROOM_TEST_LIVEBLOCKS_BASE?.trim();
  if (!override) return undefined;
  try {
    const { hostname, protocol } = new URL(override);
    if (protocol === 'http:' && (hostname === '127.0.0.1' || hostname === 'localhost')) return override;
  } catch {
    // Ignore a malformed override.
  }
  return undefined;
}

/** A random 31-bit id not held by any live socket (no storage write, safe across hibernation). */
function allocateConnId(taken: number[]): number {
  const used = new Set(taken);
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    const id = (buf[0] ?? 0) >>> 1;
    if (id !== 0 && !used.has(id)) return id;
  }
}
