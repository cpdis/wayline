# Wayline — Multiplayer Running & Cycling Route Studio

A fast, Figma-inspired multiplayer map-making utility for 2–3 friends to design running and cycling courses together in real time, leave map comments, inspect elevation profiles, and export GPX 1.1 files for Garmin watches.

## Key Features
- **Liveblocks Cloud Multiplayer (Zero Backend):** Secret shareable links (`/r/<room-id>`) with geo-anchored live cursors, Follow-User viewport mode, conflict-free waypoint editing, undo/redo, and map pin comments.
- **Zero-Key Instant Testing:** Works immediately before adding API keys using a multi-tab `BroadcastChannel` sync fallback, OpenFreeMap/OpenTopoMap/Esri tiles, and public FOSSGIS Valhalla routing.
- **3 Mixable Routing Modes (Per Segment):**
  - **Trail (Popular-Style):** Valhalla costing favoring trails, bike paths, greenways, and low-traffic roads.
  - **Direct:** Shortest pedestrian/cycling route.
  - **Manual:** Straight off-trail segments (right-click any waypoint to change an individual leg's mode).
- **Interactive Elevation Profile:** Hover the chart to scrub a live marker dot along the map with distance, elevation, and grade %.
- **Garmin Watch Export:** One-click GPX 1.1 download with embedded `<ele>` elevation, turn-by-turn cues, and unresolved comment pins + direct shortcut to Garmin Connect Import.

## Quick Start

```bash
npm install
cp .env.example .env.local
# Optional: add your Liveblocks, Stadia Maps, and Mapbox keys in .env.local
# (or paste them directly inside the app's "Setup" modal!)
npm run dev
```

## Deploying to Cloudflare

Wayline is moving from Vercel + Liveblocks to a single Cloudflare Worker (static SPA, `/api/*`, and the `RouteRoomDO` Durable Object for rooms). The Worker imports the same `api/*.ts` handlers Vercel runs, so endpoint logic exists once; platform specifics live in `worker/` (router, crawler detection, rate limiting, OG renderer). Plan and cutover steps: [`docs/plans/cloudflare-and-pro-plan.md`](docs/plans/cloudflare-and-pro-plan.md).

| Command | What it does |
|---|---|
| `npm run dev:worker` | Builds the SPA with `VITE_SYNC_TRANSPORT=cloudflare`, then `wrangler dev` on http://localhost:8787 (reads `.dev.vars`) |
| `npm run deploy:staging` | Build + `wrangler deploy --env staging` → `wayline-staging.<account>.workers.dev` |
| `npm run deploy` | Build + `wrangler deploy` (production Worker `wayline`) |
| `npm run deploy:dry-run` | Build + bundle into `.wrangler/dry-run` without uploading (what CI runs) |
| `npm run cf-typegen` | Regenerates `worker/worker-configuration.d.ts` after changing `wrangler.jsonc` or `.dev.vars.example`; `worker/env.ts` fails to compile if `Env` misses a binding |

**Automatic deploys:** a push to `main` deploys production from GitHub Actions once the `verify` job passes (`.github/workflows/ci.yml`, job `deploy`). It needs the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` and the repository variables `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` and `VITE_MAPBOX_TOKEN`; without the token the job skips. Staging is still deployed by hand.

**Build variables** (set as repository variables for the deploy job, or in the shell before `npm run deploy`): `VITE_SYNC_TRANSPORT=cloudflare` plus the same `VITE_*` values the Vercel project has (`VITE_MAPBOX_TOKEN`, `VITE_STADIA_API_KEY`, `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`). These are inlined into the client bundle; they are not Worker secrets.

**Worker secrets** (`npx wrangler secret put NAME`, add `--env staging` for staging; locally copy `.dev.vars.example` to `.dev.vars`). The shared handlers read them through `process.env`, which `nodejs_compat` fills from bindings:

| Secret | Used by |
|---|---|
| `STADIA_API_KEY` | `/api/route`, `/api/elevation` (falls back to public Valhalla, at most one call a second across the site) |
| `GEOAPIFY_API_KEY` | `/api/geocode`, address search when importing a file (Geoapify free plan; unset: search is unavailable) |
| `OWNER_PAGE_KEY`, `OWNER_USER_IDS` | The visit numbers are at `/<OWNER_PAGE_KEY>` (20 to 64 of a-z and 0-9), only for these signed-in user ids; anyone else gets the app, as at any unknown address. Counting needs only the Supabase keys |
| `MAPBOX_TOKEN` | `/api/og` map background |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` | `/api/preview`, `/api/og`, room-meta link previews |
| `GARMIN_CLIENT_ID`, `GARMIN_CLIENT_SECRET` | `/api/garmin/*` |
| `GARMIN_TOKEN_SECRET` | Garmin cookie encryption. **Copy Vercel's effective value verbatim** (Vercel uses `GARMIN_CLIENT_SECRET` when it is unset) or every connected user is signed out of Garmin |
| `GARMIN_REDIRECT_URI` | Optional; defaults to `https://wayline.run/api/garmin/callback` |
| `LIVEBLOCKS_SECRET_KEY` | Liveblocks → Durable Object room import |
| `ADMIN_TOKEN` | Bearer token for `/api/admin/*` (new random value) |
| `SUPABASE_SERVICE_ROLE_KEY` | Phase 2: entitlements (`/api/me/entitlements`), billing webhook, room ownership checks, cross-device Garmin. Server only, never a `VITE_*` value |
| `POLAR_ACCESS_TOKEN` | Phase 2: Polar organization token (scopes `checkouts:write`, `customer_sessions:write`, `subscriptions:read`, `subscriptions:write`); sandbox and production tokens differ |
| `POLAR_WEBHOOK_SECRET` | Phase 2: signing secret of the `https://wayline.run/api/billing/webhook` endpoint (same Polar environment as the token) |
| `POLAR_SERVER` | Phase 2: `sandbox` or `production` (required) |
| `POLAR_ACTIVE_PRODUCT_ID` | Phase 2: the product new checkouts sell (Founding Runner now, Standard later); must equal one of the two below |
| `POLAR_FOUNDING_PRODUCT_ID`, `POLAR_STANDARD_PRODUCT_ID` | Phase 2: the only products that grant Pro |
| `ROOM_TICKET_SECRET` | Phase 2: random 32+ byte secret signing the 60-second room tickets (locking, view-only, co-edit invites). Unset: rooms run without tickets and everyone edits |

Billing stays off (the Worker answers 503 and the SPA hides every upgrade and Pro control) until `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `POLAR_ACCESS_TOKEN`, `POLAR_WEBHOOK_SECRET`, `POLAR_SERVER` and a valid `POLAR_ACTIVE_PRODUCT_ID` are all set. `POLAR_API_URL` and `ROOM_TEST_AUTH` are for local tests only and are ignored off loopback; never set them in production.

**Supabase migrations** (`supabase/migrations/`, applied by hand in order). **Do not apply `20261208090200_saved_routes_limits.sql` before this client is deployed:** it makes Postgres reject a free account's 11th synced route and Pro-only `folder`/`tags`, and only this client handles that rejection (it keeps the route on the device and says so). The client currently live would hit errors on every save above the limit.

Notes:
- Rate limits use the Workers Rate Limiting bindings declared in `wrangler.jsonc` (per IP via `CF-Connecting-IP`, counted per Cloudflare location).
- `/api/og` rasterises with `satori/standalone` + `@resvg/resvg-wasm` and needs more CPU than the Free plan's 10 ms, so production needs Workers Paid. Rendered PNGs are cached in `caches.default` per room and preview version.
- Security headers come from `public/_headers` for static assets and from `worker/lib/headers.ts` for Worker responses.
- `www.wayline.run` requests that reach the Worker are redirected to the apex. Static assets on `www` are served before the Worker runs, so also add a zone Redirect Rule for `www.wayline.run` → `https://wayline.run` (301, preserve path and query string).

## Agent access

`worker/agents/` makes wayline.run usable by AI agents (checked with https://isitagentready.com):

| Path | What |
|---|---|
| `/mcp` | Public MCP server (Streamable HTTP, stateless JSON, no auth). Tool `plan_route` goes through `/api/route`, so it shares its per-IP rate limit (20/min for non-browser callers) and Stadia → FOSSGIS fallback |
| `/` with `Accept: text/markdown`, `/index.md` | Markdown home page; HTML `/` carries an RFC 8288 `Link` header to the documents below |
| `/llms.txt` | llms.txt summary |
| `/.well-known/api-catalog`, `/.well-known/mcp/server-card.json`, `/.well-known/ai-catalog.json`, `/.well-known/agent-skills/index.json` (+ `SKILL.md`), `/.well-known/security.txt` | Discovery documents; any other `/.well-known/*` path is a real 404 |
| `public/robots.txt`, `public/sitemap.xml` | Crawl rules with Content Signals; AI crawlers kept out of `/api/` and shared rooms `/r/` |

Text lives in `worker/agents/content.ts`; keep its free/Pro lists in step with `src/lib/planCopy.ts`.

## Deploying to Vercel (legacy until cutover)

Production still runs on Vercel from `main` and keeps working unchanged until the Cloudflare cutover; do not remove `vercel.json` or `api/*` before then.

1. Push this repo to GitHub and import into Vercel.
2. Add your environment variables in Vercel Project Settings:
   - `VITE_LIVEBLOCKS_PUBLIC_KEY` (from [liveblocks.io/dashboard](https://liveblocks.io/dashboard))
   - `VITE_STADIA_API_KEY` (from [client.stadiamaps.com](https://client.stadiamaps.com/dashboard/))
   - `VITE_MAPBOX_TOKEN` (from [account.mapbox.com](https://account.mapbox.com/access-tokens/))
3. Configure SPA rewrite so `/r/<room-id>` URLs resolve cleanly (already included in `vercel.json`).
