#!/usr/bin/env node
/**
 * Two-browser check of the Cloudflare realtime transport against a local Worker.
 *
 *   VITE_SYNC_TRANSPORT=cloudflare npx vite build
 *   npx wrangler dev --port 8787 --var ADMIN_TOKEN:e2e-admin-token \
 *     --var ROOM_TICKET_SECRET:local-e2e-secret --var ROOM_TEST_AUTH:1
 *   node scripts/e2e-browser.mjs [http://localhost:8787] [--screenshots <dir>]
 *
 * The last two vars enable the locking / view-only section (tickets, plus the loopback-only
 * `Bearer test:<userId>:<plan>` identity the script uses to act as the room's Pro owner). Without
 * them that section is skipped and the rest runs against the Phase 1 fallback.
 *
 * Needs Playwright resolvable from Node (it is not a dependency of this repo).
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = process.argv.find((a) => a.startsWith('http')) ?? 'http://localhost:8787';
const shotsAt = process.argv.indexOf('--screenshots');
const SHOT_DIR = shotsAt > 0 ? process.argv[shotsAt + 1] : null;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? 'e2e-admin-token';
const ROOM = `e2e-${Math.random().toString(36).slice(2, 10)}`;

let passed = 0;
const failures = [];
function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ok    ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function exportDoc() {
  const res = await fetch(`${BASE}/api/admin/rooms/${ROOM}/export`, {
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  return (await res.json()).doc;
}

async function eventually(fn, label, timeoutMs = 8000) {
  const start = Date.now();
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    if (Date.now() - start > timeoutMs) {
      console.log(`  (timed out waiting for ${label}; last = ${String(last)})`);
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function openUser(browser, name, color, target = `/r/${ROOM}`) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(
    ([profile]) => {
      localStorage.setItem('wayline:user_profile_v1', JSON.stringify(profile));
      localStorage.setItem(
        'wayline:onboarding_v1',
        JSON.stringify({ profileCompleted: true, routesHintDismissed: true, exportHintDismissed: true })
      );
    },
    [{ userId: `usr_${name.toLowerCase()}01`, name, color }]
  );
  const page = await context.newPage();
  const consoleErrors = [];
  const sockets = [];
  const requests = [];
  page.on('pageerror', (err) => consoleErrors.push(String(err)));
  page.on('websocket', (ws) => sockets.push(ws.url()));
  page.on('request', (req) => {
    requests.push(req.url());
    if (req.url().includes('liveblocks')) consoleErrors.push(`unexpected Liveblocks request: ${req.url()}`);
  });
  await page.goto(target.startsWith('http') ? target : `${BASE}${target}`);
  await page.waitForSelector('#course-title-input', { timeout: 20_000 });
  return { name, context, page, consoleErrors, sockets, requests };
}

// ---------------------------------------------------------------------------------------------
// Locking / view-only. The script plays the room's signed-in Pro owner over HTTP (the browser has
// no Supabase session locally); the pages are anonymous guests.

const OWNER_ID = '3f0c9a52-7d1e-4b7a-9d55-0c1f6f1f2a10';

async function ownerApi(action, body = {}) {
  const res = await fetch(`${BASE}/api/rooms/${ROOM}/${action}`, {
    method: 'POST',
    headers: { Origin: BASE, 'Content-Type': 'application/json', Authorization: `Bearer test:${OWNER_ID}:pro` },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const storedAccess = (user) =>
  user.page.evaluate((room) => JSON.parse(localStorage.getItem('wayline:room-access:v1') ?? '{}')[room] ?? {}, ROOM);

/** Ids of controls that change the route; none may exist for a view-role page. */
const EDIT_CONTROLS = [
  '#mode-trail-btn', '#mode-direct-btn', '#mode-manual-btn', '#tool-select-btn', '#tool-comment-btn',
  '#action-undo-btn', '#action-redo-btn', '#action-reverse-btn', '#action-outback-btn', '#action-loop-btn',
  '#branch-variant-btn', '#spice-menu-btn',
];

async function editControlsPresent(user) {
  const found = [];
  for (const selector of EDIT_CONTROLS) {
    if ((await user.page.locator(selector).count()) > 0) found.push(selector);
  }
  return found;
}

/** The logo carries a dot only while the connection has a problem; the state is also there as text. */
const isConnected = async (user) =>
  (await user.page.locator('#sync-status').textContent()) === 'Connected' && (await user.page.locator('.sync-dot').count()) === 0;

const isViewOnlyUi = async (user) =>
  (await user.page.locator('#view-only-indicator').count()) === 1 && (await editControlsPresent(user)).length === 0;
const isEditUi = async (user) =>
  (await user.page.locator('#view-only-indicator').count()) === 0 && (await user.page.locator('#mode-manual-btn').count()) === 1;

async function accessSection(browser, alice, bob) {
  console.log('\nLocking and view-only');
  const probe = await fetch(`${BASE}/api/rooms/${ROOM}/ticket`, {
    method: 'POST',
    headers: { Origin: BASE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ uid: 'usr_probe01' }),
  }).then((r) => r.json());
  const testAuth = (await ownerApi('unlock')).status !== 401;
  if (probe.ticket === null || !testAuth) {
    console.log('  (skipped: start wrangler with --var ROOM_TICKET_SECRET:… --var ROOM_TEST_AUTH:1)');
    return false;
  }

  check('every room socket was opened with a ticket and nothing else', [...alice.sockets, ...bob.sockets].every((u) => /\/ws\?ticket=v1\.[\w-]+\.[\w-]+$/.test(u)), alice.sockets.join());
  const creatorSecret = (await storedAccess(alice)).creatorSecret;
  check('the browser that created the room kept a creator secret', typeof creatorSecret === 'string' && creatorSecret.length >= 43);
  check('a browser that joined later kept none', (await storedAccess(bob)).creatorSecret === undefined);

  // Two waypoints so the export stays available throughout.
  await clickMap(alice, 760, 520);
  await eventually(async () => (await exportDoc()).waypointOrder.length === 2, 'second waypoint');

  await bob.page.evaluate(() => {
    window.waylineUpgradeEvents = [];
    window.addEventListener('wayline:upgrade', (e) => window.waylineUpgradeEvents.push(e.detail?.feature));
  });
  // This build has no Supabase client, so the host has no billing: Pro controls must be hidden
  // rather than shown and dead. Share stays the one-click copy it is on Liveblocks.
  await bob.page.locator('#collab-link-btn').click();
  await bob.page.waitForSelector('.collab-popover');
  check('without billing, Share offers the link and Chaos (someone else is here), with no Pro lock row', (await bob.page.locator('#collab-copy-link-btn').count()) === 1 && (await bob.page.locator('#chaos-mode-btn').count()) === 1 && (await bob.page.locator('#lock-room-toggle').count()) === 0);
  await bob.page.keyboard.press('Escape');
  check('…and asks nobody to upgrade', (await bob.page.locator('.collab-popover').count()) === 0 && JSON.stringify(await bob.page.evaluate(() => window.waylineUpgradeEvents)) === '[]');
  check('…and does not lock the room', await isEditUi(bob));
  if (SHOT_DIR) await bob.page.screenshot({ path: `${SHOT_DIR}/share-guest-no-billing.png` });

  const rival = await fetch(`${BASE}/api/rooms/${ROOM}/lock`, { method: 'POST', headers: { Origin: BASE, Authorization: 'Bearer test:9b2d6c1e-0a4f-4e0b-8a3c-5d7e9f1a2b3c:pro' } });
  check('a Pro user without the creator secret cannot lock this room', rival.status === 403);
  const locked = await ownerApi('lock', { creatorSecret });
  check('the Pro creator locks the room', locked.status === 200 && locked.body.locked === true && locked.body.claimed === true, JSON.stringify(locked));

  check('both open pages turn view-only live: indicator shown, no editing controls', await eventually(async () => (await isViewOnlyUi(alice)) && (await isViewOnlyUi(bob)), 'view-only UI'), (await editControlsPresent(bob)).join());
  check('title is read-only and sport is disabled', (await bob.page.locator('#course-title-input').getAttribute('readonly')) !== null && (await bob.page.locator('#sport-run-btn').isDisabled()));
  check('no "tap to start" hint or draw cursor for a viewer', (await bob.page.locator('.empty-hint').count()) === 0 && (await bob.page.locator('.map-root.cursor-draw').count()) === 0);
  if (SHOT_DIR) await bob.page.screenshot({ path: `${SHOT_DIR}/view-only.png` });

  const before = JSON.stringify(await exportDoc());
  const markersBefore = await markers(bob);
  await clickMap(bob, 560, 560);
  await clickMap(bob, 900, 300);
  const box = await bob.page.locator('.waypoint-marker').first().boundingBox();
  await bob.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await bob.page.mouse.down();
  await bob.page.mouse.move(box.x + 120, box.y + 90, { steps: 8 });
  await bob.page.mouse.up();
  await bob.page.locator('.waypoint-marker').first().click({ force: true });
  await bob.page.keyboard.press('Control+z');
  await bob.page.keyboard.press('c');
  await clickMap(bob, 640, 600);
  await new Promise((resolve) => setTimeout(resolve, 800));
  check('a viewer cannot add a waypoint by clicking the map', (await markers(bob)) === markersBefore && (await markers(alice)) === markersBefore);
  check('nor drag one, open its edit menu, undo, or drop a comment', (await bob.page.locator('.wp-menu, .comment-popover').count()) === 0);
  check('the server document is untouched by all of that', JSON.stringify(await exportDoc()) === before);
  check('the page stayed connected and never reloaded its session', (await isConnected(bob)) && bob.sockets.length === 1, String(bob.sockets.length));

  check('viewing tools remain: fit route, zoom, export', (await bob.page.locator('#action-fit-btn').count()) === 1 && !(await bob.page.locator('#export-gpx-btn').isDisabled()));
  await bob.page.locator('#export-gpx-btn').click();
  check('export opens for a viewer with the GPX download enabled', await eventually(async () => (await bob.page.locator('#confirm-download-gpx-btn').count()) >= 1 && !(await bob.page.locator('#confirm-download-gpx-btn').first().isDisabled()), 'export modal'));
  const download = bob.page.waitForEvent('download', { timeout: 8000 }).catch(() => null);
  await bob.page.locator('#confirm-download-gpx-btn').first().click();
  const file = await download;
  check('a viewer can download the GPX', file !== null && /\.gpx$/i.test(file.suggestedFilename()), file?.suggestedFilename());
  await bob.page.keyboard.press('Escape');
  if ((await bob.page.locator('.modal-backdrop').count()) > 0) await bob.page.locator('.modal-backdrop').click({ position: { x: 5, y: 5 } });

  await bob.page.locator('#collab-link-btn').click();
  check('Share for a locked-out guest: copy link plus a "locked by the owner" note, no lock toggle', (await bob.page.locator('#collab-copy-link-btn').count()) === 1 && (await bob.page.locator('#collab-locked-note').count()) === 1 && (await bob.page.locator('#lock-room-toggle').count()) === 0);
  await bob.page.keyboard.press('Escape');

  const carol = await openUser(browser, 'Carol', '#16A34A');
  check('a guest opening the locked room starts view-only and sees the route', (await eventually(() => isViewOnlyUi(carol), 'carol view-only')) && (await markers(carol)) === markersBefore);
  await carol.context.close();

  const invite = await ownerApi('invite');
  const token = invite.body.editToken;
  check('owner mints a co-edit invite link with the token in the fragment', invite.status === 200 && invite.body.inviteUrl === `${BASE}/r/${ROOM}#edit=${token}`, JSON.stringify(invite.body));
  const dave = await openUser(browser, 'Dave', '#7C3AED', invite.body.inviteUrl);
  check('the invite holder can edit the locked room', await eventually(() => isEditUi(dave), 'dave edit UI'));
  check('the token was stripped from the address bar', dave.page.url() === `${BASE}/r/${ROOM}`, dave.page.url());
  check('…kept in this browser for the room', (await storedAccess(dave)).editToken === token);
  check('…and never put in a request URL or the socket URL', ![...dave.requests, ...dave.sockets].some((u) => u.includes(token)));
  await dave.page.locator('#mode-manual-btn').click();
  await clickMap(dave, 560, 560);
  check('the invite holder\'s waypoint lands and shows for the viewers', await eventually(async () => (await markers(bob)) === markersBefore + 1 && (await exportDoc()).waypointOrder.length === markersBefore + 1, 'dave waypoint'));

  await dave.page.goto(`${BASE}/r/${ROOM}?mode=view`);
  await dave.page.waitForSelector('#course-title-input');
  check('?mode=view opens read-only even for someone who can edit', await eventually(() => isViewOnlyUi(dave), 'mode=view'));
  await dave.context.close();

  const unlocked = await ownerApi('unlock');
  check('owner unlocks', unlocked.status === 200 && unlocked.body.locked === false);
  check('editing controls come back live for the guests', await eventually(async () => (await isEditUi(alice)) && (await isEditUi(bob)), 'edit UI restored'));
  await clickMap(bob, 900, 300);
  check('…and their edits land again', await eventually(async () => (await exportDoc()).waypointOrder.length === markersBefore + 2, 'bob waypoint after unlock'));
  await eventually(async () => (await bob.page.locator('.avatar-chip').count()) === 2, 'guests left');
  return true;
}

// ---------------------------------------------------------------------------------------------
// Variant voting. The script (as the room's Pro owner, over HTTP) turns Voting Mode on; the two
// pages are anonymous guests who vote with the 👍 pills on the variant tabs.

const MAIN_PILL = '.vote-pill[data-vote-for="main"]';
const ALT_PILL = '.vote-pill:not([data-vote-for="main"])';
const pillCount = (user, selector) => user.page.locator(`${selector} .vote-count`).first().innerText();
const pillPressed = (user, selector) => user.page.locator(selector).first().getAttribute('aria-pressed');
const mainSelected = (user) => user.page.locator('#variant-main-btn').getAttribute('aria-selected');

async function serverVoting() {
  const res = await fetch(`${BASE}/api/admin/rooms/${ROOM}/export`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
  return (await res.json()).voting;
}

async function votingSection(alice, bob) {
  console.log('\nVariant voting');
  check('no vote pills while voting is off', (await alice.page.locator('.vote-pill').count()) === 0 && (await bob.page.locator('.vote-pill').count()) === 0);

  await alice.page.locator('#branch-variant-btn').click();
  check('Alice branches an alternate; both pages show two options', await eventually(async () => (await alice.page.locator('.variant-bar [role="tab"]').count()) === 2 && (await bob.page.locator('.variant-bar [role="tab"]').count()) === 2, 'two tabs'));
  check('Alice is on her branch, Bob is still on Main', (await mainSelected(alice)) === 'false' && (await mainSelected(bob)) === 'true');
  check('creating a second option alone shows no pills (voting is still off)', (await bob.page.locator('.vote-pill').count()) === 0);

  const on = await ownerApi('voting', { enabled: true });
  check('the owner turns Voting Mode on', on.status === 200 && on.body.enabled === true, JSON.stringify(on));
  check('a 👍 pill appears on every tab (Main included) for both pages, live', await eventually(async () => (await alice.page.locator('.vote-pill').count()) === 2 && (await bob.page.locator('.vote-pill').count()) === 2 && (await bob.page.locator(MAIN_PILL).count()) === 1, 'pills'));
  check('all counts start at zero and nothing is highlighted', (await pillCount(bob, MAIN_PILL)) === '0' && (await pillCount(bob, ALT_PILL)) === '0' && (await bob.page.locator('.vote-pill.mine, .vote-pill.leading').count()) === 0);

  const docBefore = JSON.stringify(await exportDoc());
  await bob.page.locator(ALT_PILL).click();
  check('Bob\'s vote shows on his own pill', await eventually(async () => (await pillCount(bob, ALT_PILL)) === '1' && (await pillPressed(bob, ALT_PILL)) === 'true', 'bob pill'));
  check('…and on Alice\'s page live, not marked as hers', await eventually(async () => (await pillCount(alice, ALT_PILL)) === '1' && (await pillPressed(alice, ALT_PILL)) === 'false', 'alice sees vote'));
  check('clicking the pill did not switch Bob\'s variant', (await mainSelected(bob)) === 'true' && (await bob.page.locator('.variant-bar [role="tab"][aria-selected="true"]').count()) === 1);
  check('the voted option is highlighted as mine for Bob and as the leader for both', (await bob.page.locator(`${ALT_PILL}.mine.leading`).count()) === 1 && (await alice.page.locator(`${ALT_PILL}.leading:not(.mine)`).count()) === 1);
  check('the server recorded one vote, and not in the document', JSON.stringify((await serverVoting()).tallies) === JSON.stringify({ [await bob.page.locator(ALT_PILL).getAttribute('data-vote-for')]: 1 }) && JSON.stringify(await exportDoc()) === docBefore);

  // Keyboard: the pill is a real button, reachable and toggled without a pointer.
  await alice.page.locator(MAIN_PILL).focus();
  await alice.page.keyboard.press('Enter');
  check('Alice votes for Main from the keyboard; Bob sees it', await eventually(async () => (await pillCount(bob, MAIN_PILL)) === '1' && (await pillPressed(alice, MAIN_PILL)) === 'true', 'keyboard vote'));
  check('…and it did not move Alice off her branch', (await mainSelected(alice)) === 'false');
  check('a tie has no leader', (await alice.page.locator('.vote-pill.leading').count()) === 0 && (await bob.page.locator('.vote-pill.leading').count()) === 0);

  await bob.page.locator(ALT_PILL).click();
  check('Bob withdraws his vote by clicking again; Main now leads for both', await eventually(async () => (await pillCount(alice, ALT_PILL)) === '0' && (await pillPressed(bob, ALT_PILL)) === 'false' && (await alice.page.locator(`${MAIN_PILL}.leading`).count()) === 1 && (await bob.page.locator(`${MAIN_PILL}.leading`).count()) === 1, 'withdraw'));

  // View-only guests can vote.
  check('owner locks the room', (await ownerApi('lock')).status === 200);
  check('Bob is view-only and still has the pills', await eventually(async () => (await isViewOnlyUi(bob)) && (await bob.page.locator('.vote-pill').count()) === 2, 'view-only with pills'));
  const lockedDoc = JSON.stringify(await exportDoc());
  await bob.page.locator(MAIN_PILL).click();
  check('a view-only guest\'s vote is counted and shown to everyone', await eventually(async () => (await pillCount(alice, MAIN_PILL)) === '2' && (await pillPressed(bob, MAIN_PILL)) === 'true', 'viewer vote'));
  check('…without changing the document or reloading the session', JSON.stringify(await exportDoc()) === lockedDoc && (await isConnected(bob)) && (await isViewOnlyUi(bob)));
  check('owner unlocks', (await ownerApi('unlock')).status === 200);
  await eventually(() => isEditUi(bob), 'bob edit again');

  await bob.page.reload();
  await bob.page.waitForSelector('#course-title-input');
  check('after a reload Bob still sees the tallies and his own vote', await eventually(async () => (await bob.page.locator('.vote-pill').count()) === 2 && (await pillCount(bob, MAIN_PILL)) === '2' && (await pillPressed(bob, MAIN_PILL)) === 'true', 'votes after reload'));

  await bob.page.locator('#collab-link-btn').click();
  await bob.page.waitForSelector('.collab-popover');
  check('no Voting mode toggle where billing is unavailable (this local Worker has none)', (await bob.page.locator('#voting-mode-toggle, #clear-votes-btn').count()) === 0);
  await bob.page.keyboard.press('Escape');

  const off = await ownerApi('voting', { enabled: false });
  check('the owner turns Voting Mode off; the pills disappear for both, live', off.status === 200 && (await eventually(async () => (await alice.page.locator('.vote-pill').count()) === 0 && (await bob.page.locator('.vote-pill').count()) === 0, 'pills gone')));
  check('the votes are kept on the server', JSON.stringify((await serverVoting()).tallies) === JSON.stringify({ main: 2 }));
  await eventually(async () => (await bob.page.locator('.avatar-chip').count()) === 2, 'two avatars');
}

const markers = (user) => user.page.locator('.waypoint-marker').count();
const undoDisabled = (user) => user.page.locator('#action-undo-btn').isDisabled();
const clickMap = (user, x, y) => user.page.mouse.click(x, y);

async function main() {
  console.log(`Room ${BASE}/r/${ROOM}`);
  const browser = await chromium.launch();
  try {
    const alice = await openUser(browser, 'Alice', '#E11D48');
    const bob = await openUser(browser, 'Bob', '#2563EB');

    console.log('\nConnection');
    check('Alice opened the room WebSocket', alice.sockets.some((u) => u.includes(`/api/rooms/${ROOM}/ws`)), alice.sockets.join());
    check(
      'both show the live "connected" status',
      await eventually(
        async () =>
          (await isConnected(alice)) &&
          (await isConnected(bob)),
        'connected dots'
      )
    );
    check(
      'each sees two avatars (self + peer)',
      await eventually(
        async () =>
          (await alice.page.locator('.avatar-chip').count()) === 2 &&
          (await bob.page.locator('.avatar-chip').count()) === 2,
        'avatars'
      )
    );
    check('new room has the default title', (await alice.page.inputValue('#course-title-input')) === 'Untitled route');

    console.log('\nDrawing');
    await alice.page.locator('#mode-manual-btn').click(); // straight legs: no routing API needed
    await clickMap(alice, 500, 400);
    check('Alice\'s waypoint appears on her map', await eventually(async () => (await markers(alice)) === 1, 'alice marker'));
    check('…and on Bob\'s map', await eventually(async () => (await markers(bob)) === 1, 'bob marker'));
    check('server has one waypoint', await eventually(async () => (await exportDoc()).waypointOrder.length === 1, 'export 1'));
    check('default mode change synced to Bob (not an undo step for Alice)', (await exportDoc()).defaultMode === 'manual');

    await clickMap(bob, 700, 450);
    check('Bob\'s waypoint appears for both', await eventually(async () => (await markers(alice)) === 2 && (await markers(bob)) === 2, 'two markers'));
    await clickMap(alice, 620, 300);
    check('third waypoint appears for both', await eventually(async () => (await markers(alice)) === 3 && (await markers(bob)) === 3, 'three markers'));
    const before = await exportDoc();
    const [idA1, idB, idA2] = before.waypointOrder;

    console.log('\nUndo is per user');
    check('both can undo', !(await undoDisabled(alice)) && !(await undoDisabled(bob)));
    await alice.page.locator('#action-undo-btn').click();
    check('Alice\'s undo removes one marker everywhere', await eventually(async () => (await markers(alice)) === 2 && (await markers(bob)) === 2, 'undo 1'));
    let doc = await exportDoc();
    check('it removed Alice\'s latest waypoint, not Bob\'s', JSON.stringify(doc.waypointOrder) === JSON.stringify([idA1, idB]), JSON.stringify(doc.waypointOrder));

    await alice.page.locator('#action-undo-btn').click();
    await eventually(async () => (await markers(bob)) === 1, 'undo 2');
    doc = await exportDoc();
    check('Alice\'s second undo removes her first waypoint; Bob\'s survives', JSON.stringify(doc.waypointOrder) === JSON.stringify([idB]), JSON.stringify(doc.waypointOrder));
    check('Alice has nothing left to undo, though Bob\'s edit is still there', await undoDisabled(alice));
    check('Bob can still undo his own edit', !(await undoDisabled(bob)));

    await alice.page.locator('#action-redo-btn').click();
    check('Alice\'s redo brings her waypoint back for both', await eventually(async () => (await markers(alice)) === 2 && (await markers(bob)) === 2, 'redo'));

    await bob.page.keyboard.press('Control+z');
    await eventually(async () => (await exportDoc()).waypointOrder.length === 1, 'bob undo');
    doc = await exportDoc();
    check('Bob\'s Ctrl+Z removes only Bob\'s waypoint', JSON.stringify(doc.waypointOrder) === JSON.stringify([idA1]), JSON.stringify(doc.waypointOrder));
    void idA2;

    console.log('\nMeta and reload');
    await bob.page.fill('#course-title-input', 'Sunday Long Run');
    await bob.page.keyboard.press('Enter');
    await bob.page.locator('#sport-bike-btn').click();
    check('title typed by Bob shows for Alice', await eventually(async () => (await alice.page.inputValue('#course-title-input')) === 'Sunday Long Run', 'title'));
    check('server has title + sport', await eventually(async () => {
      const d = await exportDoc();
      return d.title === 'Sunday Long Run' && d.sport === 'bike';
    }, 'meta export'));

    await alice.page.reload();
    await alice.page.waitForSelector('#course-title-input');
    check('after reload Alice gets the persisted room', await eventually(async () => (await alice.page.inputValue('#course-title-input')) === 'Sunday Long Run' && (await markers(alice)) === 1, 'reload'));
    check('Bob sees exactly two avatars again (no ghost of the old tab)', await eventually(async () => (await bob.page.locator('.avatar-chip').count()) === 2, 'avatars after reload'));

    if (await accessSection(browser, alice, bob)) await votingSection(alice, bob);

    console.log('\nPresence and disconnect');
    await alice.page.mouse.move(400, 500);
    await alice.page.mouse.move(420, 520, { steps: 5 });
    check('Bob sees Alice\'s live cursor', await eventually(async () => (await bob.page.locator('.remote-cursor').count()) >= 1, 'remote cursor'));
    if (SHOT_DIR) {
      await alice.page.screenshot({ path: `${SHOT_DIR}/alice.png` });
      await bob.page.screenshot({ path: `${SHOT_DIR}/bob.png` });
    }
    await alice.context.close();
    check('when Alice leaves, her avatar disappears for Bob', await eventually(async () => (await bob.page.locator('.avatar-chip').count()) === 1, 'leave'));

    check('no page errors and no Liveblocks requests', alice.consoleErrors.length + bob.consoleErrors.length === 0, [...alice.consoleErrors, ...bob.consoleErrors].join(' | '));
  } finally {
    await browser.close();
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) process.exit(1);
}

await main();
