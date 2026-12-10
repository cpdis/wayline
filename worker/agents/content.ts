/**
 * Agent-facing text for wayline.run: the Markdown home page (served for `Accept: text/markdown`),
 * /llms.txt and the Agent Skill. Plain strings so the Worker serves them without touching assets.
 * Keep facts in step with src/lib/planCopy.ts (free vs Pro) when features change.
 */

export const SITE_ORIGIN = 'https://wayline.run';
export const MCP_SERVER_NAME = 'run.wayline/route-planner';
export const MCP_SERVER_VERSION = '1.0.0';

const FREE_FEATURES = [
  'Plan running, walking and cycling routes on a map, snapped to trails and roads (Valhalla routing on OpenStreetMap)',
  'Real-time co-editing: share a secret `/r/<room-id>` link and plan together with live cursors and map comments',
  'Routing per segment: Trail (favours paths, greenways and quiet roads), Direct (shortest) or Manual (straight line)',
  'Interactive elevation profile with grade, plus km or mile markers',
  'GPX and TCX export, and Send to Garmin',
];

const PRO_FEATURES = [
  'Unlimited saved routes with folders, tags, search and duplicate',
  'GPX, FIT and TCX import',
  'View-only share links, room locking and co-edit invites',
  'Water fountain, toilet and cafe overlay; gradient route colouring',
  'Race-day pace and aid-station ETA cards',
  'Variant voting, personal and crew heatmaps, smart loop generator',
];

const AGENT_ACCESS = `## For AI agents

- **MCP server** (Streamable HTTP, no auth): \`${SITE_ORIGIN}/mcp\`. Tools: \`plan_route\` (route between
  waypoints for a run, walk or ride: distance, climb, moving-time estimate, optional GPX).
  Server card: \`${SITE_ORIGIN}/.well-known/mcp/server-card.json\`.
- **Agent Skill**: \`${SITE_ORIGIN}/.well-known/agent-skills/wayline-route-planning/SKILL.md\`
  (index: \`/.well-known/agent-skills/index.json\`).
- **Catalogs**: \`/.well-known/api-catalog\` (RFC 9727) and \`/.well-known/ai-catalog.json\`.
- Shared rooms (\`/r/<room-id>\`) are private capability links. Do not guess, enumerate or index them.
- Limits: the MCP tools are rate limited per IP (about 20 routes a minute). Please cache results.`;

export const HOME_MARKDOWN = `---
title: Wayline — multiplayer running and cycling route planner
url: ${SITE_ORIGIN}/
mcp: ${SITE_ORIGIN}/mcp
---

# Wayline

Wayline is a multiplayer route planner for running and cycling. Plan a course on the map with
friends in real time, check the elevation profile, and send it to a Garmin watch.

Open the planner: ${SITE_ORIGIN}/ (a browser app; it needs JavaScript and a map).

## Free

${FREE_FEATURES.map((f) => `- ${f}`).join('\n')}

## Wayline Pro (paid subscription)

${PRO_FEATURES.map((f) => `- ${f}`).join('\n')}

${AGENT_ACCESS}

## Pages

- [Terms of Service](${SITE_ORIGIN}/terms)
- [Privacy Policy](${SITE_ORIGIN}/privacy)
- Contact: hello@wayline.run
`;

export const LLMS_TXT = `# Wayline

> Multiplayer route planner for running and cycling: plan a course with friends in real time,
> check elevation, export GPX/TCX or send it to Garmin. Free to use; Wayline Pro adds saved-route
> library, imports, overlays, pace cards, heatmaps and loop generation.

Wayline is a single-page web app at ${SITE_ORIGIN}/. Agents can use its route planner without a
browser through the MCP server below.

${AGENT_ACCESS}

## Docs

- [Home page as Markdown](${SITE_ORIGIN}/index.md): features, free vs Pro
- [Route planning skill](${SITE_ORIGIN}/.well-known/agent-skills/wayline-route-planning/SKILL.md): how to call the MCP tools well
- [MCP server card](${SITE_ORIGIN}/.well-known/mcp/server-card.json)

## Optional

- [Terms of Service](${SITE_ORIGIN}/terms)
- [Privacy Policy](${SITE_ORIGIN}/privacy)
`;

export const ROUTE_PLANNING_SKILL = `---
name: wayline-route-planning
description: Use when someone wants a running, walking or cycling route between places they name or coordinates they give, with distance, elevation gain, a finish-time estimate or a GPX file. Calls Wayline's public MCP server at ${SITE_ORIGIN}/mcp.
---

# Plan routes with Wayline

Wayline (${SITE_ORIGIN}) plans running and cycling routes on OpenStreetMap. Its MCP server is
public, needs no key, and speaks Streamable HTTP (stateless, JSON responses) at
\`${SITE_ORIGIN}/mcp\`.

## Tool

- \`plan_route\`: 2 to 25 waypoints (\`{ "lat": number, "lon": number }\`, in travel order) and an
  \`activity\` of \`run\` (default), \`walk\` or \`ride\`. Optional \`style\`: \`trail\` (default; prefers
  paths, greenways and quiet roads) or \`direct\` (shortest). Optional \`include_gpx\` returns a GPX 1.1
  track with elevation. Returns distance (km and miles), ascent and descent in metres, and an
  estimated moving time (about 5:30 per km running on the flat, 24 km/h riding, slower when
  climbing; walking is estimated at 6 km/h).

## How to use it well

1. Geocode place names yourself first; the tools take coordinates only.
2. For a loop, repeat the start point as the last waypoint.
3. Keep waypoints sparse (turning points only); the router fills in the path.
4. Ask for GPX only when the user wants a file: it can be large.
5. If a tool returns \`isError\` with "unroutable", move that waypoint onto a nearby road or path.
6. Calls are rate limited per IP (about 20 routes a minute); reuse results instead of re-planning.

To edit the route with friends, or send it to a Garmin watch, the user opens ${SITE_ORIGIN}/ and
imports the GPX (import is a Wayline Pro feature) or rebuilds it on the map.
`;
