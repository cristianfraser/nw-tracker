/**
 * Download the payslips (liquidaciones de sueldo) the employer publishes on its Buk portal:
 *
 *   npm run fetch:buk-payslips -w nw-tracker-ingest              # downloads what is missing
 *   npm run fetch:buk-payslips -w nw-tracker-ingest -- --dry-run # lists, downloads nothing
 *   npm run fetch:buk-payslips -w nw-tracker-ingest -- --unless-read=2026-11
 *                                     # does nothing (no sign-in) when the portal's copy of that month is on file
 *   … -- --min-interval=0             # a manual run: no 30-min gap since the last attempt
 *
 * Buk signs in at `<company>.buk.cl/users/sign_in` in two steps (e-mail, then password) — the
 * company's address (`"site"`, `site.ts`) and the e-mail, the WORK one and not the personal one, are
 * in `cfraser/buk-fetch.json`, the password in the Keychain (`nw-tracker-buk`). The portal's «Últimas
 * liquidaciones» shortcut leads to the employee's liquidaciones table, one row per month («09-2026»)
 * with a print link to `/cl/liquidacions/<id>.pdf`. Each month whose portal copy is not on disk is
 * saved as that copy (`<YYYY>/sources/<YYYY-MM>.portal.pdf`, the web view beside it), and as the month's payslip
 * `cfraser/liquidaciones/<YYYY>/<YYYY-MM>.pdf` when the mail has not brought it first
 * (`payslipCopies.ts`) — the payslip parser reads the period from that name and holds every copy
 * to it — and the run ends there: `parse:payroll-liquidaciones` + `import:payroll-liquidaciones`
 * take it from the folder, as for every other employer.
 *
 * Exit status: non-zero when the sign-in or the table read fails, or a download is not a PDF.
 */
import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { firstPage, launchBrowser } from "../browser.js";
import { Recorder, runStampNow } from "../capture.js";
import { loadBankConfig } from "../config.js";
import { readKeychainSecret } from "../keychain.js";
import { log } from "../log.js";
import { ensureDir, resolveCfraserDir } from "../paths.js";
import { assertRunAllowed, minIntervalArg } from "../runGuard.js";
import { networkLine } from "../trace.js";
import { bukSiteOrigin, loadBukSite } from "./site.js";
import { hasPayslipCopy, keepPayslipCopy, payslipCopyFile, payslipFile } from "./payslipCopies.js";
import { periodFromBukMonth, type PayslipRow } from "./payslipTable.js";
import { gotoOnceMore } from "../navigation.js";
import { ClassifiedStepError, noteStepFailure } from "../stepFailure.js";
import { reportStepResult } from "../stepResult.js";
import { redactUrl } from "../redactUrl.js";

const BANK = "buk" as const;

// A run the runner kills at its time limit must end at once: Playwright's own SIGTERM handler only
// starts closing the browser and leaves the process alive until the SIGKILL, which skips the exit
// handler that kills Chrome's own process group.
process.on("SIGTERM", () => process.exit(143));

const dryRun = process.argv.includes("--dry-run");
const background = process.argv.includes("--background");
const force = process.argv.includes("--force");
/** The gap since the last attempt (`--min-interval=<minutes>`; a manual run passes 0). */
const minIntervalMinutes = minIntervalArg(process.argv);
const unlessRead = process.argv.find((a) => a.startsWith("--unless-read="))?.split("=")[1] ?? null;

/** A screenshot and the page's text, for an unattended failure; returns where they went. */
async function saveDiagnostics(page: Page, label: string): Promise<string> {
  const base = path.join(ensureDir(path.join(resolveCfraserDir(), "scraper-diagnostics")), `${label}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  try {
    await page.screenshot({ path: `${base}.png`, fullPage: true });
    fs.writeFileSync(`${base}.txt`, `${redactUrl(page.url())}\n\n${await page.evaluate(() => document.body?.innerText ?? "")}`);
    return `see ${path.relative(resolveCfraserDir(), base)}.png`;
  } catch (err) {
    return `no screenshot: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** The e-mail and the password are typed on Buk's own pages only: the configured address may have led elsewhere. */
function assertOnBuk(page: Page): void {
  if (bukSiteOrigin(page.url()) === null) throw new Error(`Buk: the sign-in led off Buk, nothing more was typed: ${redactUrl(page.url())}`);
}

/** Two-step sign-in; ends on the portal. Throws with Buk's own words when it refuses. */
async function signIn(page: Page, recorder: Recorder, site: string, email: string, password: string): Promise<void> {
  recorder.currentStep = "login-email";
  await gotoOnceMore(page, "Buk sign-in", `${site}/`, { waitUntil: "domcontentloaded" });
  if (!page.url().includes("/users/sign_in")) return; // still signed in
  // Enter submits each step: the e-mail step's button is a <button>, the password step's an <input>.
  assertOnBuk(page);
  const emailField = page.locator('input[type="email"]');
  await emailField.fill(email);
  await emailField.press("Enter");
  recorder.currentStep = "login-password";
  const passwordField = page.locator('input[type="password"]:visible');
  await passwordField.waitFor({ timeout: 30_000 });
  assertOnBuk(page);
  await passwordField.fill(password);
  await Promise.all([
    page.waitForURL((url) => !url.pathname.startsWith("/users/"), { timeout: 45_000 }).catch(() => undefined),
    passwordField.press("Enter"),
  ]);
  if (page.url().includes("/users/")) {
    const why = (await page.evaluate(() => document.body?.innerText ?? "")).split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 3).join(" — ");
    throw new Error(`Buk: sign-in refused («${why}», ${await saveDiagnostics(page, "buk-login")})`);
  }
}

/** The employee's liquidaciones table, newest first as Buk lists it. */
async function readPayslipTable(page: Page, recorder: Recorder, site: string): Promise<PayslipRow[]> {
  recorder.currentStep = "payslip-table";
  // The portal's shortcut names the employee id; reading it keeps the id out of the config.
  await gotoOnceMore(page, "Buk portal", `${site}/static_pages/portal`, { waitUntil: "domcontentloaded" });
  const shortcut = page.locator('a[href*="/liquidaciones"]').first();
  await shortcut.waitFor({ state: "attached", timeout: 30_000 });
  const href = await shortcut.getAttribute("href");
  if (!href || !/\/profile\/employees\/\d+\/liquidaciones/.test(href)) {
    throw new Error(`Buk: liquidaciones shortcut not found on the portal (${await saveDiagnostics(page, "buk-portal")})`);
  }
  // Without the shortcut's `?source_request=Shortcuts`: that variant lists only the last three
  // months, labelled «Septiembre 2026»; the plain path is the full table with «09-2026».
  await gotoOnceMore(page, "Buk payslips", `${site}${new URL(href, site).pathname}`, { waitUntil: "domcontentloaded" });
  await page.locator("table").first().waitFor({ timeout: 30_000 });
  const raw = await page.evaluate(() =>
    Array.from(document.querySelectorAll("table tr"))
      .map((tr) => {
        const month = Array.from(tr.querySelectorAll("td")).map((td) => (td as HTMLElement).innerText.trim()).find((t) => /^\d{2}-\d{4}$/.test(t));
        const pdf = Array.from(tr.querySelectorAll('a[href$=".pdf"]')).map((a) => (a as HTMLAnchorElement).href);
        return month ? { month, pdf } : null;
      })
      .filter((r): r is { month: string; pdf: string[] } => r !== null)
  );
  if (raw.length === 0) {
    fs.writeFileSync(path.join(ensureDir(path.join(resolveCfraserDir(), "scraper-diagnostics")), "buk-table.html"), await page.content());
    throw new Error(`Buk: no month rows in the liquidaciones table (${await saveDiagnostics(page, "buk-table")})`);
  }
  return raw.map((r) => {
    if (r.pdf.length !== 1) throw new Error(`Buk: row ${r.month} has ${r.pdf.length} PDF links`);
    // The browser session's cookies ride on every request: only ever send them to Buk itself.
    const pdfUrl = r.pdf[0]!;
    if (new URL(pdfUrl).origin !== site) throw new Error(`Buk: row ${r.month} PDF link is not on ${site}: ${redactUrl(pdfUrl)}`);
    return { period: periodFromBukMonth(r.month), pdfUrl };
  });
}

async function main(): Promise<number> {
  if (unlessRead !== null && hasPayslipCopy(unlessRead, "portal")) {
    console.log(`Buk: the portal's copy of ${unlessRead} is on file — nothing to read`);
    return 0;
  }
  const site = loadBukSite();
  const config = loadBankConfig(BANK);
  const password = readKeychainSecret(config.keychain_service, config.loginAccount);
  assertRunAllowed(BANK, minIntervalMinutes, force);

  // The run's always-on trace (docs/ingest-diagnostics-plan.md §5.4), opened only once there is a
  // run: a night with nothing to read writes no folder. No capture mode; the portal's own calls
  // ride into the trace like any recorder's.
  const stamp = runStampNow();
  const recorder = new Recorder(false, stamp, BANK);
  recorder.redactSecrets([password]);
  try {
    const saved = await runStages(site, config.loginAccount, password, recorder);
    recorder.trace?.finish({ ok: true, stamp, saved });
    console.log(saved > 0 ? `Buk: ${saved} new liquidación(es)` : "Buk: nothing new");
    return 0;
  } catch (err) {
    recorder.trace?.finish({ ok: false, stamp, error: err instanceof Error ? err.message : String(err) });
    // The failure that reaches the step report names where the run's files are.
    if (err instanceof Error && recorder.trace) err.message += ` (trace: ${path.relative(resolveCfraserDir(), recorder.trace.dir)})`;
    throw err;
  }
}

/** The run's stages: sign-in, the table, each month's download. Returns how many payslips were saved. */
async function runStages(site: string, email: string, password: string, recorder: Recorder): Promise<number> {
  const context = await launchBrowser({ bank: BANK, headless: false, background });
  let saved = 0;
  let page: Page | null = null;
  try {
    page = await firstPage(context);
    recorder.attach(page);
    await signIn(page, recorder, site, email, password);
    await recorder.trace?.writeStepEnd(page, "login", true);
    const rows = await readPayslipTable(page, recorder, site);
    await recorder.trace?.writeStepEnd(page, "payslip-table", true);
    log(`Buk: ${rows.length} liquidación(es) listed: ${rows.map((r) => r.period).join(", ")}`);
    for (const row of rows) {
      const copy = payslipCopyFile(row.period, "portal");
      if (fs.existsSync(copy)) continue;
      if (dryRun) {
        console.log(`  would save ${row.period} → ${path.relative(resolveCfraserDir(), copy)}`);
        continue;
      }
      recorder.currentStep = `download-${row.period}`;
      const res = await context.request.get(row.pdfUrl, { timeout: 90_000 });
      traceDownload(recorder, row.pdfUrl, res.status());
      if (!res.ok()) throw new Error(`Buk: ${row.period} PDF answered HTTP ${res.status()}`);
      const body = await res.body();
      if (body.subarray(0, 5).toString("latin1") !== "%PDF-") throw new Error(`Buk: ${row.period} download is not a PDF`);
      // The same liquidación as Buk renders it in the browser: kept beside the copy as another
      // reading of the figures (the parser reads PDFs only).
      const webViewUrl = row.pdfUrl.replace(/\.pdf$/, "");
      const html = await context.request.get(webViewUrl, { timeout: 90_000 });
      traceDownload(recorder, webViewUrl, html.status());
      if (!html.ok()) throw new Error(`Buk: ${row.period} web view answered HTTP ${html.status()}`);
      const staged = path.join(ensureDir(path.dirname(copy)), `.${row.period}.portal.tmp`);
      fs.writeFileSync(staged, body);
      const { becamePayslip } = keepPayslipCopy(row.period, "portal", staged);
      fs.writeFileSync(payslipCopyFile(row.period, "portal", "html"), await html.body());
      saved += 1;
      console.log(
        `  saved ${row.period} → ${path.relative(resolveCfraserDir(), copy)} (${body.length} bytes)` +
          (becamePayslip ? ` and ${path.relative(resolveCfraserDir(), payslipFile(row.period))}` : "")
      );
    }
  } catch (err) {
    // Whichever stage was in progress leaves its frames and a screenshot (observation: never throws).
    if (page && !page.isClosed()) await recorder.trace?.writeStepEnd(page, recorder.currentStep ?? "run", false);
    throw err;
  } finally {
    await context.close();
  }
  return saved;
}

/** A download goes through the context's request API, not the page: its line is added to the network log by hand. */
function traceDownload(recorder: Recorder, url: string, status: number): void {
  const line = networkLine("response", url, { method: "GET", resource_type: "fetch", status });
  if (line) recorder.trace?.writeNetwork(line, recorder.currentStep);
}

process.exitCode = await main().catch((err: unknown) => {
  log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
  // What the failure is (a timeout, the run guard), for the run report's step (`stepFailure.ts`).
  noteStepFailure(err);
  // What only the owner can put right is said on the step's own line, which the triage points at.
  if (err instanceof ClassifiedStepError && err.failureClass.class === "needs_owner") reportStepResult({ problems: [err.message] });
  return 1;
});
