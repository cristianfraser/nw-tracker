import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright-core";
import { normalizeAccountNumber, spanishMonthName, type BankStatementGapsResult } from "nw-tracker-contracts";
import type { ApiCall, Recorder } from "../capture.js";
import { hasDocument, recordDocument } from "../documentLedger.js";
import { log, logStep } from "../log.js";
import { ensureDir } from "../paths.js";
import { downloadTo } from "../wait.js";
import { collectDepositBalances } from "./cards.js";
import { usdCheckingNumber } from "./checkingUsd.js";
import { openRoute } from "./navigate.js";
import { ROUTE, SELECTOR, TEXT } from "./routes.js";
import {
  cartolaHistoryRequest,
  closedMonths,
  documentHeld,
  isCartolaPdfCall,
  issuedCartola,
  monthIsSettled,
  slideOfAccount,
} from "./siteCartolaAnswers.js";

/**
 * Past cartolas from the site's Cartolas view (`checking-cartolas`, `checking-usd-cartolas`): the
 * months the server states as gaps, and the dollar account's, which the bank mails to nobody.
 *
 * Only downloads: the PDF goes to the inbox, where the organizer files it by its text like a mailed
 * one. A month the bank answered for (its PDF saved, or none to be had) is written in the document
 * ledger and never asked again. An account the view does not show is «not offered», not a failure.
 */

/** The document ledger's kind; its key is `<account digits>|<month>`. */
const LEDGER_KIND = "site-cartola";
/** A step stops asking after this long and leaves the rest to the next night: the session has ten minutes in all. */
const STEP_BUDGET_MS = 120_000;
const ANSWER_WAIT_MS = 20_000;
/** How far back a dollar account is asked for. Its cartola Nº 1 ends the search sooner. */
const USD_MONTHS_BACK = 24;

type Wanted = { account: string; label: string; months: readonly string[]; stopAtFirstCartola?: boolean };

const ledgerKey = (account: string, month: string): string => `${normalizeAccountNumber(account)}|${month}`;

/** Months the bank has not answered for yet, latest first. */
const unanswered = (account: string, months: readonly string[]): string[] =>
  months.filter((m) => !hasDocument("santander", LEDGER_KIND, ledgerKey(account, m))).toSorted((a, b) => b.localeCompare(a));

/** The read's value once it is known; throws when the view never made the call. */
async function answered<T>(read: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + ANSWER_WAIT_MS;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`cartolas view: no answer for ${what} within ${ANSWER_WAIT_MS / 1000}s`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Bring the account's slide to the front; false when the view does not show the account. */
async function showAccount(page: Page, recorder: Recorder, account: string): Promise<boolean> {
  const asksFor = (calls: readonly ApiCall[]) => calls.some((c) => normalizeAccountNumber(cartolaHistoryRequest(c)?.account ?? "") === normalizeAccountNumber(account));
  const slide = slideOfAccount(await page.locator(SELECTOR.swiperSlide).allInnerTexts(), account);
  if (slide === -1) return false;
  const active = slideOfAccount([await page.locator(SELECTOR.swiperActiveSlide).first().innerText()], account) === 0;
  if (active) return true;
  const from = recorder.calls.length;
  await page.locator(SELECTOR.swiperBullet).nth(slide).click({ timeout: 5_000 });
  await answered(() => asksFor(recorder.calls.slice(from)) || undefined, "the account chosen in the carousel");
  return true;
}

/** Choose a month in the date search; false when the calendar does not reach it. */
async function chooseMonth(page: Page, month: string): Promise<boolean> {
  const year = month.slice(0, 4);
  await page.locator(SELECTOR.cartolaDateSearch).click({ timeout: 10_000 });
  const yearCell = page.locator(`${SELECTOR.calendarCell}[aria-label="${year}"]`);
  await page.locator(SELECTOR.calendarCell).first().waitFor({ state: "visible", timeout: 10_000 });
  if ((await yearCell.count()) === 0 || (await yearCell.getAttribute("class"))?.includes(SELECTOR.calendarCellDisabled)) {
    await page.keyboard.press("Escape");
    return false;
  }
  await yearCell.click({ timeout: 5_000 });
  await page.locator(`${SELECTOR.calendarCell}[aria-label="${spanishMonthName(Number(month.slice(5)))} de ${year}"]`).click({ timeout: 10_000 });
  return true;
}

type MonthOutcome = { kind: "saved"; file: string; number: string } | { kind: "none"; why: string };

async function fetchMonth(page: Page, recorder: Recorder, account: string, month: string, destDir: string): Promise<MonthOutcome> {
  const from = recorder.calls.length;
  const calls = () => recorder.calls.slice(from);
  if (!(await chooseMonth(page, month))) return { kind: "none", why: "before the view's calendar" };
  const number = await answered(() => issuedCartola(calls(), account, month), `the cartola of ${month}`);
  if (number === null) return { kind: "none", why: "no cartola issued" };
  if (!(await answered(() => documentHeld(calls(), account, month), `the documents of ${month}`))) {
    return { kind: "none", why: `cartola Nº ${number} issued, its PDF no longer held` };
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nw-site-cartola-"));
  try {
    const button = page.getByRole("button", { name: TEXT.downloadPdf }).filter({ visible: true }).first();
    const saved = await downloadTo(page, tmp, () => button.click({ timeout: 10_000 }), 45_000);
    await answered(() => calls().some((c) => isCartolaPdfCall(c, account, month)) || undefined, `the PDF of ${month}`);
    const bytes = fs.readFileSync(saved);
    if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") throw new Error(`cartola of ${month}: the download is no PDF (${bytes.length} bytes)`);
    // The site names every account's file `cartola-<Nº>.pdf`, so two accounts' would overwrite each other.
    const file = path.join(ensureDir(destDir), `santander-site-cartola-${normalizeAccountNumber(account).slice(-6)}-${month}.pdf`);
    fs.copyFileSync(saved, file);
    return { kind: "saved", file, number };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Fetch what is wanted, account by account, and say per account what came and what did not. */
async function fetchSiteCartolas(page: Page, recorder: Recorder, wanted: readonly Wanted[], opts: { destDir: string; today: string; remember: boolean }): Promise<string> {
  const deadline = Date.now() + STEP_BUDGET_MS;
  const remember = (account: string, month: string): void => {
    if (opts.remember) recordDocument("santander", LEDGER_KIND, ledgerKey(account, month));
  };
  // Already on the view (the step before this one), the route changes nothing and the view asks nothing.
  if (!page.url().includes(ROUTE.cartolas)) {
    const from = recorder.calls.length;
    await openRoute(page, ROUTE.cartolas);
    await answered(() => recorder.calls.slice(from).some((c) => cartolaHistoryRequest(c) !== null) || undefined, "the month it opens on");
  }
  await page.locator(SELECTOR.cartolaDateSearch).waitFor({ state: "visible", timeout: ANSWER_WAIT_MS });
  const lines: string[] = [];
  for (const { account, label, months, stopAtFirstCartola } of wanted) {
    if (!(await showAccount(page, recorder, account))) {
      lines.push(`${label}: not offered by the site (${months.length} month(s) missing)`);
      continue;
    }
    const saved: string[] = [];
    const none: string[] = [];
    let left = 0;
    for (const [i, month] of months.entries()) {
      if (Date.now() > deadline) {
        left = months.length - i;
        break;
      }
      const outcome = await fetchMonth(page, recorder, account, month, opts.destDir);
      log(`  ${label} ${month}: ${outcome.kind === "saved" ? `cartola Nº ${outcome.number} saved` : outcome.why}`);
      (outcome.kind === "saved" ? saved : none).push(month);
      if (outcome.kind === "saved" || monthIsSettled(month, opts.today)) remember(account, month);
      if (stopAtFirstCartola && outcome.kind === "saved" && outcome.number === "1") {
        for (const earlier of months.slice(i + 1)) remember(account, earlier);
        break;
      }
    }
    lines.push(
      `${label}: ${saved.length} saved${saved.length > 0 ? ` (${saved.join(", ")})` : ""}, ${none.length} the bank does not have` +
        (left > 0 ? `, ${left} left for the next run` : "")
    );
  }
  return lines.join("; ");
}

export type SiteCartolaOptions = { destDir: string; today: string; remember: boolean };

/** `checking-cartolas`: the months the server states as gaps. */
export async function fetchGapCartolas(page: Page, recorder: Recorder, gaps: BankStatementGapsResult, opts: SiteCartolaOptions): Promise<string> {
  logStep("cartolas — months missing from the history");
  const wanted = gaps.accounts
    .map((a): Wanted => ({ account: a.number, label: `·${a.number.slice(-4)}`, months: unanswered(a.number, a.months) }))
    .filter((w) => w.months.length > 0);
  if (wanted.length === 0) return gaps.accounts.length === 0 ? "no month missing" : "the bank has none of the months still missing";
  return fetchSiteCartolas(page, recorder, wanted, opts);
}

/** `checking-usd-cartolas`: the dollar account's closed months. */
export async function fetchUsdCartolas(page: Page, recorder: Recorder, opts: SiteCartolaOptions): Promise<string> {
  logStep("cartolas — cuenta corriente USD");
  const account = usdCheckingNumber(collectDepositBalances(recorder));
  if (account === null) return "no dollar account at the bank";
  const months = unanswered(account, closedMonths(opts.today, USD_MONTHS_BACK));
  if (months.length === 0) return "no new closed month";
  return fetchSiteCartolas(page, recorder, [{ account, label: "USD", months, stopAtFirstCartola: true }], opts);
}
