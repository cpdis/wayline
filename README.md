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

## Deploying to Vercel
1. Push this repo to GitHub and import into Vercel.
2. Add your environment variables in Vercel Project Settings:
   - `VITE_LIVEBLOCKS_PUBLIC_KEY` (from [liveblocks.io/dashboard](https://liveblocks.io/dashboard))
   - `VITE_STADIA_API_KEY` (from [client.stadiamaps.com](https://client.stadiamaps.com/dashboard/))
   - `VITE_MAPBOX_TOKEN` (from [account.mapbox.com](https://account.mapbox.com/access-tokens/))
3. Configure SPA rewrite so `/r/<room-id>` URLs resolve cleanly (already included in `vercel.json`).
