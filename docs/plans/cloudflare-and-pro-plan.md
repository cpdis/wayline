# Wayline — Cloudflare + Pro Plan, v2 (reviewed 2026-12-08)

> **How to read this file.** Part A is the review outcome: amendments that **supersede any conflicting text in Part B**. Part B is the original plan, unchanged. Repo baseline reviewed: `main@c971fd4` (one commit after `99f8110`).

# Part A — Amendments from review

## A0. Open decisions for the owner

| # | Decision | Default being built while waiting |
|---|---|---|
| D1 | **Billing provider.** Lemon Squeezy stopped accepting sign-ups and shuts down 2027-03-31. | **Decided 2026-12-08: Polar** (merchant of record, about 4% + $0.40), behind a thin `BillingProvider` interface. Wherever Part B says Lemon Squeezy, read Polar: two annual products (Founding $9.99, Standard $14.99), `POLAR_ACCESS_TOKEN`, `POLAR_WEBHOOK_SECRET`, `POLAR_ACTIVE_PRODUCT_ID`, `POLAR_PRO_PRODUCT_IDS`. |
| D2 | **Room ownership for locking.** Rooms are anonymous today, so "owner" is undefined. | New rooms record a creator secret (kept in the creator's browser); the creator, once signed in with Pro, claims ownership. Rooms with no creator secret (all migrated rooms) are claimed by the first signed-in Pro user who locks them. |
| D3 | **Saved-route limit.** The current client cap is 100 and nothing is enforced server-side; the plan says 10. | Free = 10 *cloud-synced* routes, enforced in Postgres; rows above 10 that already exist stay readable, editable and deletable. Device-local lists (signed out) keep working as today. |

## A1. Phase 1 — rollout safety (new)

1. **The Phase 1 PR must be safe to merge while Vercel is still live.** Vercel auto-deploys `main`; a SPA that only speaks the Durable Object WebSocket would break production on merge. Therefore:
   - Keep `api/*`, `vercel.json` and the Liveblocks adapter intact in Phase 1.
   - Transport is chosen at build time by `VITE_SYNC_TRANSPORT` (`cloudflare` | unset). Vercel builds keep Liveblocks; Cloudflare builds set `cloudflare`.
   - The Worker **imports the existing `api/*.ts` handlers** (they already use Fetch `Request`/`Response`; `process.env` is populated from bindings under `nodejs_compat`), so both platforms run one copy of the endpoint code. Platform-specific parts (rate limit, client IP, PNG rasteriser) sit behind small shims.
   - Liveblocks/Vercel removal (deps, `api/liveblocks-auth.ts`, `vercel.json`, badge CSS, Setup-modal key field) is a separate cleanup PR after the rollback window.
2. **Rollback is lossy after cutover.** Edits made on Durable Objects are not written back to Liveblocks. Rolling back to Vercel returns rooms to their pre-cutover state. Accept, and keep the window short.
3. **Split-brain window.** Tabs opened before the DNS switch keep their Liveblocks socket (tokens last about an hour). Cut over at a quiet time; the Worker answers `/api/liveblocks-auth` with 410 so old tabs fail closed and reload onto the new transport.

## A2. Phase 1 — Liveblocks data migration (replaces "30-day lazy bridge" as the primary mechanism)

1. A lazy bridge alone loses every room nobody opens within 30 days, and fails permanently once the Liveblocks key is retired. **Primary mechanism: a one-off bulk import** (`scripts/migrate-liveblocks.mjs`): page through `GET /v2/rooms`, fetch each room's storage, and `POST` it to an admin-only Worker endpoint (`/api/admin/rooms/:id/import`, bearer `ADMIN_TOKEN`) that seeds the DO if and only if it is uninitialised. Because an imported room is never re-imported, **run it only after the DNS switch** (a dry run beforehand is fine): importing earlier would freeze rooms at a stale state and drop edits made on Liveblocks before cutover. Rooms opened in the minutes between the switch and the import are covered by the lazy bridge.
2. The lazy bridge stays as a safety net, with these rules:
   - Fetch `GET /v2/rooms/{encodeURIComponent('wayline:' + roomId)}/storage?format=json` (plain JSON; the default format is tagged LSON).
   - Run inside `ctx.blockConcurrencyWhile` with a 10 s timeout, before any socket is accepted.
   - **404 → mark the room `initialized` (new room). Any other failure → do not mark, refuse the connection with a retryable error.** Never serve an empty document for a room that may exist in Liveblocks, or the later import would be clobbered.
   - Once a room is `initialized`, never import again.
3. Conversion fidelity: handle legacy shapes the current adapter tolerates (`waypointOrder` as a plain array, missing `variants`/`segmentCache`, optional `preferLaneways`/`preferRoads`), drop order entries with no matching waypoint, dedupe IDs. Import `segmentCache` as-is. Covered by unit tests with fixtures.

## A3. Phase 1 — RouteRoomDO protocol and persistence corrections

1. **View-only enforcement was incomplete.** In y-protocols, document writes arrive as *both* `SyncStep2` and `Update` (sync sub-types 1 and 2). For `role: 'view'` the DO must answer `SyncStep1` only, drop sub-types 1 and 2, and must not send its own `SyncStep1` to that client. Never pass a viewer's frame to `readSyncMessage`.
2. **Presence: do not use the Yjs Awareness protocol.** Awareness re-broadcasts every 15 s per client and expires peers after 30 s, which wakes the DO continuously and defeats hibernation (one always-open room would burn most of the included duration quota). Wayline already has its own imperative presence store, so use a small custom presence frame on the same socket: the DO assigns a connection id, relays presence frames, announces join/leave from socket attachments, and asks existing peers to re-announce when someone joins. Keepalive uses `setWebSocketAutoResponse` ping/pong, which does not wake the DO. The DO stamps the sender's connection id on every relayed frame so a client cannot spoof or remove another user's cursor.
3. **Votes move out of the Y.Doc.** As written, view-only guests could not vote (their writes are dropped) and any editor could forge or erase other people's votes. Votes become a server-mediated message: the DO records `(variant_id, user_id)` in SQLite using the identity on the socket, and broadcasts tallies. Works for view-role sockets.
4. **Hydration.** SQLite reads are synchronous, so load the document lazily on first use without `await`; no `blockConcurrencyWhile` is needed except for the Liveblocks bridge (A2). The constructor runs on every wake from hibernation, so keep it cheap.
5. **Snapshot size.** A SQLite DO row is capped at 2 MB, and a room with a full `segmentCache` can approach that. Store snapshots chunked (≤ 512 KB per row) inside the same `transactionSync` as the log truncation. Cap total document size (reject updates beyond ~8 MB) and inbound frame size at 1 MB (256 KB is too small for a legitimate offline-merge `SyncStep2`).
6. **Lock changes must reach live sockets.** When a room is locked, rewrite the attachment of every connected non-owner socket to `view` and notify it; do not wait for reconnect.
7. **Undo parity.** `Y.UndoManager` with `captureTimeout: 0` (one step per action, as today), tracked origin = local user only; `setDefaultMode` and `cacheSegments` use a separate untracked origin (they are `history.disable` today). `Y.Array` has no `move`, so reverse is delete-and-reinsert in one transaction; readers dedupe IDs.
8. **Socket auth.** Browsers cannot set `Authorization` on a WebSocket, and query strings land in invocation logs. Phase 1: the Worker checks `Origin` and rate-limits the upgrade (parity with today's token endpoint); everyone is `edit`. Phase 2: the client first calls `POST /api/rooms/:id/ticket` (optional Supabase JWT, optional edit token), receives a 60-second HMAC ticket carrying `{roomId, userId, role, isOwner}`, and passes that on the upgrade. **Edit-invite tokens travel in the URL fragment (`#edit=…`)**, never the query string, so they stay out of logs and referrers. `?mode=view` is a UI hint only; security comes from the lock flag plus the edit token.

## A4. Phase 1 — Worker platform corrections

1. **Security headers.** With `not_found_handling: single-page-application`, navigations to `/`, `/privacy`, `/terms` and all assets are served without invoking the Worker, so the Worker cannot add headers there. Add `public/_headers` for the four headers; the Worker adds them only to its own responses.
2. **Legacy `/?room=<id>` links.** `vercel.json` routes these to `room-meta` for crawlers. Add `/` to `run_worker_first` so the Worker can do the same, then fall through to assets.
3. **OG renderer.** Not only resvg: `satori`'s default build instantiates Yoga WASM from bytes at runtime, which Workers forbids. Use `satori/standalone` with the statically imported `yoga.wasm`, plus `@resvg/resvg-wasm`. Bundle the three Inter weights instead of fetching fonts from Google at render time. Rasterising needs far more than the Free plan's 10 ms CPU, so OG images need Workers Paid. `caches.default` is per-data-centre, so first unfurl from each region still renders; cache key = room id + preview `updated_at`.
4. **Rate limiting.** A per-isolate `Map` is nearly useless across Cloudflare's many isolates. Use the Workers Rate Limiting binding, keyed by `CF-Connecting-IP` (not `X-Forwarded-For`). Allow `*.workers.dev` staging origins for this Worker only.
5. **Garmin cookie crypto.** Port to Web Crypto but keep the exact byte layout (`iv ‖ tag ‖ ciphertext`, same HKDF salt/info) and add cross-implementation test vectors, so every existing Garmin session survives cutover. `GARMIN_TOKEN_SECRET` must be copied verbatim (it falls back to `GARMIN_CLIENT_SECRET` when unset on Vercel).
6. **Workers Paid is not required to deploy SQLite Durable Objects** (they run on the Free plan). It is required before production for CPU time (OG images) and request volume. Staging can start on Free.
7. **`compatibility_date`** must not be later than the installed `workerd` supports; pin it to the newest date the pinned `wrangler` accepts rather than "today".
8. **Tooling.** `@cloudflare/vite-plugin` supports Vite 8 and gives one dev server for SPA + Worker + DO. `@cloudflare/vitest-pool-workers` does not support Vitest 5 yet, so DO logic is tested as pure modules in Vitest plus an end-to-end script against `wrangler dev`.

## A5. Phase 2 — billing and entitlement corrections

1. **Provider is Polar** (D1). Webhooks follow the Standard Webhooks spec (`webhook-id`, `webhook-timestamp`, `webhook-signature`); verify the signature, reject timestamps older than 5 minutes, and use `webhook-id` as the idempotency key. Pass the Supabase user id as the checkout's `external_customer_id`/metadata. Everything below is otherwise provider-neutral.
2. **Schema fixes.**
   - Add status `unpaid` (and map any unknown provider status to not-entitled instead of failing a CHECK).
   - Store `renews_at` and `ends_at` separately, plus `provider_updated_at` for ordering. Drop `customer_portal_url` (portal links are short-lived; fetch on demand) and drop `saved_routes.is_locked` (the lock lives in the room; two sources of truth).
   - Add `heatmap_settings(user_id, privacy_zones jsonb)` — the plan requires server-side privacy trimming for Garmin pushes but had nowhere to store the zone.
3. **Webhook ordering and idempotency.** Idempotency key = `webhook-id`. Apply events through one `security definer` SQL function that updates only when `provider_updated_at` is newer, so a late `created`/`updated` cannot resurrect an expired subscription. Ignore events for a *different* subscription id when the stored one is still entitled (duplicate checkouts). Reject test-mode events in production. Only variants/prices in the configured allow-list grant Pro. Resolve the user from the signed checkout metadata `user_id` only, never by email.
4. **Entitlement rule.** Pro when: `active`/`on_trial`/`past_due` with `renews_at + 3 days > now()` (grace for webhook lag and dunning), or `cancelled` with `ends_at > now()`. `paused`, `unpaid`, `expired` are not Pro. Refunds revoke immediately.
5. **Checkout guard.** `POST /api/billing/checkout` returns the portal instead of a new checkout when the user is already entitled.
6. **Server-side limits the plan left to the client.** The SPA writes `saved_routes` directly with supabase-js, so limits must live in Postgres: a `BEFORE INSERT` trigger enforcing the free cap and Pro-only `folder`/`tags`, which explicitly allows upserts of rows that already exist (BEFORE INSERT fires even when `ON CONFLICT` turns into an update). Same pattern for `heatmap_tracks` (Pro-only insert, per-user row and size caps) so free users cannot fill the database.
7. **JWT verification.** JWKS only works if the Supabase project uses asymmetric signing keys. Verify with `jose` against JWKS when the token is ES256/RS256; otherwise fall back to `GET /auth/v1/user`. Validate `iss`, `aud`, `exp`.
8. **Migrations live in `supabase/migrations/`** and are applied by the owner; the repo currently has no schema history.
9. **Where the Phase 2 implementation differs from Part B** (Part B is left as written; read it with these):
   - *Co-edit invite (Part B Wave 1 item 2):* the link is `/r/<roomId>#edit=<token>`, a URL fragment, not `?edit=<signedEditToken>`. The token is random, not signed; the room stores only its hash (`room_meta.edit_token_hash`, plus `edit_token_gen` so a reset cuts off old links), not a `view_token_hash`. `?mode=view` is a UI hint only, as A3.8 says.
   - *Polar events (Part B 3.3 lists Lemon Squeezy's):* the webhook applies `subscription.created`, `.updated`, `.active`, `.canceled`, `.uncanceled`, `.revoked`, `.past_due`, `.cycled`, `.paused`, `.resumed` (each carries the subscription object), and `order.refunded` (a full refund revokes Pro; partial refunds are ignored). Everything else is acknowledged and ignored.
   - *Polar product variables:* `POLAR_FOUNDING_PRODUCT_ID` and `POLAR_STANDARD_PRODUCT_ID` (the allow-list) plus `POLAR_SERVER` (`sandbox` | `production`) replace the `POLAR_PRO_PRODUCT_IDS` named in D1.

## A6. Wave 1 corrections

1. **Cross-device Garmin.** For Pro users the database row is the single source of truth and the cookie holds only a pointer; Garmin rotates refresh tokens, so two independent copies would invalidate each other. Refresh uses compare-and-swap on a `token_version` column. Use a separate HKDF `info` for database encryption. If Pro lapses, the next request moves the tokens back into that browser's cookie and deletes the row, so free Send to Garmin keeps working. If the same Garmin account is connected from a second Wayline account, the connection moves.
2. **Exact Trace import** must not create thousands of waypoints (document size, routing calls). Store simplified anchors with `manual` legs whose exact geometry is carried in segments.

## A7. Wave 2 / Wave 3 corrections

1. **`/api/pois`**: reuse the existing `discover` endpoint's Postpass/Overpass client and fallback.
2. **Crew heatmap is not anonymous with few sharers.** With one or two opted-in members everyone knows whose tracks they are. Describe it as "shared with this room", not anonymous, in UI and privacy policy.
3. **Garmin Activity API** needs Garmin's approval for the app, has unsigned push notifications (validate by matching the pushed user id to a stored connection and pulling with that user's token), and requires deregistration and permission-change endpoints. Code ships behind a flag; enabling stays a manual owner step.
4. **Heatmap fetch.** Skip bbox queries: a user's whole set is about 1.5 MB, so fetch once and cache client-side.

## A8. What the owner must do by hand (kept current in the PR descriptions)

**To stand up staging (Phase 1 PR)**
1. Cloudflare: connect `cpdis/wayline` in Workers Builds (or create an API token for CI). Build variables: `VITE_SYNC_TRANSPORT=cloudflare` plus the same `VITE_*` values Vercel has.
2. Worker secrets (`wrangler secret put`): `STADIA_API_KEY`, `MAPBOX_TOKEN`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `GARMIN_CLIENT_ID`, `GARMIN_CLIENT_SECRET`, `GARMIN_TOKEN_SECRET` (identical to Vercel's effective value), `LIVEBLOCKS_SECRET_KEY`, `ADMIN_TOKEN` (new random value).

**Production cutover (Phase 1)**
3. Enable Workers Paid ($5/mo).
4. Dry-run the bulk Liveblocks import against production (`--dry-run`; imports nothing).
5. Add `wayline.run` and `www.wayline.run` as Worker custom domains; pause the Vercel deployment; then run the import for real, once. Add a zone Redirect Rule from `www.wayline.run` to the apex.
6. After 7 days: delete the Vercel project and Liveblocks keys; merge the cleanup PR.

**Billing (Phase 2)**
7. Create the Polar organization and the two annual products (Founding $9.99, Standard $14.99); set the provider secrets and webhook endpoint `https://wayline.run/api/billing/webhook`.
8. Apply `supabase/migrations/*` to production; add `SUPABASE_SERVICE_ROLE_KEY` as a Worker secret.
9. Review the Terms and Privacy text (not legal advice).

**Wave 3**
10. Apply to Garmin for Activity API access, update the Garmin app description, then set the flag.

## A9. Owner additions (2026-12-08)

1. **Append an imported file to the existing route.** The import dialog gains a third destination, "Add to the end of this route", next to "becomes the main route" (empty room) and "new variant". The track is joined to the active route (Main or the active variant). Remix appends its keypoints as normally routed waypoints; Exact Trace appends its anchors as `manual` legs whose exact geometry is cached before the waypoints are written. The connector from the route's end to the file's start is routed with the room's default mode ("Route the gap", the default; a `manual` default routes on trails) or drawn straight ("Straight line"); under about 30 m the file snaps on with no connector and no question. When the file's end is nearer the route's end than its start, the dialog offers to reverse it (on by default). The whole append is one new room action, `appendWaypoints`, so it is one undo step on every transport. Pro, like import; hidden in view-only rooms.
2. **Distance markers, free for everyone.** Numbered markers every 1 km or 1 mi (following the distance unit setting) along the active route, interpolated along the routed geometry, thinned out at low zoom, in the route colour on all basemaps. On by default with a per-device toggle in the map controls. Not a Pro feature.
3. **Personal heatmap input.** The personal heatmap accepts individual `.gpx` and `.fit` files as well as ZIP exports. Same client-side parsing, privacy trim and simplification as the ZIP path (Part B Wave 3 item 9).

---

# Part B — Original plan (unchanged)

# Wayline — Cloudflare Workers + Durable Objects Migration & Pro Tier Plan

> [!NOTE]
> **Status:** Decisions Locked — Ready for Final Multi-Agent Review / Phase 1 Kickoff (**no Cloudflare/Pro code modified yet**).  
> **Baseline Commit:** `99f8110` (`main`, live on `https://wayline.run`)  
> **Current Stack:** React 19.3.1, MapLibre GL JS 6.21.0, Vite 8.4.1, TypeScript 7.0.2, Supabase Auth/DB, Vercel Functions (`syd1`), Liveblocks 3.25.2.  
> **Intended Audience:** Owner + reviewing engineers/agents before Phase 1 implementation begins.

---

## 1. Executive Summary & Strategic Principles

Wayline currently runs on **Vercel Hobby** + **Liveblocks Free** + **Supabase Free**. Both Vercel Hobby and Liveblocks Free explicitly prohibit commercial use, and upgrading both to commercial tiers costs ~\$50–\$70/mo before the first subscriber arrives — which is heavy for a \$9.99–\$14.99/yr consumer product.

Moving hosting, API endpoints, and multiplayer rooms onto **Cloudflare Workers + SQLite-backed Durable Objects (Yjs)** achieves four goals simultaneously:

1. **Commercial-ready at ~\$5/mo fixed cost:** Workers Paid (\$5/mo) covers static SPA hosting, all API routes, and SQLite Durable Objects with WebSocket Hibernation — breaking even at **~7–8 annual Founding Runner subscribers**.
2. **Lower latency in Perth, WA:** Cloudflare runs a PoP directly in Perth (`PER`, ~5–15 ms RTT, <5 ms V8 isolate cold starts) vs. Vercel `syd1` (~45–50 ms RTT + Node cold starts).
3. **Zero third-party branding badges:** Replaces Liveblocks with our own Yjs-backed Durable Object adapter behind the existing [RoomContext.tsx](file:///home/antigravity/wayline/src/sync/RoomContext.tsx) boundary.
4. **Native foundation for Pro features:** Per-room Durable Objects enforce view-only links, variant voting, and room locking directly at the WebSocket frame layer.

### Non-Negotiable Product Principle: Never Paywall the Viral Loop
Wayline spreads when someone drops a route link into a running/cycling group chat.
- **Free tier stays zero-login, multiplayer, and watch-ready:** Anyone with a link can open a room, co-edit routes, branch variants, drop comment pins, download/share GPX & TCX files, **and 1-click Send to Garmin** without paying.
- **Pro tier (\$9.99/yr USD "Founding Runner" launch price → \$14.99/yr USD standard, annual-only via Lemon Squeezy)** monetizes **power-runner workflows, cross-device convenience, personal/crew history, and club-organizer controls** without blocking friends from collaborating.

### Target System Architecture

```mermaid
flowchart LR
  Browser["Wayline Web App (React + MapLibre + Yjs)"]
  CFEdge["Cloudflare Edge (Perth PER PoP)"]
  Assets["Workers Static Assets (dist/)"]
  Worker["Wayline API Worker (/api/* & bot /r/*)"]
  DO["RouteRoomDO (SQLite Durable Object + Yjs + Hibernation)"]
  Supa["Supabase (Auth, Subscriptions, Saved Routes, Previews, Heatmaps)"]
  Ext["External APIs (Stadia/Valhalla, Mapbox, Garmin, Overpass, Billing MoR)"]

  Browser -->|"HTTPS (static)"| CFEdge
  CFEdge -->|"Zero-cost edge serve"| Assets
  Browser -->|"HTTPS (/api/*)"| Worker
  Browser <-->|"WebSocket (/api/rooms/:id/ws)"| DO
  Worker -->|"SQLite RPC / WS upgrade"| DO
  Worker -->|"HTTPS (JWT / Service Role)"| Supa
  Worker -->|"HTTPS (Proxied)"| Ext
```

---

## 2. Phase 1 — Migration to Cloudflare Workers + Durable Objects

### 2.1 `wrangler.jsonc` & Runtime Baseline

Following Cloudflare Workers production defaults (current `compatibility_date`, full observability logs + traces, SQLite Durable Objects, generated `wrangler types`):

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "wayline",
  "main": "worker/index.ts",
  "compatibility_date": "2026-12-07",
  "compatibility_flags": ["nodejs_compat"],
  "observability": {
    "enabled": true,
    "logs": { "enabled": true, "invocation_logs": true },
    "traces": { "enabled": true, "head_sampling_rate": 0.1 }
  },
  "assets": {
    "directory": "./dist",
    "binding": "ASSETS",
    "not_found_handling": "single-page-application",
    "run_worker_first": ["/api/*", "/r/*"]
  },
  "durable_objects": {
    "bindings": [
      { "name": "ROUTE_ROOMS", "class_name": "RouteRoomDO" }
    ]
  },
  "migrations": [
    { "tag": "v1", "new_sqlite_classes": ["RouteRoomDO"] }
  ]
}
```

**Key routing behaviors:**
- Static assets (`/assets/*`, `/favicon.svg`, `/apple-touch-icon.png`, `/og-image.jpg`) bypass the Worker completely (zero invocation cost).
- `/r/:roomId` invokes the Worker first:
  - Social/link crawlers (matching existing bot User-Agent or missing `sec-fetch-dest: document` logic from [vercel.json](file:///home/antigravity/wayline/vercel.json)) receive dynamic OG HTML from the ported `room-meta` handler.
  - Human browsers fall straight through via `env.ASSETS.fetch(request)` (returns `index.html` via `single-page-application`) with security headers attached (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`).
- `/privacy` and `/terms` resolve cleanly through SPA routing with security headers.

### 2.2 Porting Existing API Endpoints (`api/*.ts` → `worker/routes/*.ts`)

Every existing endpoint already uses standard Web Fetch `Request`/`Response` signatures:

| Current Vercel File | Cloudflare Worker Route | Porting Notes |
|---|---|---|
| [api/_guard.ts](file:///home/antigravity/wayline/api/_guard.ts) | `worker/lib/guard.ts` | Port as-is; optionally back high-risk rate limits with Cloudflare Rate Limiting binding instead of per-isolate `Map`. |
| [api/route.ts](file:///home/antigravity/wayline/api/route.ts) | `POST /api/route` | Direct port; read `env.STADIA_API_KEY` instead of `process.env`. |
| [api/elevation.ts](file:///home/antigravity/wayline/api/elevation.ts) | `POST /api/elevation` | Direct port. |
| [api/discover.ts](file:///home/antigravity/wayline/api/discover.ts) | `POST /api/discover` | Direct port. |
| [api/preview.ts](file:///home/antigravity/wayline/api/preview.ts) + [api/_previewStore.ts](file:///home/antigravity/wayline/api/_previewStore.ts) | `POST /api/preview` | Direct port; also allow `RouteRoomDO` to trigger preview refreshes cleanly. |
| [api/room-meta.ts](file:///home/antigravity/wayline/api/room-meta.ts) | `GET /r/:roomId` (bot UA) | Direct port; zero extra hop since handled inline in Worker entry. |
| [api/og.ts](file:///home/antigravity/wayline/api/og.ts) | `GET /api/og` | **Key swap:** replace native Node `@resvg/resvg-js` with `@resvg/resvg-wasm` (+ bundled `.wasm` module) + `satori`. Cache generated PNGs in Cloudflare Cache API (`caches.default`) for fast repeat unfurls. |
| [api/garmin.ts](file:///home/antigravity/wayline/api/garmin.ts) + [api/_garminCrypto.ts](file:///home/antigravity/wayline/api/_garminCrypto.ts) | `/api/garmin/:action` | Works with `nodejs_compat`, or migrate `_garminCrypto.ts` to native Web Crypto (`crypto.subtle` HKDF + AES-GCM) for zero Node polyfill overhead. Callback URL remains identical: `https://wayline.run/api/garmin/callback`. |
| [api/liveblocks-auth.ts](file:///home/antigravity/wayline/api/liveblocks-auth.ts) | **Retired** | Replaced by `RouteRoomDO` WebSocket upgrade + room access check. |

### 2.3 Real-Time Multiplayer Engine (`RouteRoomDO` + `CloudflareAdapter.tsx`)

#### Yjs Document Schema (1:1 parity with [RoomContext.tsx](file:///home/antigravity/wayline/src/sync/RoomContext.tsx))
Each room (`wayline:<roomId>`) maps to one `RouteRoomDO` instance via `env.ROUTE_ROOMS.idFromName(roomId)` holding a single `Y.Doc`:

| Yjs Root Type | Key | Contents & Notes |
|---|---|---|
| `Y.Map<unknown>` | `meta` | `title`, `sport`, `defaultMode`, `chaosMode`, `preferLaneways`, `preferRoads` |
| `Y.Array<string>` | `waypointOrder` | Ordered waypoint IDs for Main route (replaces `LiveList`) |
| `Y.Map<Waypoint>` | `waypointsById` | Waypoint records by ID (replaces `LiveMap`) |
| `Y.Map<RouteVariant>` | `variants` | Alternate branches (storing waypoints + prefs per variant) |
| `Y.Map<MapComment>` | `comments` | Map comment threads & resolved status |
| `Y.Map<SyncedRouteSegment>` | `segmentCache` | Polyline6 + VLQ-delta elevation cache, pruned at >120 entries (matching `LiveblocksAdapter.tsx`) |
| `Y.Map<Y.Map<boolean>>` | `votes` | *(New)* Per-variant `👍` votes keyed by `variantId → userId → true` |

#### Per-User Undo/Redo (`Y.UndoManager`)
- Tracked roots: `[meta, waypointOrder, waypointsById, variants, comments]` — **explicitly excluding `segmentCache` and `votes`**.
- Every local user mutation wraps in `doc.transact(..., LOCAL_USER_ORIGIN)`.
- `Y.UndoManager` tracks **only** `LOCAL_USER_ORIGIN`, guaranteeing:
  - User A pressing `Cmd/Ctrl+Z` undoes only User A's edits (never clobbering User B's waypoints).
  - Background route/elevation segment caching never pushes onto the undo stack.

#### Ephemeral Presence & Zero-Render Performance
- Cursor moves, viewport changes, and active waypoint drag previews use the **Yjs Awareness protocol** over the same WebSocket (throttled to ~32 ms on send, matching current `throttle={32}`).
- `CloudflareAdapter.tsx` feeds remote awareness updates straight into the existing imperative `createPresenceStore` ([RoomContext.tsx](file:///home/antigravity/wayline/src/sync/RoomContext.tsx)), preserving Wayline's zero-React-render cursor/drag performance!

#### WebSocket Hibernation & SQLite Persistence Invariants
> [!IMPORTANT]
> Cloudflare Durable Objects evict in-memory class fields after ~10 seconds of inactivity when hibernating. **No durable state may live solely in RAM.**

1. **SQLite schema inside each `RouteRoomDO`:**
   - `doc_snapshots (id INTEGER PRIMARY KEY, state BLOB NOT NULL, updated_at INTEGER NOT NULL)`
   - `doc_updates (seq INTEGER PRIMARY KEY AUTOINCREMENT, update_blob BLOB NOT NULL, created_at INTEGER NOT NULL)`
   - `room_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)` (stores `owner_user_id`, `locked`, `view_token_hash`, `migrated_from_liveblocks`)
2. **Hydration on wake:** On constructor / first wake, synchronously drain `doc_snapshots` + `doc_updates` via `ctx.storage.sql.exec(...)` (never across an `await`) to reconstruct the in-memory `Y.Doc`.
3. **Compaction:** Whenever `doc_updates` exceeds e.g. **100 rows** or **256 KB**, merge `Y.encodeStateAsUpdate(doc)` into `doc_snapshots` and truncate `doc_updates` inside a single atomic SQLite transaction (`ctx.storage.transactionSync`).
4. **Socket metadata survival across hibernation:** Attach `{ clientId, userId, role: 'edit' | 'view', awarenessClientId }` to every socket using `ws.serializeAttachment(...)` and read via `ws.deserializeAttachment()` inside `webSocketMessage` / `webSocketClose`.
5. **View-Only enforcement at the protocol boundary:** If `attachment.role === 'view'`, `webSocketMessage` accepts **sync step 1 (read)** and **awareness** messages, and **silently drops / rejects any Yjs update (write) message** — making view-only links cryptographically tamper-proof.
6. **Clean disconnect:** On `webSocketClose` / `webSocketError`, broadcast a Yjs Awareness removal frame for the closed socket's `awarenessClientId` so ghost cursors disappear immediately.

#### Liveblocks → Durable Objects Transition Bridge
- For ~30 days post-cutover, if `RouteRoomDO` wakes for a `roomId` with an empty SQLite table and `env.LIVEBLOCKS_SECRET_KEY` is present, it performs a one-time `GET https://api.liveblocks.io/v2/rooms/wayline:{roomId}/storage` fetch, converts the Liveblocks JSON snapshot into the Yjs document, saves it to SQLite, and marks `migrated_from_liveblocks = '1'`.
- Result: **Every existing shared `wayline.run/r/...` link continues working seamlessly with zero data loss.**

### 2.4 Cutover & Verification Checklist (Phase 1)
1. Deploy Worker to `wayline.<account>.workers.dev` staging subdomain; run full Vitest + Playwright/Chromium multiplayer test (2 tabs drawing, branching, undo/redo, Chaos Mode, forced DO hibernation/reconnect, OG PNG generation).
2. Add custom domain `wayline.run` + `www.wayline.run` in Cloudflare DNS/Workers (automatic TLS, zero downtime).
3. Verify live:
   - `GET /api/og?room=...` returns valid PNG via `@resvg/resvg-wasm`.
   - `GET /api/garmin/status`, `/api/garmin/auth`, `/api/garmin/callback`, `/api/garmin/send` work identically.
   - Multi-device live editing on desktop + iPhone Safari with zero Liveblocks badge.
4. Keep Vercel deployment paused as warm rollback for 7 days, then retire Vercel + Liveblocks keys.

---

## 3. Phase 2 — Accounts, Billing (Lemon Squeezy) & Pro Entitlements

### 3.1 Locked Pricing & Tier Split

- **Launch Price ("Founding Runner"):** **\$9.99/yr USD** (annual-only, grandfathered at renewal for Founding Runners).
- **Future Standard Price:** **\$14.99/yr USD** (annual-only) — controlled cleanly via a second Lemon Squeezy Variant ID (`LEMONSQUEEZY_ACTIVE_VARIANT_ID` env var), so switching new checkouts from \$9.99/yr → \$14.99/yr requires zero code deploys and automatically keeps existing Founding Runners on their \$9.99/yr subscription!
- **Billing Provider (Merchant of Record):** **Lemon Squeezy** (5% + \$0.50; handles global GST/VAT/sales tax compliance automatically from Australia, hosted Checkout + Customer Portal).

| Capability | Free (No Login Needed) | Wayline Pro (\$9.99/yr Founding → \$14.99/yr) |
|---|---|---|
| Real-time multiplayer route rooms & branching | Unlimited | Unlimited |
| Trail / Direct / Manual / Stick-to-Roads / Laneways routing | Included | Included |
| Map comment pins & Elevation Drawer | Included | Included |
| GPX 1.1 & TCX file download + mobile Share Sheet | Included | Included |
| **1-Click Send to Garmin** *(per-browser cookie session)* | **Included (Free)** | **Included + Cross-Device Sync** *(connect once, works across desktop & mobile)* |
| Saved cloud routes in "My Routes" | Up to 10 *(existing grandfathered)* | **Unlimited + Folders, Tags, Search & Duplicate** |
| **View-Only Share Links & Room Locking** | — | **Included** |
| **GPX / FIT / TCX Import & Collaborative Remix** | — | **Included** |
| **Water Fountains, Toilets & Cafe Map Overlay** | — | **Included** |
| **Surface & Gradient Route Coloring** | — | **Included** |
| **Race-Day Pace / GAP & Aid-Station ETA Cards** | — | **Included** |
| **Variant Voting (`👍`) in Shared Rooms** | Free to vote in any room | **Create / enable voting on rooms** |
| **Personal & Crew Heatmaps** *(ZIP import + Garmin auto-sync)* | — | **Included** |
| **Smart Loop Generator** | — | **Included** |

> [!TIP]
> Keeping **1-click Send to Garmin**, **voting**, and **viewing** free for everyone in a Pro user's room maximizes word-of-mouth ("you can just tap Send to Garmin right from my link!"), while making regular runners & club organizers eager to upgrade for \$9.99/yr.

### 3.2 Supabase Schema & Zero-Trust RLS

All billing and Pro account tables live in Supabase (`yhzwypdkkuuneztmsris`) with **0 security advisor warnings**:

```sql
-- 1. Subscriptions (source of truth for Pro entitlements)
CREATE TABLE public.subscriptions (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  tier TEXT NOT NULL DEFAULT 'free' CHECK (tier IN ('free', 'pro')),
  plan_code TEXT NOT NULL DEFAULT 'free'
    CHECK (plan_code IN ('free', 'founding_999', 'standard_1499')),
  status TEXT NOT NULL DEFAULT 'inactive'
    CHECK (status IN ('inactive', 'active', 'on_trial', 'past_due', 'paused', 'cancelled', 'expired')),
  provider TEXT NOT NULL DEFAULT 'lemonsqueezy',
  provider_customer_id TEXT,
  provider_subscription_id TEXT UNIQUE,
  provider_variant_id TEXT,
  customer_portal_url TEXT,
  current_period_end TIMESTAMPTZ,
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- RLS: Users can ONLY read their own row. Writes are restricted to service_role (billing webhook).
ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users read own subscription"
  ON public.subscriptions FOR SELECT
  USING (auth.uid() = user_id);

-- 2. Webhook idempotency log (prevents replay / out-of-order overwrites)
CREATE TABLE public.billing_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.billing_events ENABLE ROW LEVEL SECURITY;
-- No anon/authenticated policies -> service_role only.

-- 3. Cross-device encrypted Garmin connections (Pro upgrade over cookie-only session)
CREATE TABLE public.garmin_connections (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  garmin_user_id TEXT UNIQUE,
  encrypted_tokens TEXT NOT NULL, -- AES-256-GCM sealed JSON (access + refresh + expiries)
  permissions TEXT[] NOT NULL DEFAULT ARRAY['COURSE_IMPORT'],
  activity_sync_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.garmin_connections ENABLE ROW LEVEL SECURITY;
-- No direct client SELECT/WRITE -> Worker accesses via service_role after JWT verification.

-- 4. Saved routes organization upgrade (folders + tags on existing saved_routes table)
ALTER TABLE public.saved_routes
  ADD COLUMN IF NOT EXISTS folder TEXT,
  ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS is_locked BOOLEAN NOT NULL DEFAULT FALSE;

-- 5. Personal & Crew Heatmap tracks (simplified polylines only, privacy-trimmed)
CREATE TABLE public.heatmap_tracks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('garmin_webhook', 'gpx_upload', 'fit_upload', 'zip_import')),
  external_activity_id TEXT,
  sport TEXT NOT NULL DEFAULT 'run' CHECK (sport IN ('run', 'bike', 'other')),
  started_at TIMESTAMPTZ,
  encoded_polyline TEXT NOT NULL, -- Polyline5/6 simplified to ~15m tolerance
  bbox DOUBLE PRECISION[4] NOT NULL, -- [minLng, minLat, maxLng, maxLat] for fast viewport queries
  distance_meters INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, source, external_activity_id)
);
ALTER TABLE public.heatmap_tracks ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users manage own heatmap tracks"
  ON public.heatmap_tracks FOR ALL
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- 6. Opt-in Crew Heatmap room sharing
CREATE TABLE public.room_heatmap_shares (
  room_id TEXT NOT NULL,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  shared_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, user_id)
);
ALTER TABLE public.room_heatmap_shares ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users manage own room heatmap shares"
  ON public.room_heatmap_shares FOR ALL
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);
```

### 3.3 Lemon Squeezy Billing & Entitlement Worker Endpoints

- **`GET /api/me/entitlements`** — Verifies Supabase JWT (`Authorization: Bearer <jwt>`), returns `{ userId, tier, planCode, isPro, status, currentPeriodEnd, cancelAtPeriodEnd, savedRouteLimit, activeOffer: { priceUsd, label } }`.
- **`POST /api/billing/checkout`** — Verifies JWT, calls `POST https://api.lemonsqueezy.com/v1/checkouts` using `env.LEMONSQUEEZY_STORE_ID` + `env.LEMONSQUEEZY_ACTIVE_VARIANT_ID` (starts as the **\$9.99/yr Founding Runner** variant; flip env var to the **\$14.99/yr Standard** variant anytime), passes `checkout_data.custom.user_id` & `checkout_data.email`, returns `{ checkoutUrl }`.
- **`POST /api/billing/portal`** — Verifies JWT, fetches a fresh signed Lemon Squeezy Customer Portal URL (`GET /v1/subscriptions/:id` → `attributes.urls.customer_portal`), returns `{ portalUrl }` so Pro users can update cards, download tax invoices, or cancel in 1 click.
- **`POST /api/billing/webhook`** — Verifies Lemon Squeezy `X-Signature` HMAC-SHA256 using constant-time Web Crypto comparison against `env.LEMONSQUEEZY_WEBHOOK_SECRET`, enforces idempotency in `billing_events`, maps `subscription_created` / `subscription_updated` / `subscription_cancelled` / `subscription_expired` / `subscription_payment_success` / `subscription_payment_failed` into `public.subscriptions` (resolving `plan_code` from `variant_id`), returns `200 OK`.
- **Shared server guard `requireProUser(request, env)`** — Verifies Supabase JWT via JWKS (cached in isolate) + queries `subscriptions` (`tier === 'pro' && status IN ('active', 'on_trial', 'cancelled') && current_period_end > now()` — note Lemon Squeezy keeps `cancelled` subscriptions valid through `ends_at`/`current_period_end`). Never trusts client state.

### 3.4 Legal & Trust Prerequisites
- Add `/terms` page (`src/components/TermsPage.tsx`, matching [PrivacyPage.tsx](file:///home/antigravity/wayline/src/components/PrivacyPage.tsx)) covering annual renewal, cancellation, 14-day no-questions-asked refund policy, and acceptable use.
- Update [PrivacyPage.tsx](file:///home/antigravity/wayline/src/components/PrivacyPage.tsx) to list **Cloudflare** (Workers + Durable Objects) and **Lemon Squeezy** (Merchant of Record billing), remove Liveblocks once retired, and (before Wave 3 heatmaps) document optional Garmin Activity API sync & opt-in room heatmap sharing.

---

## 4. Phase 3 — Pro Features Roadmap (3 Ship-Ready Waves)

### Wave 1 — Launch-Ready Pro Core *(ships alongside Lemon Squeezy Checkout)*

1. **Cross-Device Garmin Account Sync** *(1-Click Send to Garmin stays Free!)*
   - Free users keep full 1-click **Send to Garmin** via their per-browser encrypted cookie session.
   - Upgrade [api/garmin.ts](file:///home/antigravity/wayline/api/garmin.ts) so signed-in **Pro** users automatically persist their AES-256-GCM encrypted OAuth tokens in `public.garmin_connections` — connect Garmin once on desktop and send routes seamlessly from mobile Safari (and vice versa) without ever re-authenticating.

2. **View-Only Share Links & Room Locking**
   - Inside `RouteRoomDO`, store `{ ownerUserId, isLocked, viewToken }`.
   - Room owner (Pro) can toggle **"Lock room (View-Only for guests)"** in the Share menu, yielding two links:
     - **View & Export link:** `/r/<roomId>?mode=view` (or default when room is locked for non-owners).
     - **Co-Edit invite link:** `/r/<roomId>?edit=<signedEditToken>` for co-captains.
   - Enforced on the server: `RouteRoomDO` drops Yjs write updates from `role: 'view'` sockets and the UI cleanly hides draw/drag/clear affordances while keeping map pan/zoom, elevation scrubbing, GPX export, and free 1-click Send to Garmin active.

3. **Unlimited Cloud Route Library + Folders, Tags, Search & Duplicate**
   - Upgrade [savedRoutes.ts](file:///home/antigravity/wayline/src/lib/savedRoutes.ts) & [RoutesModal.tsx](file:///home/antigravity/wayline/src/components/RoutesModal.tsx):
     - Search bar + folder chips (`All`, `Pinned`, custom folders like `Perth Long Runs`, `Gravel`) + distance/sport filters.
     - One-click **"Duplicate route"** (clones current room into a fresh room ID).
     - Free tier saves up to 10 routes (existing users with >10 routes are grandfathered read/delete, prompted to upgrade only when adding new routes).

4. **GPX / FIT / TCX Import & Collaborative Remix**
   - Client-side Web Worker parser (`src/lib/routeImport.ts` using lightweight XML GPX/TCX parser + compact binary `.fit` record parser).
   - Two import modes when a user drops a file onto Wayline:
     - **Editable Remix:** Douglas-Peucker + curvature-weighted keypoint extraction produces ~15–30 smart waypoints that snap through Valhalla (with original track shown as a subtle ghost overlay for comparison!).
     - **Exact Trace:** Imports exact GPS geometry as `manual` legs (zero re-routing drift) so users can inspect elevation, add water/aid-station comment pins with friends, and push straight to Garmin.

---

### Wave 2 — High-Retention Power-Runner & Club Tools

5. **Water Fountains, Public Toilets & Cafe Overlay (OSM Overpass)**
   - Worker endpoint `GET /api/pois?bbox=...&types=water,toilet,cafe` (Pro-gated).
   - Quantizes `bbox` to ~0.05° grid tiles (~5 km × 5 km) and caches Overpass API responses in **Cloudflare Cache API for 7 days** — fast (<20 ms repeat loads) and respectful of Overpass fair-use limits.
   - MapLibre symbol layer in [MapCanvas.tsx](file:///home/antigravity/wayline/src/components/MapCanvas.tsx) toggled from the Layers popover; clicking any fountain/toilet/cafe lets you **1-tap pin it as a Garmin CoursePoint comment** (`WATER`, `TOILET`, `FOOD`)!

6. **Surface & Gradient Route Coloring**
   - **Gradient mode:** Computes smoothed rolling slope (`%` over 50 m windows) from existing segment elevation arrays (`coords[i][2]`) and renders a MapLibre `line-gradient` (emerald <3%, amber 3–7%, orange 7–11%, crimson >11%) — **zero extra API calls!**
   - **Surface mode:** Requests Valhalla `trace_attributes` / leg edge `surface` & `use` metadata on `/api/route`, summarizes route composition (`64% Trail · 24% Path · 12% Road`), and optionally styles unpaved/trail vs. paved segments distinctly.

7. **Race-Day Pace / Grade-Adjusted Pace (GAP) & Aid-Station ETA Card**
   - Pure client-side calculator (`src/lib/paceCalculator.ts`) using Minetti's metabolic energy-cost curve for uphill/downhill Grade-Adjusted Pace.
   - User sets flat target pace (e.g. `5:00/km`) or target finish time + optional start time (e.g. `6:00 AM`).
   - Outputs split table (every km/mi) + exact arrival time at every unresolved comment pin (water stops, regroup spots, coffee finish), with 1-tap **"Copy Pace Summary"** or **"Save PNG Pace Card"**.

8. **Variant Voting (`👍`) for Group Runs**
   - Stored in `RouteRoomDO`'s `votes` `Y.Map` (`variantId → userId → true`).
   - Pro organizer toggles **"Voting Mode"** on a room with 2+ variants; every friend (free or Pro) sees a tiny `👍 4` pill on each variant tab in [VariantBar.tsx](file:///home/antigravity/wayline/src/components/VariantBar.tsx) and can vote in real time before the organizer hits **Adopt**.

---

### Wave 3 — Flagship Differentiators

9. **Personal & Crew Heatmaps**
   - **Instant full history (Day 1):** User drops a Garmin Connect export ZIP, Strava export ZIP, or folder of `.gpx`/`.fit` files into a dedicated Heatmap drawer. A Web Worker:
     1. Parses GPS tracks locally (never uploading raw HR/timestamps/FIT files).
     2. Optional **Home Privacy Trim** (clips first/last 300 m of every track within a user-chosen privacy circle before anything leaves the browser!).
     3. Simplifies tracks with Douglas-Peucker (~15 m tolerance) and encodes as compact Polyline5 (~1–2 KB per 10 km run — 1,000 runs ≈ 1.5 MB!).
     4. Saves to `public.heatmap_tracks` in Supabase.
   - **Automatic going-forward updates (Optional):** Enable **Garmin Activity API** on the Wayline Garmin app (requires updating Garmin app description + privacy policy) so new runs/rides push to `/api/garmin/webhook`, extract simplified coordinates, apply the user's saved privacy circle, and append to `public.heatmap_tracks`.
   - **Rendering:** Viewport-filtered fetch (`bbox` overlap) rendered as a GPU-accelerated MapLibre additive-glow line/heatmap layer below the active route (`#fb923c` / `#38bdf8`).
   - **Crew Heatmap (Multiplayer):** Pro users in a room can opt in ("Share my heatmap in this room" → writes `public.room_heatmap_shares`), and the Worker merges simplified tracks of opted-in room members (strictly stripping individual identities & timestamps — anonymous aggregate trails only!).

10. **Smart Loop Generator**
    - Drawer/popover: tap start point + target distance (e.g. `10 km`) + preference (`Trails`, `Laneways`, `Hilly`, `Flat`, `Roads`).
    - Worker/client generates 3 bearing-offset triangular/teardrop waypoint loops, snaps them via Valhalla, iteratively scales radius once to hit within ±8% of target distance, and inserts all 3 as named variants (`North Trail 10.2 km`, `River Loop 9.8 km`, `Hills 10.4 km`) right into the Variant Bar!

---

## 5. Security, Failure Modes & Review Checklist (For Reviewing Agents)

Reviewers should specifically challenge and verify these 8 critical invariants:

1. **DO Hibernation State Loss:** Verify zero critical room state (`Y.Doc`, `role`, `awarenessClientId`, lock flags) lives only in JS memory without SQLite persistence or `ws.serializeAttachment()`.
2. **Yjs Update Log Growth:** Verify `doc_updates` compaction runs atomically (`transactionSync`) and caps maximum single-message payload size (e.g. 256 KB) to prevent malicious memory exhaustion of a Durable Object.
3. **Protocol-Level View-Only Enforcement:** Confirm `role: 'view'` is enforced inside `RouteRoomDO.webSocketMessage` on binary Yjs sync frames — never purely in React UI.
4. **Zero-Trust Billing Webhooks:** Confirm `subscriptions` has **no** client `INSERT`/`UPDATE` RLS policy, Lemon Squeezy `X-Signature` HMAC-SHA256 signatures are verified with constant-time comparison, and out-of-order events cannot resurrect a canceled/expired subscription (compare event timestamps or fetch canonical state).
5. **Free-Tier Grandfathering & Downgrade Behavior:** If a Pro user cancels, they **never lose access** to their existing routes, GPX downloads, or free 1-click Send to Garmin — Pro-only creation/sync actions simply lock gracefully with a non-destructive prompt.
6. **Overpass API Abuse & Reliability:** `/api/pois` must enforce bbox area caps (e.g. max 0.15° × 0.15°), quantized grid caching (7-day TTL), and graceful fallback if public Overpass instances throttle.
7. **Heatmap Privacy & Garmin ToS:** Home privacy trimming must happen **client-side before upload** for imports and **server-side before insert** for Garmin webhooks; Crew Heatmaps must strip user IDs/timestamps; Garmin Activity API must **not** be enabled until Garmin app disclosures & Privacy Policy are updated.
8. **WASM OG Renderer Memory/CPU Budget:** Benchmark `satori` + `@resvg/resvg-wasm` CPU time on Cloudflare Workers (must stay well under Workers Paid CPU budget; cache rendered PNGs by route fingerprint in Cloudflare Cache API so crawlers hit cache in <10 ms).

---

## 6. Locked Decisions & Execution Plan

| Decision | Locked Choice |
|---|---|
| **Billing Provider** | **Lemon Squeezy** (Merchant of Record, handles global GST/VAT from Australia) |
| **Pricing & Currency** | **\$9.99/yr USD** ("Founding Runner" grandfathered launch rate) → **\$14.99/yr USD** standard later via env-var variant switch |
| **1-Click Send to Garmin** | **Free** (per-browser session); **Cross-device Garmin account sync** + **Garmin Activity auto-heatmaps** in **Pro** |
| **Rollout Order** | **Phase 1: Cloudflare Workers + SQLite Durable Objects migration** first → immediately proceed to **Phase 2 (Lemon Squeezy Billing + Wave 1 Pro)** → **Wave 2** → **Wave 3** |
| **Cloudflare Readiness** | `wayline.run` DNS is already on Cloudflare; owner ready to enable **\$5/mo Workers Paid** plan for cutover |

> [!IMPORTANT]
> **Manual prerequisites needed only when reaching each milestone:**
> - **Before Phase 1 production cutover:** Enable Cloudflare **Workers Paid (\$5/mo)** on your Cloudflare account so SQLite Durable Objects can be deployed to production.
> - **Before Phase 2 live checkout:** Create the Lemon Squeezy store + two annual variants (`Founding Runner — \$9.99/yr` and `Pro — \$14.99/yr`) and set `LEMONSQUEEZY_API_KEY`, `LEMONSQUEEZY_STORE_ID`, `LEMONSQUEEZY_ACTIVE_VARIANT_ID`, and `LEMONSQUEEZY_WEBHOOK_SECRET` as Worker secrets.
