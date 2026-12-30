import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { loadBankConfig } from "../config.js";
import { readKeychainSecret } from "../keychain.js";
import { launchBrowser, firstPage } from "../browser.js";
import { Recorder, SANTANDER_API_HOST_FRAGMENTS, runStampNow } from "../capture.js";
import { ensureDir, resolveCfraserDir, resolveInboxDir, resolveMovementsDir, resolveStatementJsonDir, writeFileAtomic } from "../paths.js";
import { log } from "../log.js";
import { waitForHosts } from "../network.js";
import { assertRunAllowed } from "../runGuard.js";
import { setForceRefetch } from "../documentLedger.js";
import { assertValidSteps, shouldRunStep } from "../steps.js";
import type { RunOptions, StepResult } from "../runTypes.js";
import { isPrivateAppUrl, login, LoginBouncedError } from "./login.js";
import { assertLoginNotLatched, santanderLoginLatch } from "./loginLatch.js";
import { readSantanderExperiments } from "./experiments.js";
import { LOGIN_HOSTS } from "./routes.js";
import { fetchCardMovements, fetchCardStatements } from "./cards.js";
import { fetchCheckingMovements } from "./checking.js";
import { fetchCheckingUsdMovements } from "./checkingUsd.js";
import { fetchGapCartolas, fetchUsdCartolas } from "./siteCartolas.js";
import { fetchTaxCertificates } from "./siteTaxCertificates.js";
import { fetchTermDeposits } from "./siteTermDeposits.js";
import { chileWallClock } from "./fetchHistory.js";
import { ingestClient } from "../serverApi.js";
import { withErrorContext } from "../trace.js";
import { BROWSER_GONE_PATTERN, errorMessage, saveStepDiagnostics } from "./stepSupport.js";
import { keepSessionAlive, type SessionKeepAlive } from "./sessionKeepAlive.js";
import { statementsDueToday } from "./statementSchedule.js";
import { formatBalancePollResult, readHomePageBesideSummary, requestBalancePoll } from "./balancePoll.js";
import { reportStepResult } from "../stepResult.js";
import { noteStepFailure, stepFailureClassOf } from "../stepFailure.js";

/**
 * How many times one run may relaunch Chrome after it dies mid-session.
 *
 * Chrome 152 (installed 2026-08-31) crashed its browser process one to three minutes into the
 * session on three of the first six nights — real SIGSEGV/SIGBUS crash reports, not a site change —
 * and every remaining step then failed with "Target page, context or browser has been closed". A
 * crash is intermittent, so one relaunch recovers most nights; the persistent profile keeps the
 * bank session, so the relaunch usually skips the password login entirely. Kept at one so a
 * deterministic crash cannot turn into a burst of bank logins.
 */
const MAX_BROWSER_RELAUNCHES = 1;
/** How long closing the browser may take before the run stops waiting (a frozen Chrome never answers). */
const CONTEXT_CLOSE_TIMEOUT_MS = 15_000;

/** Two URL reads this far apart that agree count as a settled window (see `sessionVerdict`). */
const URL_STABILITY_PAUSE_MS = 300;
/** Upper bound on waiting for the URL to stop moving before a step; past it the last read decides. */
const URL_STABILITY_MAX_MS = 5_000;

/** A bounced login waits this long before its one retry: the bank's login call times out about 30 s after a bounce, and an instant second submit met the same refusal (2026-12-03: 4 of 15 hourly reads and a nightly bounced twice). */
const LOGIN_RETRY_WAIT_MS = 45_000;

/** The prefix of a retry's throwaway profile folder in the temp directory. */
const RETRY_PROFILE_PREFIX = "nw-santander-retry-";
/** A throwaway profile untouched this long belongs to a run that was killed before its cleanup. */
const STALE_RETRY_PROFILE_MS = 60 * 60_000;

/**
 * Remove the throwaway profiles of runs killed before their cleanup (a step timed out mid-retry:
 * SIGKILL skips `finally`). Only folders with the retry prefix, untouched for an hour — a run
 * beside this one cannot be using one that old (the step limit is far shorter).
 */
export function sweepStaleRetryProfiles(tmpDir: string, nowMs: number): string[] {
  const removed: string[] = [];
  for (const entry of fs.readdirSync(tmpDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(RETRY_PROFILE_PREFIX)) continue;
    const dir = path.join(tmpDir, entry.name);
    if (nowMs - fs.statSync(dir).mtimeMs < STALE_RETRY_PROFILE_MS) continue;
    fs.rmSync(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  return removed;
}

/** `cleanup` removes a throwaway browser profile once its session is closed. */
export type Session = { context: BrowserContext; page: Page; keepAlive: SessionKeepAlive; cleanup?: () => void };

/**
 * Whether someone is there to answer a confirmation request: the command was typed at a terminal and
 * its window can be seen. The window alone says nothing: the scheduled runs show theirs, on a machine
 * nobody is looking at, but the runner gives them no terminal.
 */
export function loginIsAttended(run: { background: boolean; atTerminal: boolean | undefined }): boolean {
  return run.atTerminal === true && !run.background;
}

/** A login failure only a person can settle (a refused clave, an unanswered confirmation): the clave is not sent again after it. */
export function needsPerson(loginError: unknown): boolean {
  return stepFailureClassOf(loginError)?.class === "needs_owner";
}

export type SessionVerdict = "logged_in" | "logged_out" | "moving";

/**
 * What two consecutive URL reads say about the session: the same URL twice is a settled window
 * (judged by its route), a changed URL is a navigation in flight and no verdict yet. A plain
 * `isLoggedIn` read once raced the inactivity logout's redirect — the URL still read `#/private/`
 * while the public site was loading — so the dropped session passed as logged in and the step
 * failed on selectors that no longer existed instead of logging in again.
 */
export function sessionVerdict(urlBefore: string, urlAfter: string): SessionVerdict {
  if (urlBefore !== urlAfter) return "moving";
  return isPrivateAppUrl(urlAfter) ? "logged_in" : "logged_out";
}

/** `isLoggedIn` judged on a URL that held still for one pause; a URL still moving after the bound is read as is. */
async function sessionIsLoggedIn(page: Page): Promise<boolean> {
  const deadline = Date.now() + URL_STABILITY_MAX_MS;
  let before = page.url();
  while (Date.now() < deadline) {
    await page.waitForTimeout(URL_STABILITY_PAUSE_MS);
    const after = page.url();
    const verdict = sessionVerdict(before, after);
    if (verdict !== "moving") return verdict === "logged_in";
    log(`(page navigating before the step: ${before} → ${after})`);
    before = after;
  }
  return isPrivateAppUrl(page.url());
}

function browserIsGone(session: Session, err: unknown): boolean {
  return session.page.isClosed() || BROWSER_GONE_PATTERN.test(errorMessage(err));
}

/** What {@link stepLoop} needs of its run; tests hand in fakes. */
export type StepLoopDeps = {
  only: string[];
  /** Appended to a failure's message. */
  traceNote: string;
  isLoggedIn(page: Page): Promise<boolean>;
  login(page: Page): Promise<void>;
  openSession(bounced?: LoginBouncedError): Promise<Session>;
  closeSession(session: Session): Promise<void>;
  onStep(stepName: string): void;
  onStepEnd(page: Page, stepName: string, ok: boolean): Promise<void>;
  saveDiagnostics(page: Page, stepName: string, detail: string): Promise<void>;
};

/** The run's steps over one session, which a relaunch replaces: `finish` closes the one in use and counts. */
export function stepLoop(first: Session, deps: StepLoopDeps) {
  let session = first;
  let relaunches = 0;
  let sessionExtensions = 0;
  let sessionDead = false;
  /** A re-login ended in something only a person can settle (`needsPerson`): no step logs in again. */
  let loginNeedsPerson = false;
  const results: StepResult[] = [];

  /**
   * Run one named step against the live session. When the step fails because the browser is gone,
   * relaunch once and retry the same step; later steps then continue on the new session. A step
   * that fails for any other reason is recorded and the run moves on, as before.
   */
  const step = async (name: string, stepName: string, run: (page: Page) => Promise<string>): Promise<void> => {
    if (!shouldRunStep(deps.only, stepName)) return;
    if (sessionDead || loginNeedsPerson) {
      const why = loginNeedsPerson ? "the bank's login needs a person" : "the browser died and could not be relaunched";
      results.push({ name, ok: false, detail: `skipped — ${why}` });
      noteStepFailure(null);
      return;
    }
    for (;;) {
      try {
        // The inactivity prompt can still win a race with the keep-alive poll; a logged-out page
        // would otherwise fail every remaining step on selectors that no longer exist. The URL is
        // read on a still window (`sessionIsLoggedIn`): judged mid-redirect it once read logged in.
        if (!session.page.isClosed() && !(await deps.isLoggedIn(session.page))) {
          log(`session is no longer logged in before "${name}" — logging in again`);
          await deps.login(session.page).catch((err: unknown) => {
            loginNeedsPerson = needsPerson(err);
            throw err;
          });
        }
        deps.onStep(stepName);
        const detail = await run(session.page);
        await deps.onStepEnd(session.page, stepName, true);
        results.push({ name, ok: true, detail });
        return;
      } catch (err) {
        // The step context at the throw (card, currency) rides on the message, the diagnostics and the report.
        const detail = withErrorContext(errorMessage(err), err) + deps.traceNote;
        log(`✗ ${name}: ${detail}`);
        if (!session.page.isClosed()) {
          await deps.saveDiagnostics(session.page, stepName, detail);
          await deps.onStepEnd(session.page, stepName, false);
        }
        const stack = err instanceof Error ? err.stack : undefined;
        // A mid-run re-login the bank bounced is retried like a dead browser: in a fresh one.
        const bounced = err instanceof LoginBouncedError;
        if (loginNeedsPerson || !(bounced || browserIsGone(session, err)) || relaunches >= MAX_BROWSER_RELAUNCHES) {
          results.push({ name, ok: false, detail, stack });
          // What the step's failure is, for the run report (`stepFailure.ts`); a retried one is not noted.
          noteStepFailure(err);
          return;
        }
        relaunches += 1;
        log(
          `${bounced ? "re-login bounced" : "browser died mid-run"} — relaunching (${relaunches}/${MAX_BROWSER_RELAUNCHES}) and retrying "${name}"`
        );
        sessionExtensions += session.keepAlive.extensions;
        await deps.closeSession(session);
        try {
          session = await deps.openSession(bounced ? err : undefined);
        } catch (relaunchErr) {
          sessionDead = true;
          noteStepFailure(relaunchErr);
          results.push({
            name,
            ok: false,
            detail: `${detail} — relaunch failed: ${errorMessage(relaunchErr)}`,
            stack: relaunchErr instanceof Error ? relaunchErr.stack : stack,
          });
          return;
        }
      }
    }
  };

  /** Close the session in use; what the run's summary counts. */
  const finish = async (): Promise<{ relaunches: number; sessionExtensions: number }> => {
    sessionExtensions += session.keepAlive.extensions;
    await deps.closeSession(session);
    return { relaunches, sessionExtensions };
  };
  return { step, results, finish };
}

/**
 * One nightly pass over Santander ({@link runSantanderSession}). A pass that fails while the login is
 * latched off — refused before the browser opened, or latched by this login — says so in its step
 * result (`login_latched`): the run report's bank state raises `bank-login:santander`, and the step's
 * failure is marked `latched`, so the latch is one notification, not that and the unit's.
 */
export async function runSantander(opts: RunOptions): Promise<number> {
  let code: number;
  try {
    code = await runSantanderSession(opts);
  } catch (err) {
    reportLatchedFailure();
    throw err;
  }
  if (code !== 0) reportLatchedFailure();
  return code;
}

function reportLatchedFailure(): void {
  if (santanderLoginLatch.isLatched()) reportStepResult({ login_latched: true });
}

/**
 * Steps are independent: a statement page that changed shape must not cost us the day's movements,
 * so each step reports its own outcome and the run exits non-zero if any of them failed.
 */
async function runSantanderSession(opts: RunOptions): Promise<number> {
  assertValidSteps("santander", opts.only);
  setForceRefetch(opts.force);
  const config = loadBankConfig("santander");
  // Before the run guard records an attempt: a latched rejection is not a run, it is a refusal.
  assertLoginNotLatched(config.keychain_service, config.rut, opts.force);
  const password = readKeychainSecret(config.keychain_service, config.rut);
  const experiments = readSantanderExperiments();
  const attended = loginIsAttended({ background: opts.background, atTerminal: process.stdin.isTTY });
  log(`login: typing ${experiments.typing}, driver ${experiments.engine}`);
  assertRunAllowed("santander", opts.minIntervalMinutes, opts.force);
  for (const dir of sweepStaleRetryProfiles(os.tmpdir(), Date.now())) log(`removed a killed run's throwaway profile ${dir}`);
  const stamp = runStampNow();
  const recorder = new Recorder(opts.capture, stamp, "santander", SANTANDER_API_HOST_FRAGMENTS);
  const destDir = opts.capture ? ensureDir(path.join(recorder.captureDir ?? "", "downloads")) : resolveInboxDir();
  log(opts.capture ? `CAPTURE run — nothing goes to the inbox (${recorder.captureDir})` : `downloads → ${destDir}`);

  /**
   * Launch Chrome and log in. A login that fails must close the browser it opened: Playwright keeps
   * the event loop alive while a browser is connected, so a leaked context turns a two-minute login
   * failure into a process that never exits — on 2026-09-11 the bank rejected the 22:00 login, the
   * run sat idle for hours at «FAILED: page.waitForURL», and the pipeline steps behind it (plus every
   * hourly poll, which yields to a running daily run) never happened. The initial open sits before
   * the try/finally that closes the session, and a failed relaunch leaked its new context the same
   * way, so the close belongs here, next to the launch.
   *
   * The bank's hosts are probed first: a run launchd fires seconds after the machine wakes from
   * sleep (a 22:00 it slept through) can start before the network is back, and the login panel then
   * shows the bank's connection-error card instead of the form (2026-09-25). Waiting here costs
   * nothing on a normal night and applies to a relaunch as well.
   */
  const openSessionOnce = async (throwaway = false): Promise<Session> => {
    await waitForHosts(LOGIN_HOSTS);
    // A retry after a bounce runs in a throwaway profile: the saved profile may be what the bank refuses.
    const profileDir = throwaway ? fs.mkdtempSync(path.join(os.tmpdir(), RETRY_PROFILE_PREFIX)) : null;
    const cleanup = profileDir ? () => fs.rmSync(profileDir, { recursive: true, force: true }) : undefined;
    const context = await (profileDir
      ? launchBrowser({ profileDir, headless: false, background: opts.background, engine: experiments.engine })
      : launchBrowser({ bank: "santander", headless: false, background: opts.background, engine: experiments.engine })
    ).catch((err: unknown) => {
      cleanup?.();
      throw err;
    });
    try {
      const page = await firstPage(context);
      recorder.attach(page);
      recorder.currentStep = "login";
      try {
        await login(page, recorder, config.rut, password, experiments.typing, attended);
      } catch (err) {
        // The login is no step: its failure (a bounce back to the login page included) leaves its frames here.
        await recorder.trace?.writeStepEnd(page, "login", false);
        throw err;
      }
      return { context, page, keepAlive: keepSessionAlive(page), cleanup };
    } catch (err) {
      await context.close().catch((closeErr: unknown) => {
        log(`(browser context close after failed login: ${errorMessage(closeErr).split("\n")[0]})`);
      });
      cleanup?.();
      throw err;
    }
  };

  /**
   * `openSessionOnce`, and once more in a fresh browser when the bank bounces the login to its own
   * login page (no toast, no API call). A retry in the same browser right after a bounce often
   * bounced again (2026-11-22 → 25: 5 of 17 bounces), while the next poll's new Chrome always got
   * through, so the bounced browser is closed first (its session cookies and tab storage go with
   * it; the saved profile stays). The retry waits `LOGIN_RETRY_WAIT_MS` and uses a throwaway
   * profile, so a refusal tied to the saved profile or to an instant second submit does not repeat.
   * Never more than one retry: a second bounce fails the step. A mid-run re-login that bounced hands its
   * bounce in as `bounced`: that was the first attempt, so only the retry runs (two submissions of
   * the clave per bounce, never three).
   */
  const openSession = async (bounced?: LoginBouncedError): Promise<Session> => {
    let bounce = bounced;
    if (!bounce) {
      try {
        return await openSessionOnce();
      } catch (err) {
        if (!(err instanceof LoginBouncedError)) throw err;
        bounce = err;
      }
    }
    log(
      `${errorMessage(bounce).split("\n")[0]} — waiting ${LOGIN_RETRY_WAIT_MS / 1000}s, then logging in once more in a fresh browser with a throwaway profile`,
    );
    await new Promise((resolve) => setTimeout(resolve, LOGIN_RETRY_WAIT_MS));
    return await openSessionOnce(true);
  };

  const closeSession = async (session: Session): Promise<void> => {
    await session.keepAlive.stop();
    try {
      // A frozen browser may never acknowledge the close; past the timeout the run goes on and
      // main.ts's forced exit takes the browser down with the process (Playwright kills it on exit).
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        session.context.close(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer within ${CONTEXT_CLOSE_TIMEOUT_MS / 1000}s`)), CONTEXT_CLOSE_TIMEOUT_MS);
          timer.unref();
        }),
      ]).finally(() => clearTimeout(timer));
    } catch (err) {
      // A context whose browser already crashed may refuse to close; there is nothing left to free.
      log(`(browser context close: ${errorMessage(err).split("\n")[0]})`);
    }
    session.cleanup?.();
  };

  /** Where this run's files are, for a failure's message (docs/ingest-diagnostics-plan.md §5.4). */
  const traceNote = recorder.trace ? ` (trace: ${path.relative(resolveCfraserDir(), recorder.trace.dir)})` : "";
  let session: Session;
  try {
    session = await openSession();
  } catch (err) {
    recorder.trace?.finish({ ok: false, stamp, error: errorMessage(err) });
    if (err instanceof Error) err.message += traceNote;
    throw err;
  }
  const loop = stepLoop(session, {
    only: opts.only,
    traceNote,
    isLoggedIn: sessionIsLoggedIn,
    login: (page) => login(page, recorder, config.rut, password, experiments.typing, attended),
    openSession,
    closeSession,
    onStep: (stepName) => {
      recorder.currentStep = stepName;
    },
    onStepEnd: async (page, stepName, ok) => recorder.trace?.writeStepEnd(page, stepName, ok),
    saveDiagnostics: (page, stepName, detail) => saveStepDiagnostics(page, stepName, detail, recorder),
  });
  const { step, results } = loop;
  let totals: Awaited<ReturnType<typeof loop.finish>>;

  /**
   * A balance poll asks the server first and reads only the listings it names (no statements);
   * any other run reads every listing. A poll that got no answer reads nothing.
   */
  let pollSteps: Set<string> | null = null;
  const listingWanted = (stepName: string): boolean => pollSteps == null || pollSteps.has(stepName);

  try {
    if (opts.balancePoll) {
      await step("balance poll", "balance-poll", async (page) => {
        try {
          const fetch = await requestBalancePoll(recorder, stamp);
          pollSteps = new Set(fetch);
          log(formatBalancePollResult(fetch));
          return fetch.length > 0 ? `reading ${fetch.join(", ")}` : "every product agrees with the app";
        } finally {
          // What the home page prints beside what the summary answered: evidence when the poll fails.
          await readHomePageBesideSummary(page, recorder);
        }
      });
      pollSteps ??= new Set();
    }

    if (listingWanted("card-movements")) await step("card movements", "card-movements", async (page) => {
      const movements = await fetchCardMovements(page, recorder);
      const outDir = ensureDir(opts.capture ? (recorder.captureDir ?? destDir) : resolveMovementsDir("santander"));
      const outFile = path.join(outDir, `card-movements-${stamp}.json`);
      writeFileAtomic(outFile, JSON.stringify(movements, null, 2));
      const total = movements.slides.reduce((sum, s) => sum + s.rows.length, 0);
      return `${movements.slides.length} slides, ${total} movements → ${path.basename(outFile)}`;
    });

    if (listingWanted("checking-movements")) await step("checking movements", "checking-movements", async (page) => {
      const file = await fetchCheckingMovements(page, recorder, destDir);
      return path.basename(file);
    });

    // Capture only, after the peso download so it cannot disturb it: the dollar account's
    // transactions call, verbatim, for a decoder to be written from. Report-only by design — the
    // function answers «USD account not reached: …» instead of throwing (a dead browser excepted).
    if (listingWanted("checking-usd-movements")) {
      await step("checking USD movements", "checking-usd-movements", (page) => fetchCheckingUsdMovements(page, recorder, stamp));
    }

    // A facturación's statement only exists after its close: skip the tabs until one is due.
    const statementsSchedule = statementsDueToday(resolveStatementJsonDir("santander"));
    const statementsForced = !opts.balancePoll && (opts.force || opts.capture || opts.only.includes("card-statements"));
    const movementsOnly = opts.movementsOnly || opts.balancePoll;
    if (!movementsOnly && !statementsSchedule.due && !statementsForced && shouldRunStep(opts.only, "card-statements")) {
      log(`card statements skipped — ${statementsSchedule.reason}`);
      results.push({ name: "card statements", ok: true, detail: `skipped — ${statementsSchedule.reason}` });
    }
    if (!movementsOnly && (statementsSchedule.due || statementsForced)) {
      await step("card statements", "card-statements", async (page) => {
        const jsonDir = opts.capture ? (recorder.captureDir ?? destDir) : resolveStatementJsonDir("santander");
        const saved = await fetchCardStatements(page, recorder, jsonDir);
        if (saved.length === 0) return "no statement JSON in the billed view";
        return saved.map((d) => `${d.billingMonth ?? "?"} → ${path.basename(d.file)}`).join(", ");
      });
    }

    // Last, since they are the ones that can wait for the next night.
    if (!movementsOnly) {
      const siteOpts = { destDir, today: chileWallClock(new Date()).slice(0, 10), remember: !opts.capture };
      await step("checking cartolas", "checking-cartolas", async (page) =>
        fetchGapCartolas(page, recorder, await ingestClient().bankStatementGaps({ issuer: "santander" }), siteOpts)
      );
      await step("checking USD cartolas", "checking-usd-cartolas", (page) => fetchUsdCartolas(page, recorder, siteOpts));
      await step("term deposits", "term-deposits", (page) => fetchTermDeposits(page, stamp));
      // The very last: its click also leaves the file in the page's download stash, for the next `downloadTo` to take.
      await step("tax certificates", "tax-certificates", (page) =>
        fetchTaxCertificates(page, recorder, { ...siteOpts, paidDeposits: (years) => ingestClient().depositCertificateYears({ bank: "santander", years }) })
      );
    }
  } finally {
    totals = await loop.finish();
  }
  const { relaunches, sessionExtensions } = totals;

  log("");
  log("Summary:");
  for (const result of results) log(`  ${result.ok ? "✓" : "✗"} ${result.name}: ${result.detail}`);
  if (relaunches > 0) log(`  (browser relaunched ${relaunches}× after a crash)`);
  if (sessionExtensions > 0) log(`  (inactivity prompt answered ${sessionExtensions}×)`);
  const failed = results.filter((r) => !r.ok).length;
  // The run's report lists what failed under the step; the log alone is gone by the time anyone looks.
  if (failed > 0) {
    reportStepResult({ problems: results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.detail.split("\n")[0]}`) });
  }
  recorder.trace?.finish({ ok: failed === 0, stamp, relaunches, page_reads: recorder.pageReads, results: results.map((r) => ({ name: r.name, ok: r.ok, detail: r.detail })) });
  // Persist the summary next to the captures: a step that failed is otherwise only visible in the
  // terminal scrollback, which is exactly what you no longer have when diagnosing a scheduled run.
  const summaryDir = recorder.captureDir ?? resolveMovementsDir("santander");
  fs.writeFileSync(
    path.join(ensureDir(summaryDir), `run-summary-${stamp}.json`),
    JSON.stringify({ stamp, capture: opts.capture, relaunches, session_extensions: sessionExtensions, results }, null, 2),
  );
  if (!opts.capture && failed === 0) {
    log("");
    log("Next: npm run import:cfraser-inbox -w nw-tracker-ingest");
  }
  return failed === 0 ? 0 : 1;
}
