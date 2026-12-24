---
paths:
  - "server/src/demo*"
  - "server/src/demoData/**"
  - "server/src/usage*"
  - "server/src/jsonResponse*"
  - "server/src/requestContext*"
  - "server/src/visitedPagesWarm*"
  - "server/scripts/publish-demo-market.ts"
  - "server/scripts/generate-demo-data.ts"
  - "client/src/demo*"
  - "client/src/components/layout/DemoTour.tsx"
  - "client/src/dashboardFold*"
  - "client/vite.config.ts"
  - "render.yaml"
  - "scripts/server-deploy.sh"
  - "scripts/release-demo.sh"
---

# Hosted demo, usage log, performance profiling (nw-tracker)

> How each part works is in its module's header comment; this file holds what a change must keep, and why. A section
> named in «…» that is not in this file is in `AGENTS.md` or in the file its index names for it.

## Hosted demo (Render)

One Render web service (`render.yaml`) on synthetic data, with no login, mostly read-only.

**Releasing** (`scripts/release-demo.sh`)

- **Release branch `demo`: releasing is the user's call.** Never push `demo` by hand or release unasked.
- **Command:** `npm run release:demo`. After `--`: a commit, `--yes`, `--rollback <sha>`, `--without-home-server`.
  - It releases only a commit of `origin/main` that the home server runs, or one before it, so the demo only gets what
    passed the test gate. It refuses a dirty tree, a non-fast-forward without `--rollback`, and a stale market asset.
  - `RELEASE_DEMO_HOME_URL` (environment or root `.env`) has no default on purpose: a dev server on this machine would
    answer for it. `--without-home-server` is only for the day that machine is gone.
  - Optional and off: `NW_DEPLOY_RELEASE_DEMO=1` with `RELEASE_DEMO_PUSH_REMOTE` in the deploy plist releases each
    healthy home deploy (`release_demo_after_deploy`).
- Each deploy takes the demo down for about 40 s. A new OG image ships with the next release, not alone.
- **The repo is public and holds no personal data, in the tree or in history.** The author's name and email as
  attribution (and the landing page's contact link in history) are intended. `demo` carries only published `main`
  commits.
- **First setup:** Render → New → Blueprint, on the `demo` branch.
- **`render.yaml`'s comments hold why** the build and start commands look as they do (512 MB of memory, patched
  packages, compiled-in-place JavaScript, the undeclared custom domain). Read them before changing either.

**Never real data**

- **Never put real data behind `DEMO_MODE`.** Give it a dedicated file in `NW_TRACKER_TEST_DB`. The boot refuses only
  an unset value, and only after `db.ts` has opened the default database. The generator and publish scripts import
  `db.ts` before their check too, so never start demo mode or those scripts without the variable.
- **Nothing generated carries a machine path:** stored stacks and the recorded model call are made neutral.
- **The generator leaves the checkout's triage folder alone** (it is a live worker's on a machine that runs one):
  the demo's is `demoTriageDir`, and a generated job ends with `completeJob`, never `completeClaimedJob`.

**The database outlives deploys** (`demoStory.ts`, `demoPlace.ts`, `scripts/build-demo-db.ts`)

- **A change outside `demoData/` that needs the demo's stored rows changed needs a migration**, as on the home server.
  A deploy by day only migrates the database on the disk, so it serves the old rows until a nightly story, where one
  runs. Any edit inside `demoData/` (tests aside, a comment too) or to the generator script regenerates it, as does
  a new schema baseline.
- **`DEMO_REGENERATE=1` on the service forces a new database.** Remove it after the deploy.
- **Generation never runs at boot on Render:** the persistent disk makes Render stop the old instance before the new
  one boots. A failed build leaves the old version serving. «Restart service» starts the latest build.

**The story is told again every night** (`demoRebuild.ts`)

- The generator cannot add a day, and it does not fit the 512 MB instance. So after the nightly market publish the home
  server calls Render's deploy hook, and Render's build generates.
- `DEMO_DEPLOY_HOOK_URL` (home server's `.env`) is a secret. Unset means no nightly rebuild.
- Only from 01:00 to 03:00 Chile, so a publish catching up at boot never takes the demo down by day.

**The market comes from the home server** (`demoMarketPublishJob.ts`, `demoData/demoMarketArtifact.ts`)

- **The publish runs on a scratch database**, never the live one: the loader writes through the process's `db`.
- **By hand:** `npm run demo:publish-market -w nw-tracker-server -- --upload`. It needs `DEMO_MARKET_PUBLISH_TOKEN`
  (a fine-grained token, Contents read and write), `BCENTRAL_EMAIL` and `BCENTRAL_PASSWORD`.
- **A new asset must be published before a demo release that changes `DEMO_MARKET_ARTIFACT_SCHEMA_VERSION`, the demo's
  tickers or a market table's columns.** `release:demo` checks only the asset's age, so the Render build is what fails.
- **If the published asset cannot be used**, the rollback is to make `scripts/build-demo-db.ts` run
  `npm run demo:generate:fetch` (`--real-market`, the build fetches itself) in place of `demo:generate`.
  `--market-asset-file=<path>` rehearses from a local asset.
- **The committed Santiago snapshot serves direct fetches and local boots**, and is refused when over 7 days old:
  `npm run demo:refresh-santiago-snapshot -w nw-tracker-server`, from a machine that reaches the Bolsa.

**Syncs while someone browses** (`demoMarketActivity.ts`, `demoAnalytics.ts`)

- **Only the running app's requests wake the market syncs** (they carry `x-nw-api-version`). A page load alone, a
  preload, a bot or `/api/health` wakes nothing, so scanners and the heartbeat cost no syncs.
- **The demo does not dim stale accounts or show the mortgage UF reminder, on purpose** (`config.ts`).

**The story** (`server/src/demoData/`, order in `generate.ts`)

- **No personal data:** every figure in `person.ts` is hand-tuned.
- **Documents go in through the real import functions.** Only rows no document carries are written directly.
- **Add each new pay year to `US_TAX_YEARS` before January 1:** the declared US income regime needs January's pays.
- **A new merchant must not share a vendor with another category's merchants:** category rules are global per vendor.
- **The demo's fund accounts carry the `fintual_goal` role and no certificate key.** A reader that tells a fund goal by
  its key instead of the profile's quantity misses them.
- **Record the replayed model answer again** (`demoData/triage/bank-balance-s3/`, its «how») when the triage prompt,
  schema or slice changes.
- About tells the same story in its own copy (`demo.about.story` and `demo.about.tax` in `master.json`).

**The demo's front door** (`DemoHomePage.tsx`, its CSS module, `DemoTour.tsx`)

- With `VITE_DEMO_MODE`, `/` is About and the dashboard is `/dashboard`. One `DemoHomePage` keeps the dashboard mounted
  for both: the About preview is a CSS transform of it at full width, never laid out narrower.
- **A window layout's About frames the app** (`--about-layout: window`, `AboutPreviewWindow`: an iframe of `/dashboard`
  at a phone's width, so the width queries apply to it; the in-tree dashboard stays mounted, unseen). The framed app
  draws the page alone (`BareShell`, `App.tsx`): what surrounds pages or belongs to a visit goes in `AppShell`, and
  only what runs outside the app's tree checks `IN_ABOUT_PREVIEW` (`aboutPreviewFrame.ts`).
- **No device-orientation tilt on the preview:** it made iOS ask for motion-sensor permission.
- About's feature links go only to pages the demo has.
- `/privacy` states to visitors what the demo records.
- **The link-preview image:** `node scripts/render-og-image.mjs --url=https://nw-demo.crfrsr.io`, then commit it.

**The demo is writable, a little** (`demoWritePolicy.ts`, `demoWritable.ts`, `demoRestore.ts`)

- **No allowed write takes free text:** every visitor shares one database and would read it. A manual expense's
  description comes from a fixed list.
- A write opened or closed on the server is shown or hidden in the client too (`client/src/demoEdits.ts`).
- A write the server makes on its own calls `markDemoWritten`, or no restore takes it back.
- Each visitor gets 100 writes a day. The database goes back to its saved copy when idle and each night.
- **A table that a market sync starts writing goes in `DEMO_RESET_KEPT_TABLES`**, or every restore takes it back.

**Staying up**

- **The warm keeps `/api/health` answering:** on 0,5 CPU a synchronous build takes about 9 times a laptop's, and
  Render's proxy answers 502 once the health check (5 s) waits on a blocked event loop. A new synchronous step above
  about 150 ms on a laptop with the demo person is a regression (cache-warm.md «Requests go first»).
- **Arrivals wait for the market sync, the cache warm and quiet requests** (`demoArrivals.ts`), so loads never stack.
- The server log's «event-loop: held» lines name what held the loop (`eventLoopStallLog.ts`, every instance).

**Visits** (`demoAnalytics.ts`)

- **No login, no visitor cookie, no stored IP:** the visitor id is a keyed hash that changes daily, and referrers are
  cut to their origin.
- Visits and the usage log live in their own file (`DEMO_ANALYTICS_DB`, on the disk), which a new demo database never
  touches. Report: `npm run demo:visits`, from the Render shell (its header: the Node it needs).
- **Most rows of `demo_visits` are scripts.** Only a visitor with a page view ran the app; count those.
- **Clicks (`demoInteractionLog.ts`) carry names written in the code only**, `data-track` and `data-tile`: never a
  control's text, its accessible name or a typed value. `/privacy` promises it.
- **Owner visits:** open the demo once with `?owner=<DEMO_OWNER_CODE>` (the service's Environment tab), per browser.
  An agent's simulator or test browser counts as a visitor until it is opened that way too.
- **Speed and errors are compared by named period** (`server/scripts/lib/demoPeriods.ts`): add one when a release's
  effect is worth measuring, never one per release.
- Publish tagged links (`?src=linkedin`, `cv`, `homepage`, `github`).

**Domains and local rehearsal**

- `nw-demo.crfrsr.io` is added by hand on the Render service. DNS is at Cloudflare (registrar Namecheap): a
  CNAME record from `nw-demo` to `nw-tracker-demo.onrender.com`, unproxied so Render can issue the certificate. Keep the
  poketeam CNAMEs. The landing page on `crfrsr.io` and `www` is the `crfrsr-site` repo on Cloudflare Pages.
- The owner cookie, language, unit and tour state are per address: a new domain starts them fresh.
- **Rehearsal:** `.claude/launch.json` `server-demo` and `client-demo` (ports 3210 and 5210), or after a client build
  `DEMO_MODE=1 SERVE_CLIENT_DIST=1 NW_TRACKER_TEST_DB=/tmp/demo.db npm run serve -w nw-tracker-server`. An empty
  database fetches the real market at boot, so it needs the Banco Central credentials.

## Usage and performance log (`usageLog.ts`, `usageReport.ts`, `usageDb.ts`, `/panel/usage`)

- **It exists so optimization follows real use**, on the personal instance and the demo.
- **Requests only touch memory.** A flush once a minute writes the buffer.
- **Never add ids or free text to `USAGE_KEY_QUERY_PARAMS`**, and store a page's path only.
- Endpoint aggregates are kept 90 days, page views for good.
- `BACKGROUND_JOBS_ENABLED=0` turns it off by default, so dev servers never write the primary's database.
- The demo never serves the report (`/api/usage/report` answers 404): use `npm run demo:visits`.

## Dashboard performance profiling

- **`NW_TRACKER_TEST_DB=nw-tracker.test.db npm run profile:dashboard`** (from `server/`) times the builders one by one.
  Without the variable it opens, and migrates, the real `nw-tracker.db`.
- `DEBUG_PERF=1` (or `DEBUG_VERBOSE=1`) logs `[heavy]` spans during requests.
- **Only mark immutable cached objects with `markJsonResponseCacheable`** (`jsonResponse.ts`): a mutated one serves
  stale bytes.
