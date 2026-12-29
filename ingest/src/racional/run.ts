import fs from "node:fs";
import path from "node:path";
import { loadBankConfig } from "../config.js";
import { readKeychainSecret } from "../keychain.js";
import { launchBrowser, firstPage } from "../browser.js";
import { Recorder, runStampNow } from "../capture.js";
import type { Page } from "playwright-core";
import { ensureDir, resolveCfraserDir, resolveMovementsDir } from "../paths.js";
import { log } from "../log.js";
import { withErrorContext } from "../trace.js";
import { assertRunAllowed } from "../runGuard.js";
import { assertValidSteps, shouldRunStep } from "../steps.js";
import { setForceRefetch } from "../documentLedger.js";
import { login } from "./login.js";
import { openCatalog, openHoldings, openHome, openMovements, takeHoldingsRead, takeScrapedMovements } from "./steps.js";
import { brokerCatalogKind } from "nw-tracker-contracts";
import { listStagedRacionalCatalogs, racionalCatalogAssets, racionalCatalogDue, readRacionalCatalogState } from "./catalog.js";
import { readRacionalCrawlCursor } from "./crawlCursor.js";
import { racionalDaysToAskAgain } from "./stagedReads.js";
import type { RunOptions, StepResult } from "../runTypes.js";
import { noteStepFailure } from "../stepFailure.js";

/**
 * One pass over Racional. Steps are independent: a broken positions view keeps the movements.
 *
 * A new session needs a person: since the 2026-11 rebuild Racional follows the password with a
 * passkey («Confirma que eres tú»), so the first run on a machine (or after the session expires)
 * is one at a terminal that someone confirms at the screen; «Mantener sesión» keeps
 * the session for the scheduled runs after it.
 */
export async function runRacional(opts: RunOptions): Promise<number> {
  assertValidSteps("racional", opts.only);
  setForceRefetch(opts.force);
  // Config and Keychain first: a setup error is not a run and must not start the guard's clock.
  const config = loadBankConfig("racional");
  const password = readKeychainSecret(config.keychain_service, config.loginAccount);
  assertRunAllowed("racional", opts.minIntervalMinutes, opts.force);
  const stamp = runStampNow();
  // No host fragment: the API hosts are unconfirmed, so record every xhr/fetch and let the
  // third-party noise filter drop the telemetry.
  const recorder = new Recorder(opts.capture, stamp, "racional");
  // The sign-in request carries the password, and every run keeps its recorded calls.
  recorder.redactSecrets([password]);

  const results: StepResult[] = [];
  let catalog: Awaited<ReturnType<typeof openCatalog>> | null = null;
  let traceFinished = false;
  /** The run's trace is closed once, on whichever path the run ends (observation: finish never throws). */
  const finishTrace = (summary: { ok: boolean } & Record<string, unknown>): void => {
    if (traceFinished) return;
    traceFinished = true;
    recorder.trace?.finish({ stamp, ...summary });
  };
  /** Where a failed run's files are, for the failure message that reaches the step report. */
  const traceNote = (): string => (recorder.trace ? ` (trace: ${path.relative(resolveCfraserDir(), recorder.trace.dir)})` : "");

  try {
    const context = await launchBrowser({ bank: "racional", headless: false, background: opts.background });
    try {
      const page = await firstPage(context);
      recorder.attach(page);
      // The sign-in and the home landing are no steps of the run: a failure there leaves its frames here.
      await traceStage(recorder, page, "login", () => login(page, config.loginAccount, password));
      await traceStage(recorder, page, "home", () => openHome(page, recorder));

      // The crawl cursor: read only back to the first row of the last read the server applied.
      await step(recorder, page, results, "movements", opts.only, "movements", () =>
        openMovements(page, recorder, readRacionalCrawlCursor()?.last_row_key ?? null, racionalDaysToAskAgain()),
      );
      await step(recorder, page, results, "positions", opts.only, "positions", () => openHoldings(page, recorder));
      catalog = await readCatalogWhenDue(recorder, page, opts);
    } finally {
      await context.close();
    }

    const outDir = ensureDir(recorder.captureDir ?? resolveMovementsDir("racional"));
    const outFile = path.join(outDir, `api-calls-${stamp}.json`);
    fs.writeFileSync(outFile, JSON.stringify(recorder.calls, null, 2));
    log(`${recorder.calls.length} API call(s) → ${outFile}`);

    // Movements are read from the app's own answers (`appData.ts`). Staged whenever the movements step succeeded — an empty list on a quiet night too: it is the
    // server's evidence that this crawl read the list, which is what answers the e-mail nudges
    // mailed before it (`broker_read_coverage`). A failed step stages nothing.
    if (results.find((r) => r.name === "movements")?.ok) {
      const movements = takeScrapedMovements();
      const movFile = path.join(outDir, `movements-${stamp}.json`);
      fs.writeFileSync(movFile, JSON.stringify(movements, null, 2));
      log(`${movements.length} movement row(s) → ${movFile}`);
    }

    // What Racional states it holds (cash and shares), staged when the positions step read both;
    // `import:racional-movements` sends it after the movements (`holdingsRead.ts`).
    const holdingsRead = results.find((r) => r.name === "positions")?.ok ? takeHoldingsRead() : null;
    if (holdingsRead != null) {
      const holdingsFile = path.join(outDir, `holdings-${stamp}.json`);
      fs.writeFileSync(holdingsFile, JSON.stringify(holdingsRead, null, 2));
      log(`cash and ${holdingsRead.holdings.length} position(s) → ${holdingsFile}`);
    }

    // The whole catalog, about monthly (`catalog.ts`); `import:racional-movements` sends it.
    // Checked as the payload it is sent as before it is staged: a read the server would refuse is
    // logged and dropped (still due the next night), never left to fail the import every night.
    if (catalog != null) {
      const checked = brokerCatalogKind.payload.safeParse({
        broker: "racional",
        read_at: new Date().toISOString(),
        assets: racionalCatalogAssets(catalog.items),
      });
      if (checked.success) {
        const catalogFile = path.join(outDir, `catalog-${stamp}.json`);
        fs.writeFileSync(catalogFile, JSON.stringify(checked.data, null, 2));
        log(`${catalog.items.length} catalog asset(s) → ${catalogFile}`);
      } else {
        const issue = checked.error.issues[0];
        log(`✗ catalog not staged (logged, not a failure of the run): ${issue ? `${issue.path.join(".")}: ${issue.message}` : "refused"}`);
      }
    }

    // No `dividends-<stamp>.json` any more: the rebuilt app has no dividends list call, and each
    // new dividend row carries its own breakdown from its detail answer.

    // A failed step's report line names the trace folder (one place for every step).
    for (const result of results) if (!result.ok) result.detail += traceNote();
    log("");
    log("Summary:");
    for (const result of results) log(`  ${result.ok ? "✓" : "✗"} ${result.name}: ${result.detail}`);
    fs.writeFileSync(
      path.join(outDir, `run-summary-${stamp}.json`),
      JSON.stringify({ stamp, bank: "racional", capture: opts.capture, results }, null, 2),
    );
    finishTrace({ ok: results.every((r) => r.ok), results: results.map((r) => ({ name: r.name, ok: r.ok, detail: r.detail })) });
    return results.some((r) => !r.ok) ? 1 : 0;
  } catch (err) {
    // A launch, sign-in or home failure (or a file that could not be written) ends the run here.
    const message = err instanceof Error ? err.message : String(err);
    finishTrace({ ok: false, error: message, results: results.map((r) => ({ name: r.name, ok: r.ok, detail: r.detail })) });
    if (err instanceof Error && recorder.trace) err.message = `${message}${traceNote()}`;
    throw err;
  }
}

/**
 * The catalog read, when due (`racionalCatalogDue`) or asked for (`--only=catalog`, `--force`). Its
 * failure is logged and never fails the run: the catalog is a lookup aid, and the next night
 * tries again (nothing was sent, so it is still due).
 */
async function readCatalogWhenDue(recorder: Recorder, page: Page, opts: RunOptions): Promise<Awaited<ReturnType<typeof openCatalog>> | null> {
  const asked = opts.only.includes("catalog") || opts.force;
  if (!shouldRunStep(opts.only, "catalog")) return null;
  if (!asked && !racionalCatalogDue(new Date(), readRacionalCatalogState(), listStagedRacionalCatalogs().length)) return null;
  recorder.currentStep = "catalog";
  try {
    const walk = await openCatalog(page, recorder);
    if (!page.isClosed()) await recorder.trace?.writeStepEnd(page, "catalog", true);
    return walk;
  } catch (err) {
    log(`✗ catalog (logged, not a failure of the run): ${withErrorContext(err instanceof Error ? err.message : String(err), err)}`);
    if (!page.isClosed()) await recorder.trace?.writeStepEnd(page, "catalog", false);
    return null;
  }
}

/** A stage that is no step (sign-in, home): its frames and screenshot are saved when it throws, and it is rethrown. */
async function traceStage<T>(recorder: Recorder, page: Page, name: string, run: () => Promise<T>): Promise<T> {
  recorder.currentStep = name;
  try {
    return await run();
  } catch (err) {
    if (!page.isClosed()) await recorder.trace?.writeStepEnd(page, name, false);
    throw err;
  }
}

async function step(
  recorder: Recorder,
  page: Page,
  results: StepResult[],
  name: string,
  only: string[],
  stepName: string,
  run: () => Promise<string>,
): Promise<void> {
  if (!shouldRunStep(only, stepName)) return;
  recorder.currentStep = stepName;
  try {
    const detail = await run();
    if (!page.isClosed()) await recorder.trace?.writeStepEnd(page, stepName, true);
    results.push({ name, ok: true, detail });
  } catch (err) {
    const detail = withErrorContext(err instanceof Error ? err.message : String(err), err);
    log(`✗ ${name}: ${detail}`);
    if (!page.isClosed()) await recorder.trace?.writeStepEnd(page, stepName, false);
    results.push({ name, ok: false, detail, stack: err instanceof Error ? err.stack : undefined });
    // What the step's failure is, for the run report (`stepFailure.ts`).
    noteStepFailure(err);
  }
}
