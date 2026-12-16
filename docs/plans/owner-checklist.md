# Wayline — what the owner does by hand

Everything here is something Claude did not and will not do: deploys, DNS, production database changes, third-party account setup, and Garmin enablement. Steps are in the order they should happen. Merge the PRs in order (1 → 2 → 3 → 4); each is safe to merge while Vercel is still live.

## 1. Staging on Cloudflare (after merging PR 1; works on the free Workers plan except OG images)

1. `npx wrangler login`.
2. Put the same `VITE_*` values Vercel has into `.env.local` (Supabase URL and publishable key, Mapbox token, Stadia key).
3. Set staging secrets, one `npx wrangler secret put <NAME> --env staging` each:
   - `STADIA_API_KEY`, `MAPBOX_TOKEN`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`
   - `GARMIN_CLIENT_ID`, `GARMIN_CLIENT_SECRET` (`GARMIN_TOKEN_SECRET` only if Vercel has one; unset, the code falls back to the client secret)
   - `LIVEBLOCKS_SECRET_KEY` (lets staging open existing rooms through the bridge)
   - `ADMIN_TOKEN` (new random value, e.g. `openssl rand -hex 32`)
4. `npm run deploy:staging`, then open the `wayline-staging.<account>.workers.dev` URL in two browsers and draw together.

## 2. Production cutover (PR 1)

1. Enable **Workers Paid** ($5/mo). OG images need the CPU allowance.
2. Set the same secrets for production (no `--env`). `GARMIN_TOKEN_SECRET` must equal Vercel's effective value: if Vercel has no `GARMIN_TOKEN_SECRET`, use the value of `GARMIN_CLIENT_SECRET`. Otherwise every connected Garmin user is signed out.
3. Dry-run the room import (imports nothing):
   `LIVEBLOCKS_SECRET_KEY=… WAYLINE_ORIGIN=https://wayline.run ADMIN_TOKEN=… node scripts/migrate-liveblocks.mjs --dry-run`
4. At a quiet time: `npm run deploy`, add `wayline.run` and `www.wayline.run` as custom domains on the Worker, add a zone Redirect Rule from `www.wayline.run` to the apex, and pause the Vercel deployment.
5. Run the import for real, once, **after** the switch (drop `--dry-run`). An imported room is never re-imported.
6. Check: a shared link unfurls with an image, Send to Garmin still works without reconnecting, two devices co-edit.
7. Rollback note: going back to Vercel loses edits made on Cloudflare since the switch.
8. After 7 days: delete the Vercel project and the Liveblocks keys, remove `LIVEBLOCKS_SECRET_KEY` from the Worker, and ask for the Liveblocks cleanup PR.

## 3. Accounts and billing (PR 2)

Do all of this in Polar's **sandbox** against staging first, then repeat in production.

1. **Polar products:** two recurring yearly products with fixed USD prices: Founding Runner $9.99 and Pro $14.99. Note both product ids.
2. **Polar access token** (organization token) with scopes `checkouts:write`, `customer_sessions:write`, `subscriptions:read`, `subscriptions:write`.
3. **Database:** apply `supabase/migrations/*` in filename order (`supabase db push`). Do not apply `20261208090200_saved_routes_limits.sql` before the PR 2 client is deployed; the older client bulk-upserts on sign-in and would trip the new limit.
4. **Worker secrets:**
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `POLAR_ACCESS_TOKEN`
   - `POLAR_SERVER` (`sandbox` on staging, `production` on the live Worker; required)
   - `POLAR_FOUNDING_PRODUCT_ID`, `POLAR_STANDARD_PRODUCT_ID`
   - `POLAR_ACTIVE_PRODUCT_ID` (start with the Founding id; switch to the Standard id later with no deploy)
   - `ROOM_TICKET_SECRET` (new random value; enables locking and view-only links)
5. **Polar webhook**, created last: URL `https://wayline.run/api/billing/webhook` (staging: the workers.dev URL), raw JSON format. Events: `subscription.created`, `subscription.updated`, `subscription.active`, `subscription.canceled`, `subscription.uncanceled`, `subscription.revoked`, `subscription.past_due`, `subscription.cycled`, `subscription.paused`, `subscription.resumed`, `order.refunded` (or simply every `subscription.*` and `order.*` event; unused ones are ignored). Put its signing secret in `POLAR_WEBHOOK_SECRET`.
6. Deploy at a quiet time: once `ROOM_TICKET_SECRET` is set, tabs on the previous bundle must reload to reconnect.
7. Test in sandbox with a real browser: buy, see Pro unlock, lock a room, open the view link in a private window, cancel, refund.
8. **Read the Terms and Privacy pages before launch.** They are a plain-language draft, not legal advice. Specifically: governing law is a marked placeholder suggesting Western Australia; add a support email for refunds (the only contact today is the public GitHub repo); check the price-change and liability wording.
9. Until every billing secret is present the billing endpoints return 503 and the app shows no Pro UI at all, so PR 2 can be deployed before Polar is ready.

## 4. Wave 2 (PR 3)

No new secrets, bindings or migrations. With a real Pro account on staging, check once: Voting mode on/off and Clear votes in the Share menu, the water/toilet/cafe overlay against real OpenStreetMap data, the pace card.

## 5. Wave 3 (PR 4)

1. Apply `20261208090400_heatmaps.sql` (if not already) and `20261208091000_heatmap_crew.sql`.
2. Read the new Heatmaps section of the Privacy page.
3. Try a real Garmin or Strava export on a real device; rendering speed at 1,000 activities was only measured in software rendering.
4. Try the loop generator in a few real places; it was only tested against a simulated router.
5. **Garmin auto-sync stays off** until you: apply to Garmin for Activity API access; check the twelve assumptions marked `ASSUMPTION` in `worker/heatmap/garminSync.ts` against Garmin's partner documentation; update the Garmin app description and privacy policy; point Garmin's activity, deregistration and permission notifications at `/api/garmin/activity` (ping, not push, for activity details). Only then set `GARMIN_ACTIVITY_SYNC_ENABLED=1`.

## 6. Profile photos (R2)

Photos are stored in a Cloudflare R2 bucket, one small JPEG per signed-in account. No Supabase migration and no new secret. The binding is in `wrangler.jsonc`, so **create the bucket before the next deploy of that environment**. Depending on the wrangler version, a deploy without it is either refused or creates the bucket itself; creating it first avoids the question. A refused deploy leaves the running version up.

1. Turn on R2 for the Cloudflare account once: dashboard → **R2 Object Storage**. Cloudflare may ask for a payment method. The free tier is 10 GB; a photo is about 30 KB, so 10,000 accounts with photos come to about 0.3 GB.
2. Staging: `npx wrangler r2 bucket create wayline-avatars-staging`, then `npm run deploy:staging`.
3. On staging, signed in: Settings → **Add photo**. Open the same route in a private window and check your avatar shows the photo there too. Then **Remove** and check both go back to initials.
4. Production (as part of the cutover in section 2, before `npm run deploy`): `npx wrangler r2 bucket create wayline-avatars`.
5. Read the new **Profile photo** line on the Privacy page.

Until the cutover, wayline.run on Vercel has no photo storage and shows no photo controls. The buckets stay private (no public bucket URL, no custom domain): the Worker serves the images.

## Automatic production deploys (optional, one-time setup)

Once set up, merging to `main` deploys wayline.run after CI passes. Until then the deploy job skips and production is deployed with `npm run deploy`.

1. Cloudflare dashboard, My Profile, API Tokens, Create Token, template **Edit Cloudflare Workers**, limited to your account and the wayline.run zone. Copy the token.
2. GitHub, repository Settings, Secrets and variables, Actions. Add **secrets** `CLOUDFLARE_API_TOKEN` (the token) and `CLOUDFLARE_ACCOUNT_ID` (Workers & Pages overview, right-hand side).
3. Same page, **Variables** tab: `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, `VITE_MAPBOX_TOKEN`, with the values from `.env.local`. These are public values that end up in the browser bundle.
4. Anything pushed to `main` now goes live, including commits from other tools. Worker secrets and the staging Worker are still managed by hand.

## Never set on a deployed Worker

`ROOM_TEST_AUTH`, `ROOM_TEST_VIEW_ROLE`, `ROOM_TEST_LIVEBLOCKS_BASE`, `POI_TEST_UPSTREAM_URL`, `POI_TEST_FRESH_SECONDS`, `POLAR_API_URL`, `GARMIN_TEST_BASE`. They are local test hooks and are ignored off loopback, but should not exist in production.

## Not tested, because it needs your accounts

- Anything on a deployed Worker (staging or production).
- The real Liveblocks API (room bridge and bulk import ran only against a simulated one).
- Real Polar checkout, portal and webhooks; real Supabase with the migrations applied; Supabase's security advisor.
- Real Garmin OAuth with cross-device sync; real Stadia/Valhalla, Mapbox and Overpass responses.
- Profile photos against a real R2 bucket (they ran against wrangler's local stand-in), and picking a photo on a real phone (HEIC from an iPhone camera, in particular).
- The saved-routes TLA+ model was extended but not re-run through the model checker.

## Decisions made for you that you can overrule

- A room's owner (for locking) is its creator, or the first signed-in Pro user to lock a room with no recorded creator. Every migrated room is in the second group.
- Free accounts sync up to 10 routes to the cloud; existing rows above that stay usable.
- A profile photo needs a sign-in (free accounts included), so storage cannot be filled anonymously. Photos are public to anyone who has the link, because room guests without an account must be able to see them.
- Duplicate route is Pro (one flag in `RoutesModal.tsx`). Distance markers are free.
- Surface colouring was not built: it needs a second paid routing call per leg. Gradient colouring shipped.
- A full refund also cancels the subscription at Polar so it cannot renew.
- Anonymous guests can vote. Anonymous votes can be stuffed or flipped by a determined guest; signed-in votes cannot.
- Crew heatmap is visible only to Pro users who share their own in that room, and is described as shared, not anonymous.
