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

**Build variables** (set in Workers Builds, or in the shell before `npm run deploy`): `VITE_SYNC_TRANSPORT=cloudflare` plus the same `VITE_*` values the Vercel project has (`VITE_MAPBOX_TOKEN`, `VITE_STADIA_API_KEY`, `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`). These are inlined into the client bundle; they are not Worker secrets.

**Worker secrets** (`npx wrangler secret put NAME`, add `--env staging` for staging; locally copy `.dev.vars.example` to `.dev.vars`). The shared handlers read them through `process.env`, which `nodejs_compat` fills from bindings:

| Secret | Used by |
|---|---|
| `STADIA_API_KEY` | `/api/route`, `/api/elevation` (falls back to public Valhalla) |
| `MAPBOX_TOKEN` | `/api/og` map background |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` | `/api/preview`, `/api/og`, room-meta link previews |
| `GARMIN_CLIENT_ID`, `GARMIN_CLIENT_SECRET` | `/api/garmin/*` |
| `GARMIN_TOKEN_SECRET` | Garmin cookie encryption. **Copy Vercel's effective value verbatim** (Vercel uses `GARMIN_CLIENT_SECRET` when it is unset) or every connected user is signed out of Garmin |
| `GARMIN_REDIRECT_URI` | Optional; defaults to `https://wayline.run/api/garmin/callback` |
| `LIVEBLOCKS_SECRET_KEY` | Liveblocks → Durable Object room import |
| `ADMIN_TOKEN` | Bearer token for `/api/admin/*` (new random value) |

Notes:
- Rate limits use the Workers Rate Limiting bindings declared in `wrangler.jsonc` (per IP via `CF-Connecting-IP`, counted per Cloudflare location).
- `/api/og` rasterises with `satori/standalone` + `@resvg/resvg-wasm` and needs more CPU than the Free plan's 10 ms, so production needs Workers Paid. Rendered PNGs are cached in `caches.default` per room and preview version.
- Security headers come from `public/_headers` for static assets and from `worker/lib/headers.ts` for Worker responses.
- `www.wayline.run` requests that reach the Worker are redirected to the apex. Static assets on `www` are served before the Worker runs, so also add a zone Redirect Rule for `www.wayline.run` → `https://wayline.run` (301, preserve path and query string).

## Deploying to Vercel (legacy until cutover)

Production still runs on Vercel from `main` and keeps working unchanged until the Cloudflare cutover; do not remove `vercel.json` or `api/*` before then.

1. Push this repo to GitHub and import into Vercel.
2. Add your environment variables in Vercel Project Settings:
   - `VITE_LIVEBLOCKS_PUBLIC_KEY` (from [liveblocks.io/dashboard](https://liveblocks.io/dashboard))
   - `VITE_STADIA_API_KEY` (from [client.stadiamaps.com](https://client.stadiamaps.com/dashboard/))
   - `VITE_MAPBOX_TOKEN` (from [account.mapbox.com](https://account.mapbox.com/access-tokens/))
3. Configure SPA rewrite so `/r/<room-id>` URLs resolve cleanly (already included in `vercel.json`).
