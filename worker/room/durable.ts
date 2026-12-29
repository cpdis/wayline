import { DurableObject } from 'cloudflare:workers';
import * as Y from 'yjs';
import {
  CLOSE_FRAME_TOO_LARGE,
  CLOSE_POLICY_VIOLATION,
  encodeControlFrame,
  encodePresenceRelayFrame,
  encodeSyncFrame,
  encodeVotesFrame,
  ERROR_BAD_FRAME,
  ERROR_RATE_LIMITED,
  ERROR_DOC_TOO_LARGE,
  ERROR_FRAME_TOO_LARGE,
  ERROR_READ_ONLY,
  ERROR_VOTE_DISABLED,
  ERROR_VOTE_LIMIT,
  ERROR_VOTE_RATE_LIMITED,
  ERROR_VOTE_UNKNOWN_VARIANT,
  KEEPALIVE_PING,
  KEEPALIVE_PONG,
  SYNC_STEP1,
  SYNC_STEP2,
  SYNC_UPDATE,
  type ControlMessage,
  type RoomRole,
} from '../../shared/protocol';
import { TurnQueue } from '../../api/_fossgis';
import { roomDocToJson } from '../../shared/roomDoc';
import { isValidRoomId, USER_ID_PATTERN } from '../../shared/roomId';
import {
  freshBudget,
  MAX_ROOM_SOCKETS,
  PRESENCE_LIMITS,
  SYNC_REQUEST_LIMITS,
  take,
  takeUpdate,
  type SocketBudget,
} from './budget';
import type { RoomEnv } from './access';
import {
  decideSocketRole,
  isOwnerAction,
  lockStateOf,
  type OwnerDenial,
  type RoomLockState,
  type SocketFacts,
} from './accessPolicy';
import { applyOwnerAction, digestsEqual, RoomAccessStore, sha256Hex } from './accessStore';
import type { RoomAccessProbe, RoomOwnerOutcome, RoomVotingOutcome } from './routes';
import { randomToken } from './ticket';
import { classifyInboundFrame } from './inbound';
import { fetchLiveblocksStorage } from './liveblocksBridge';
import { PersistedRoomDoc, RoomPersistence } from './persistence';
import { HISTORY_IDLE_MS, RouteHistory } from './history';
import { snapshotFromDoc, type RouteVersionAuthor } from '../../shared/routeHistory';
import { generateViewId, viewIndexStub } from './viewLinks';
import {
  initializeFromLiveblocks,
  initializeNewRoom,
  initializeViaBridge,
  isRoomInitialized,
  META_MIGRATED,
} from './roomInit';
import {
  decideVotingAction,
  isVotableVariant,
  isVotingAction,
  observeVariantRemovals,
  takeVoteToken,
  variantIdsToDrop,
  VoteStore,
  voterKeyOf,
  votesMessageFor,
  type VoteBucket,
  type VotingDenial,
} from './votes';

/** Survives hibernation via serializeAttachment; must stay far below the 2 KB attachment limit. */
interface SocketAttachment {
  connId: number;
  userId: string;
  role: RoomRole;
  /**
   * Phase 2 facts the role is re-derived from whenever the lock changes. Absent on sockets
   * accepted before Phase 2, which then count as anonymous.
   */
  verified?: boolean;
  tokenGen?: number | null;
  viewOnly?: boolean;
  /** Rate limit for this socket's vote frames (votes.takeVoteToken). */
  voteBucket?: VoteBucket;
}

function factsOf(attachment: SocketAttachment): SocketFacts {
  return {
    userId: attachment.userId,
    verified: attachment.verified === true,
    tokenGen: typeof attachment.tokenGen === 'number' ? attachment.tokenGen : null,
    viewOnly: attachment.viewOnly === true,
  };
}

const HEX_SHA256 = /^[0-9a-f]{64}$/;
const TICKET_ID = /^[A-Za-z0-9_-]{16,64}$/;

const OWNER_DENIALS: Record<OwnerDenial, string> = {
  not_owner: 'Only the owner of this route can do this.',
  pro_required: 'Wayline Pro required',
  creator_secret_required: 'Only the person who created this route can claim it.',
  lock_to_claim: 'Limit editing to become the owner.',
  not_sole_editor:
    'This route has no recorded creator. It can be claimed only by the one signed-in person who has edited it here.',
};

const VOTING_DENIALS: Record<VotingDenial, string> = {
  not_owner: 'Only the owner of this route can change voting.',
  pro_required: 'Wayline Pro required',
  not_in_room: 'Open this route while signed in to change voting.',
};

const MAX_IMPORT_BYTES = 16 * 1024 * 1024;
const NO_STORE = { 'Cache-Control': 'no-store' };

/** Key under which a room keeps its read-only link id (viewLinks.ts). */
const VIEW_ID_KEY = 'viewLinkId';
/** Key under which a `view:<viewId>` index object keeps the room it stands for. */
const VIEW_TARGET_KEY = 'viewTarget';

/** One instance per room (`env.ROUTE_ROOMS.idFromName(roomId)`), plus `view:<viewId>` index objects and the one `gate:fossgis` object. */
export class RouteRoomDO extends DurableObject<RoomEnv> {
  /** In-memory only: rebuilt lazily from SQLite after every wake from hibernation. */
  private room: PersistedRoomDoc | null = null;
  private access: RoomAccessStore | null = null;
  private votes: VoteStore | null = null;
  private history: RouteHistory | null = null;
  /** Whether an alarm is known to be set (in memory only; re-checked after hibernation). */
  private alarmKnown = false;
  /** Latest presence name and colour per connection, for history attribution. */
  private readonly presenceNames = new Map<number, { name: string; color: string; at: number }>();
  private readonly fossgisTurns = new TurnQueue();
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
      case '/access':
        return this.handleAccessProbe(request);
      case '/owner':
        return this.handleOwner(request);
      case '/voting':
        return this.handleVoting(request);
      case '/import':
        return this.handleImport(request);
      case '/export':
        return this.handleExport();
      case '/viewlink':
        return this.handleViewLink(url);
      case '/view-target':
        return this.handleViewTarget(request);
      case '/fossgis-turn':
        // Only on the `gate:fossgis` object (worker/lib/fossgisGate.ts). In memory: it is evicted
        // only when idle, long after the last turn has passed.
        return Response.json({ waitMs: this.fossgisTurns.take(Date.now()) }, { headers: NO_STORE });
      case '/second-person':
        return this.handleSecondPerson(request);
      case '/history':
        return this.handleHistory(request);
      default:
        return Response.json({ error: 'Not found' }, { status: 404 });
    }
  }

  /**
   * POST /viewlink?room=<id>: this room's read-only link id, minted on first use (viewLinks.ts).
   * Concurrent first requests share one mint, because the index write yields to other events.
   */
  private async handleViewLink(url: URL): Promise<Response> {
    const roomId = url.searchParams.get('room') ?? '';
    if (!isValidRoomId(roomId)) return Response.json({ error: 'Invalid room identifier' }, { status: 400 });
    if (!this.isInitialized()) {
      return Response.json({ error: 'Room not found', code: 'room_not_found' }, { status: 404, headers: NO_STORE });
    }
    const existing = await this.ctx.storage.get<string>(VIEW_ID_KEY);
    if (typeof existing === 'string') return Response.json({ viewId: existing }, { headers: NO_STORE });
    this.viewMint ??= this.mintViewId(roomId).finally(() => {
      this.viewMint = null;
    });
    try {
      return Response.json({ viewId: await this.viewMint }, { headers: NO_STORE });
    } catch (err) {
      console.error('Could not mint a view link', err);
      return Response.json({ error: 'Could not create a view link' }, { status: 503, headers: NO_STORE });
    }
  }

  /**
   * POST /second-person: `first` is true once in the room's life, so the visit counter adds one
   * per route however many people open it (worker/visits). Only the fact is kept, not who.
   */
  private handleSecondPerson(request: Request): Response {
    if (request.method !== 'POST') return Response.json({ error: 'Method not allowed' }, { status: 405 });
    if (!this.isInitialized()) return Response.json({ error: 'Room not found' }, { status: 404, headers: NO_STORE });
    return Response.json({ first: this.getAccess().claimSecondPerson() }, { headers: NO_STORE });
  }

  private viewMint: Promise<string> | null = null;

  private async mintViewId(roomId: string): Promise<string> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const viewId = generateViewId();
      // The index first: a view id the room hands out must already resolve.
      const res = await viewIndexStub(this.env, viewId).fetch(
        new Request('https://room.internal/view-target', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomId }),
        })
      );
      await res.body?.cancel();
      if (res.status === 409) continue;
      if (!res.ok) throw new Error(`View index answered ${res.status}`);
      await this.ctx.storage.put(VIEW_ID_KEY, viewId);
      return viewId;
    }
    throw new Error('No free view id');
  }

  /**
   * On an index object (`view:<viewId>`, never a room): GET answers the room the view id stands
   * for (404 when none), POST records it once. Never touches the room document.
   */
  private async handleViewTarget(request: Request): Promise<Response> {
    const current = await this.ctx.storage.get<string>(VIEW_TARGET_KEY);
    if (request.method === 'GET') {
      return typeof current === 'string'
        ? Response.json({ roomId: current }, { headers: NO_STORE })
        : Response.json({ error: 'Not found' }, { status: 404, headers: NO_STORE });
    }
    if (request.method !== 'POST') return Response.json({ error: 'Method not allowed' }, { status: 405 });
    let body: { roomId?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: 'Malformed JSON body' }, { status: 400 });
    }
    if (!isValidRoomId(body.roomId)) return Response.json({ error: 'Invalid room identifier' }, { status: 400 });
    if (typeof current === 'string') {
      return current === body.roomId
        ? Response.json({ roomId: current }, { headers: NO_STORE })
        : Response.json({ error: 'View id taken' }, { status: 409, headers: NO_STORE });
    }
    await this.ctx.storage.put(VIEW_TARGET_KEY, body.roomId);
    return Response.json({ roomId: body.roomId }, { headers: NO_STORE });
  }

  /** Synchronous lazy hydration: SQLite reads never yield, so no other event can interleave. */
  private getRoom(): PersistedRoomDoc {
    if (!this.room) {
      const room = new PersistedRoomDoc(new RoomPersistence(this.ctx.storage));
      room.onUpdate((update, origin) => {
        this.broadcast(encodeSyncFrame(SYNC_UPDATE, update), origin);
      });
      // Votes follow the document, not a client's word: a deleted variant loses its votes, and
      // an adopt (seen as a document change) also resets Main's, whose content was replaced.
      observeVariantRemovals(room.doc, (removals) => {
        if (this.getVotes().dropVariants(variantIdsToDrop(removals)) > 0) this.broadcastVotes();
      });
      this.room = room;
    }
    return this.room;
  }

  /** Ownership and lock state: always read from SQLite, so nothing is lost to hibernation. */
  private getAccess(): RoomAccessStore {
    if (!this.access) this.access = new RoomAccessStore(this.ctx.storage, this.getRoom().persistence);
    return this.access;
  }

  /** Voting mode and votes: always read from SQLite, so nothing is lost to hibernation. */
  private getVotes(): VoteStore {
    if (!this.votes) this.votes = new VoteStore(this.ctx.storage, this.getRoom().persistence);
    return this.votes;
  }

  private getHistory(): RouteHistory {
    if (!this.history) this.history = new RouteHistory(this.ctx.storage);
    return this.history;
  }

  /** Who wrote on this socket: the verified account or anonymous id, with their presence name. */
  private authorOf(attachment: SocketAttachment): RouteVersionAuthor {
    const presence = this.presenceNames.get(attachment.connId);
    return {
      userId: attachment.userId,
      verified: attachment.verified === true,
      name: presence?.name || (attachment.verified === true ? 'Signed-in user' : 'Guest'),
      color: presence?.color ?? '#64748B',
    };
  }

  private rememberPresence(connId: number, payload: Uint8Array): void {
    const known = this.presenceNames.get(connId);
    const now = Date.now();
    if (known && now - known.at < 30_000) return;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(payload)) as { name?: unknown; color?: unknown };
      const name = typeof parsed.name === 'string' ? parsed.name.trim().slice(0, 32) : '';
      const color =
        typeof parsed.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(parsed.color) ? parsed.color : '#64748B';
      this.presenceNames.set(connId, { name, color, at: now });
    } catch {
      // Not JSON: keep what we had.
    }
  }

  /** Called before an update is applied: the room's first-ever change records how it looked before. */
  private ensureBaseline(): void {
    const history = this.getHistory();
    if (history.hasAnyVersion() || !this.isInitialized()) return;
    const snapshot = snapshotFromDoc(this.getRoom().doc);
    if (snapshot.waypoints.length === 0) return;
    history.recordBaselineSync(snapshot, Date.now());
  }

  private noteHistoryWrite(attachment: SocketAttachment): void {
    const history = this.getHistory();
    const now = Date.now();
    const opened = history.noteWrite(this.authorOf(attachment), now);
    if (opened || !this.alarmKnown) {
      this.alarmKnown = true;
      const due = history.dueAt() ?? now + HISTORY_IDLE_MS;
      void this.ctx.storage.getAlarm().then((existing) => {
        if (existing === null || existing > due) return this.ctx.storage.setAlarm(due);
        return undefined;
      });
    }
  }

  /** Closes the open edit session as a version (skipped when the route did not change). */
  private async closeHistorySession(now: number): Promise<void> {
    const history = this.getHistory();
    const pending = history.getPending();
    if (!pending) return;
    if (!this.isInitialized()) {
      history.clearPending(now);
      return;
    }
    const snapshot = snapshotFromDoc(this.getRoom().doc);
    const intent = history.takeRestoreIntent(now);
    history.clearPending(now);
    await history.record(snapshot, intent ? 'restore' : 'auto', pending.authors, now, intent);
  }

  async alarm(): Promise<void> {
    this.alarmKnown = false;
    const history = this.getHistory();
    const due = history.dueAt();
    if (due === null) return;
    const now = Date.now();
    if (now < due) {
      this.alarmKnown = true;
      await this.ctx.storage.setAlarm(due);
      return;
    }
    await this.closeHistorySession(now);
  }

  /**
   * Worker-only: POST /history {action: 'list' | 'get' | 'before-restore', id?}. Reading needs only
   * what opening the room needs; the Worker refuses `before-restore` through a view link.
   */
  private async handleHistory(request: Request): Promise<Response> {
    let body: { action?: unknown; id?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: 'Malformed JSON body' }, { status: 400 });
    }
    if (!this.isInitialized()) {
      return Response.json({ error: 'Room not found', code: 'room_not_found' }, { status: 404, headers: NO_STORE });
    }
    const history = this.getHistory();
    const id = typeof body.id === 'number' && Number.isSafeInteger(body.id) && body.id > 0 ? body.id : null;
    switch (body.action) {
      case 'list':
        return Response.json(
          { versions: history.list(), editing: history.getPending() !== null },
          { headers: NO_STORE }
        );
      case 'get': {
        const found = id === null ? null : await history.get(id);
        if (!found) return Response.json({ error: 'Version not found' }, { status: 404, headers: NO_STORE });
        return Response.json({ version: found.info, snapshot: found.snapshot }, { headers: NO_STORE });
      }
      case 'before-restore': {
        if (id === null || !(await history.get(id))) {
          return Response.json({ error: 'Version not found' }, { status: 404, headers: NO_STORE });
        }
        const now = Date.now();
        // Close whatever was being edited, then keep the current route as its own version.
        await this.closeHistorySession(now);
        const snapshot = snapshotFromDoc(this.getRoom().doc);
        await history.record(snapshot, 'before-restore', [], now);
        history.setRestoreIntent(id, now);
        return Response.json({ ok: true }, { headers: NO_STORE });
      }
      default:
        return Response.json({ error: 'Unknown history action' }, { status: 400, headers: NO_STORE });
    }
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
    // Every parameter below was set by the Worker from a verified ticket (worker/room/router.ts).
    const genParam = url.searchParams.get('gen');
    const tokenGen = genParam !== null && /^\d{1,15}$/.test(genParam) ? Number(genParam) : null;
    const facts: SocketFacts = {
      userId,
      verified: url.searchParams.get('verified') === '1',
      tokenGen,
      viewOnly: url.searchParams.get('viewOnly') === '1',
    };

    // A ticket is good for one connection: spend it before anything else can happen.
    const ticketId = url.searchParams.get('ticketId');
    if (ticketId !== null) {
      const expiresAt = Number(url.searchParams.get('ticketExp'));
      if (!TICKET_ID.test(ticketId) || !Number.isSafeInteger(expiresAt)) {
        return Response.json({ error: 'Invalid room request' }, { status: 400 });
      }
      if (!this.getAccess().consumeTicket(ticketId, expiresAt)) {
        return Response.json(
          { error: 'This room ticket was already used', code: 'ticket_replayed' },
          { status: 401, headers: NO_STORE }
        );
      }
    }

    const existedBefore = this.isInitialized();
    if (!(await this.ensureInitialized(roomId))) {
      return Response.json(
        { error: 'This route is still being migrated. Please retry shortly.', retryable: true },
        { status: 503, headers: { ...NO_STORE, 'Retry-After': '5' } }
      );
    }

    const room = this.getRoom();
    const access = this.getAccess();
    // D2: whoever creates a brand-new room may later claim it. Migrated rooms record no secret.
    const creatorHash = url.searchParams.get('creator') ?? '';
    if (
      !existedBefore &&
      HEX_SHA256.test(creatorHash) &&
      room.persistence.getMeta(META_MIGRATED) !== '1'
    ) {
      access.recordCreatorSecret(creatorHash);
    }

    // The ticket's role is advisory: the lock may have changed since it was issued.
    const state = lockStateOf(access.read());
    const { role, isOwner } = decideSocketRole(state, facts);

    const peers = this.ctx.getWebSockets();
    if (peers.length >= MAX_ROOM_SOCKETS) {
      return Response.json(
        { error: 'Too many people are on this route right now. Please try again shortly.', retryable: true },
        { status: 503, headers: { ...NO_STORE, 'Retry-After': '30' } }
      );
    }
    const peerIds = peers.map((ws) => this.attachmentOf(ws)?.connId).filter((id) => id !== undefined);

    const attachment: SocketAttachment = { connId: allocateConnId(peerIds), role, ...facts };
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);

    server.send(
      encodeControlFrame({
        kind: 'hello',
        connId: attachment.connId,
        role,
        peers: peerIds,
        locked: state.locked,
        isOwner,
      })
    );
    // Voting state right after hello, for every role. A client from before voting ignores it.
    this.sendVotes(server, attachment);
    // Only editors are asked for their state: a viewer is never sent SyncStep1.
    if (role === 'edit') {
      server.send(encodeSyncFrame(SYNC_STEP1, Y.encodeStateVector(room.doc)));
    }
    // Presence lives only in clients (nothing survives hibernation), so ask peers to re-announce.
    this.broadcast(encodeControlFrame({ kind: 'peer-join', connId: attachment.connId }), server);
    this.broadcast(encodeControlFrame({ kind: 'presence-request' }), server);

    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Worker-only: the room's lock state plus whether a presented edit token is the current one.
   * The token is hashed first; the read that follows is synchronous.
   */
  private async handleAccessProbe(request: Request): Promise<Response> {
    let body: { editToken?: unknown; presentUserId?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: 'Malformed JSON body' }, { status: 400 });
    }
    const tokenHash = typeof body.editToken === 'string' ? await sha256Hex(body.editToken) : null;

    const state = this.getAccess().read();
    const probe: RoomAccessProbe = {
      initialized: this.isInitialized(),
      state: lockStateOf(state),
      tokenGen: digestsEqual(state.editTokenHash, tokenHash) ? state.editTokenGen : null,
    };
    if (typeof body.presentUserId === 'string') {
      const userId = body.presentUserId;
      // Only a verified socket counts: an anonymous one may declare any id.
      probe.present = this.ctx.getWebSockets().some((ws) => {
        const attachment = this.attachmentOf(ws);
        return attachment?.verified === true && attachment.userId === userId;
      });
    }
    return Response.json(probe, { headers: NO_STORE });
  }

  /**
   * Worker-only: lock, unlock, invite (rotate), claim or release. `userId` and `isPro` were
   * verified by the Worker; the rules live in accessPolicy.decideOwnerAction.
   */
  private async handleOwner(request: Request): Promise<Response> {
    let body: { action?: unknown; userId?: unknown; isPro?: unknown; creatorSecret?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: 'Malformed JSON body' }, { status: 400 });
    }
    const { action, userId } = body;
    if (!isOwnerAction(action) || typeof userId !== 'string' || !USER_ID_PATTERN.test(userId)) {
      return Response.json({ error: 'Invalid owner request' }, { status: 400 });
    }
    // All hashing happens before the state is read, so the section below never yields.
    const creatorSecretHash =
      typeof body.creatorSecret === 'string' ? await sha256Hex(body.creatorSecret) : null;
    const token = action === 'invite' ? randomToken(32) : null;
    const tokenHash = token ? await sha256Hex(token) : null;

    if (!this.isInitialized()) {
      return Response.json(
        { error: 'This route has not been opened yet.', code: 'room_not_found' },
        { status: 404, headers: NO_STORE }
      );
    }
    const result = applyOwnerAction(
      this.getAccess(),
      { userId, isPro: body.isPro === true, creatorSecretHash },
      action,
      tokenHash
    );
    if (!result.ok) {
      return Response.json(
        { error: OWNER_DENIALS[result.code], code: result.code },
        { status: result.status, headers: NO_STORE }
      );
    }
    const state = lockStateOf(result.state);
    this.enforceAccess(state);
    const outcome: RoomOwnerOutcome = { state, claimed: result.claimed, token };
    return Response.json(outcome, { headers: NO_STORE });
  }

  /**
   * Worker-only: turn voting on or off, or clear the votes. `userId` and `isPro` were verified by
   * the Worker; whether that user is in the room is established here, from the live sockets. The
   * rules live in votes.decideVotingAction.
   */
  private async handleVoting(request: Request): Promise<Response> {
    let body: { action?: unknown; userId?: unknown; isPro?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: 'Malformed JSON body' }, { status: 400 });
    }
    const { action, userId } = body;
    if (!isVotingAction(action) || typeof userId !== 'string' || !USER_ID_PATTERN.test(userId)) {
      return Response.json({ error: 'Invalid voting request' }, { status: 400 });
    }
    // No await below: read, decide and write cannot interleave with another event.
    if (!this.isInitialized()) {
      return Response.json(
        { error: 'This route has not been opened yet.', code: 'room_not_found' },
        { status: 404, headers: NO_STORE }
      );
    }
    const votes = this.getVotes();
    // Only a verified socket counts: an anonymous one may declare any id, including this user's.
    const inRoom = this.ctx.getWebSockets().some((ws) => {
      const attachment = this.attachmentOf(ws);
      return attachment?.verified === true && attachment.userId === userId;
    });
    const decision = decideVotingAction(
      { ownerUserId: this.getAccess().read().ownerUserId, enabledBy: votes.enabledBy() },
      { userId, isPro: body.isPro === true, inRoom },
      action
    );
    if (!decision.ok) {
      return Response.json(
        { error: VOTING_DENIALS[decision.code], code: decision.code },
        { status: decision.status, headers: NO_STORE }
      );
    }
    let cleared = 0;
    if (action === 'clear') cleared = votes.clear();
    else votes.setEnabled(action === 'enable', userId);
    this.broadcastVotes();
    const outcome: RoomVotingOutcome = { enabled: votes.isEnabled(), cleared };
    return Response.json(outcome, { headers: NO_STORE });
  }

  /**
   * Records one vote frame under the identity on the socket (never anything in the frame) and
   * tells everyone the new tallies. Whatever happens, the sender is sent the current state, so
   * an optimistic client always converges on what the room actually holds.
   */
  private handleVote(ws: WebSocket, attachment: SocketAttachment, variantId: string, on: boolean): void {
    const now = Date.now();
    const taken = takeVoteToken(attachment.voteBucket, now);
    const next: SocketAttachment = { ...attachment, voteBucket: taken.bucket };
    ws.serializeAttachment(next);
    if (!taken.allowed) {
      this.sendError(ws, ERROR_VOTE_RATE_LIMITED, 'You are voting too fast. Try again in a moment.', true);
      this.sendVotes(ws, next);
      return;
    }
    if (!isVotableVariant(this.getRoom().doc, variantId)) {
      this.sendError(ws, ERROR_VOTE_UNKNOWN_VARIANT, 'That alternative no longer exists.', false);
      this.sendVotes(ws, next);
      return;
    }
    const result = this.getVotes().cast(voterKeyOf(factsOf(next)), variantId, on, now);
    if (result === 'added' || result === 'removed') {
      this.broadcastVotes();
      return;
    }
    if (result !== 'unchanged') {
      this.sendError(ws, ERROR_VOTE_LIMIT, 'This route has reached its vote limit.', false);
    }
    this.sendVotes(ws, next);
  }

  private voteSnapshot() {
    const votes = this.getVotes();
    if (!votes.isEnabled()) return null;
    const { doc } = this.getRoom();
    return votes.snapshot((variantId) => isVotableVariant(doc, variantId));
  }

  /** Voting mode, tallies and this socket's own votes, to one socket. */
  private sendVotes(ws: WebSocket, attachment: SocketAttachment): void {
    try {
      ws.send(encodeVotesFrame(votesMessageFor(this.voteSnapshot(), voterKeyOf(factsOf(attachment)))));
    } catch {
      // Socket already gone.
    }
  }

  /** The same to every socket, each with its own votes. Sent only when something changed. */
  private broadcastVotes(): void {
    const snapshot = this.voteSnapshot();
    // Most sockets have no vote of their own (always so while voting is off): encode that once.
    let shared: Uint8Array | null = null;
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = this.attachmentOf(ws);
      if (!attachment) continue;
      const message = votesMessageFor(snapshot, voterKeyOf(factsOf(attachment)));
      try {
        if (message.mine.length > 0) ws.send(encodeVotesFrame(message));
        else ws.send((shared ??= encodeVotesFrame(message)));
      } catch {
        // A socket mid-close.
      }
    }
  }

  /**
   * A3.6: applies the current lock state to every connected socket without waiting for a
   * reconnect. A socket whose role changes gets its attachment rewritten (so the change survives
   * hibernation) and a `role-changed` frame; from then on the inbound filter drops a downgraded
   * socket's SyncStep2 / Update frames. Everyone is told the new lock state.
   */
  private enforceAccess(state: RoomLockState): void {
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = this.attachmentOf(ws);
      if (!attachment) continue;
      const { role, isOwner } = decideSocketRole(state, factsOf(attachment));
      try {
        if (role !== attachment.role) {
          ws.serializeAttachment({ ...attachment, role } satisfies SocketAttachment);
          ws.send(encodeControlFrame({ kind: 'role-changed', role }));
          // A new editor was never asked for its state; ask now so both sides converge.
          if (role === 'edit') {
            ws.send(encodeSyncFrame(SYNC_STEP1, Y.encodeStateVector(this.getRoom().doc)));
          }
        }
        ws.send(encodeControlFrame({ kind: 'room-state', locked: state.locked, isOwner }));
      } catch {
        // A socket mid-close: nothing to enforce.
      }
    }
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
        // Admin diagnostics: the stored tallies are reported even while voting is off.
        voting: initialized
          ? {
              enabled: this.getVotes().isEnabled(),
              tallies: this.getVotes().snapshot((id) => isVotableVariant(room.doc, id)).tallies,
            }
          : null,
      },
      { headers: NO_STORE }
    );
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Text frames are keepalives handled by the auto-response; anything else textual is ignored.
    if (typeof message === 'string') return;
    const attachment = this.attachmentOf(ws);
    if (!attachment) return;

    const action = classifyInboundFrame(attachment.role, new Uint8Array(message), undefined, () =>
      this.getVotes().isEnabled()
    );
    switch (action.kind) {
      case 'reject-too-large':
        this.sendError(ws, ERROR_FRAME_TOO_LARGE, 'Frame exceeds the 1 MB limit.', false);
        ws.close(CLOSE_FRAME_TOO_LARGE, 'Frame too large');
        return;
      case 'drop':
        if (action.reason === 'read-only') {
          this.sendError(ws, ERROR_READ_ONLY, 'This route is view-only for you.', false);
        } else if (action.reason === 'voting-disabled') {
          // A client that missed voting being turned off: tell it, and show it the current state.
          this.sendError(ws, ERROR_VOTE_DISABLED, 'Voting is not turned on for this route.', false);
          this.sendVotes(ws, attachment);
        }
        return;
      case 'vote':
        this.handleVote(ws, attachment, action.variantId, action.on);
        return;
      case 'sync-step1': {
        // Each answer encodes the whole document: a client needs one per connection.
        if (!take(this.budgetOf(ws).syncRequest, SYNC_REQUEST_LIMITS, 1, Date.now())) return;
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
        // Dropping an update would leave this client out of step, so a flood ends the connection
        // instead: the client reconnects with backoff and resyncs.
        if (!takeUpdate(this.budgetOf(ws), action.update.byteLength, Date.now())) {
          this.sendError(ws, ERROR_RATE_LIMITED, 'Too many changes too quickly. Reconnecting.', true);
          ws.close(CLOSE_POLICY_VIOLATION, 'Too many updates');
          return;
        }
        this.ensureBaseline();
        const result = this.getRoom().applyUpdate(action.update, ws);
        if (result === 'applied') {
          if (attachment.verified === true) this.noteVerifiedEditor(attachment.userId);
          this.noteHistoryWrite(attachment);
        }
        if (result === 'too-large') {
          this.sendError(ws, ERROR_DOC_TOO_LARGE, 'This route has reached its size limit.', false);
        } else if (result === 'invalid') {
          this.sendError(ws, ERROR_BAD_FRAME, 'Malformed document update.', false);
        }
        return;
      }
      case 'presence':
        // Every presence frame is sent to every peer: excess ones are dropped (it is ephemeral).
        if (!take(this.budgetOf(ws).presence, PRESENCE_LIMITS, 1, Date.now())) return;
        this.rememberPresence(attachment.connId, action.payload);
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
    this.presenceNames.delete(attachment.connId);
    this.broadcast(encodeControlFrame({ kind: 'peer-leave', connId: attachment.connId }), ws);
  }

  private readonly budgets = new WeakMap<WebSocket, SocketBudget>();
  private budgetOf(ws: WebSocket): SocketBudget {
    let budget = this.budgets.get(ws);
    if (!budget) {
      budget = freshBudget(Date.now());
      this.budgets.set(ws, budget);
    }
    return budget;
  }

  /** Who has edited, for claiming rooms without a creator secret (accessPolicy.decideOwnerAction). */
  private readonly knownEditors = new Set<string>();
  private noteVerifiedEditor(userId: string): void {
    if (this.knownEditors.has(userId)) return;
    this.knownEditors.add(userId);
    this.getAccess().recordVerifiedEditor(userId);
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
