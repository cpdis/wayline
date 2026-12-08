#!/usr/bin/env node
/**
 * Two-browser check of the Cloudflare realtime transport against a local Worker.
 *
 *   VITE_SYNC_TRANSPORT=cloudflare npx vite build
 *   npx wrangler dev --port 8787 --var ADMIN_TOKEN:e2e-admin-token
 *   node scripts/e2e-browser.mjs [http://localhost:8787] [--screenshots <dir>]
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

async function openUser(browser, name, color) {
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
  page.on('pageerror', (err) => consoleErrors.push(String(err)));
  page.on('websocket', (ws) => sockets.push(ws.url()));
  page.on('request', (req) => {
    if (req.url().includes('liveblocks')) consoleErrors.push(`unexpected Liveblocks request: ${req.url()}`);
  });
  await page.goto(`${BASE}/r/${ROOM}`);
  await page.waitForSelector('#course-title-input', { timeout: 20_000 });
  return { name, context, page, consoleErrors, sockets };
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
          (await alice.page.locator('.sync-dot.connected').count()) === 1 &&
          (await bob.page.locator('.sync-dot.connected').count()) === 1,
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
    check('new room has the default title', (await alice.page.inputValue('#course-title-input')) === 'Untitled Course');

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
