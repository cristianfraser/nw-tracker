import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright-core";
import { INGEST_RUN_STEP_LINE_MAX, ingestNoticeSubject, normalizeAccountNumber, spanishMonthName, type BankStatementGapsResult } from "nw-tracker-contracts";
import type { ApiCall, Recorder } from "../capture.js";
import { hasDocument, recordDocument, recordedKeys } from "../documentLedger.js";
import { log, logStep } from "../log.js";
import { ClassifiedStepError } from "../stepFailure.js";
import { reportKeyedNotices, type StepFailureClassReport } from "../stepResult.js";
import { downloadTo } from "../wait.js";
import { collectDepositBalances } from "./cards.js";
import { usdCheckingNumber } from "./checkingUsd.js";
import { openRoute } from "./navigate.js";
import { assertApiOk, NoBankAnswerError, pick, pickString } from "./payload.js";
import { ENDPOINT, ROUTE, SELECTOR, TEXT } from "./routes.js";
import {
  cartolaHistoryRequest,
  closedMonths,
  documentHeld,
  isCartolaPdfCall,
  issuedCartola,
  monthIsSettled,
  slideOfAccount,
} from "./siteCartolaAnswers.js";
import { ANSWER_WAIT_MS, answered, failureClassOf, stepError, writePdf, type Failure } from "./siteView.js";
import { browserGoneError, errorMessage } from "./stepSupport.js";

/**
 * Past cartolas from the site's Cartolas view (`checking-cartolas`, `checking-usd-cartolas`): the
 * months the server states as gaps, and the dollar account's closed months. The bank also mails the
 * dollar cartola, in another layout (`ingest/python/foreign_checking_cartola.py` reads both).
 *
 * Only downloads: the PDF goes to the inbox, where the organizer files it by its text like a mailed
 * one. A month the bank answered for (its PDF saved, or none to be had) is written in the document
 * ledger and never asked again. An account the view does not show is «not offered», not a failure.
 *
 * A month or an account that fails does not end the step: the others are still asked for, and the step
 * fails at its end. One failure does not fail it: an older month than the current one (the last closed)
 * that the bank gives no answer for (`NoBankAnswerError`), which would fail every night while all that is
 * new arrived. That is a `cartola-month-unserved` notice, one per account and step, open until each of its
 * months is answered for or no longer missing, and it is asked for again after the months never left
 * unserved. A page or an answer that does not read fails the step whatever the month. A download that may
 * still arrive ends the asking: the next `downloadTo` would take that file for its own month.
 */

/** The document ledger's kind; its key is `<account digits>|<month>`. */
const LEDGER_KIND = "site-cartola";
/** The months the bank gave no answer for, by the same key, the last asked at the end. One answered for since stays on file. */
const UNSERVED_KIND = "site-cartola-unserved";
/** A step stops asking after this long and leaves the rest to the next night: the session has ten minutes in all. */
const STEP_BUDGET_MS = 120_000;
/** How far back a dollar account is asked for. Its cartola Nº 1 ends the search sooner. */
const USD_MONTHS_BACK = 24;

/** What begins the notice subjects of each step: one step's judgment never ends the other's. */
type SubjectStep = "gap" | "usd";

/** A failure with the account and the months it left without an answer, and whether the bank gave none. */
type MonthsFailure = Failure & { account: string; months: readonly string[]; unserved: boolean };

type Wanted = { account: string; label: string; months: readonly string[]; stopAtFirstCartola?: boolean };

const ledgerKey = (account: string, month: string): string => `${normalizeAccountNumber(account)}|${month}`;

/** Months the bank has not answered for yet, latest first. */
const unanswered = (account: string, months: readonly string[]): string[] =>
  months.filter((m) => !hasDocument("santander", LEDGER_KIND, ledgerKey(account, m))).toSorted((a, b) => b.localeCompare(a));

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
  const listed = (await yearCell.count()) > 0;
  // Only a calendar of years that begins later says «not reached». One still on another choice's months
  // (a month before this one failed) lists no year at all, and «none» would settle this month for good.
  const first = listed ? null : await page.locator(SELECTOR.calendarCell).first().getAttribute("aria-label");
  if (!listed && !(/^\d{4}$/.test(first ?? "") && first! > year)) throw new Error(`the calendar does not show ${year}: it begins at «${first ?? ""}»`);
  if (!listed || (await yearCell.getAttribute("class"))?.includes(SELECTOR.calendarCellDisabled)) {
    await page.keyboard.press("Escape");
    return false;
  }
  await yearCell.click({ timeout: 5_000 });
  await page.locator(`${SELECTOR.calendarCell}[aria-label="${spanishMonthName(Number(month.slice(5)))} de ${year}"]`).click({ timeout: 10_000 });
  return true;
}

/** A failure after the download's click with no refusal from the bank: the month's file may still land in the page. */
class PendingDownloadError extends Error {}

/** Pages with such a download: no step asks them for another file. A relaunch brings a new page. */
const pendingDownloads = new WeakMap<Page, StepFailureClassReport>();

/** Throw what the bank answered to the PDF's own call, when it refused it: then no file follows. A redirect is no refusal. */
function assertPdfNotRefused(calls: readonly ApiCall[], account: string, month: string): void {
  const call = calls.findLast((c) => isCartolaPdfCall(c, account, month));
  if (!call) return;
  const status = pickString(pick(call.responseBody, "METADATA"), "STATUS");
  if (status !== null && status !== "0") assertApiOk(call.responseBody, ENDPOINT.documentFile);
  if (call.status >= 400) throw new Error(`${ENDPOINT.documentFile}: HTTP ${call.status}`);
}

/** How long the PDF's file is waited for. */
const DOWNLOAD_WAIT_MS = 45_000;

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
  const pdfAnswered = () => calls().some((c) => isCartolaPdfCall(c, account, month));
  let clicked = false;
  let saved: string | null = null;
  try {
    const button = page.getByRole("button", { name: TEXT.downloadPdf }).filter({ visible: true }).first();
    saved = await downloadTo(
      page,
      tmp,
      async () => {
        await button.click({ timeout: 10_000 });
        clicked = true;
      },
      DOWNLOAD_WAIT_MS
    );
    await answered(() => pdfAnswered() || undefined, `the PDF of ${month}`);
    // The site names every account's file `cartola-<Nº>.pdf`, so two accounts' would overwrite each other.
    const name = `santander-site-cartola-${normalizeAccountNumber(account).slice(-6)}-${month}.pdf`;
    return { kind: "saved", file: writePdf(fs.readFileSync(saved), `cartola of ${month}`, destDir, name), number };
  } catch (err) {
    if (browserGoneError(page, err)) throw err;
    assertPdfNotRefused(calls(), account, month);
    // Also when a file came: one that is no PDF, or that no call asked for, was another's, and this month's is still due.
    // The button took the click and neither an answer nor a file followed: the bank's silence, not the page's.
    const cause = clicked && saved === null && !pdfAnswered() ? new NoBankAnswerError(`no answer for the PDF of ${month} within ${DOWNLOAD_WAIT_MS / 1000}s`) : err;
    throw new PendingDownloadError(`the PDF's download did not arrive: ${errorMessage(cause).split("\n")[0]}`, { cause });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Whether the bank gave no answer, by the error's type or its cause's. */
function bankGaveNoAnswer(err: unknown): boolean {
  return err instanceof NoBankAnswerError || (err instanceof Error && err.cause !== undefined && bankGaveNoAnswer(err.cause));
}

/** The failure of a month or an account, kept for the step's end; a dead browser goes up at once, for the relaunch. */
async function failureOf(page: Page, err: unknown, label: string, month: string | null): Promise<Failure> {
  if (browserGoneError(page, err)) throw err;
  const reason = errorMessage(err).split("\n")[0]!;
  log(`  ${label}${month ? ` ${month}` : ""}: failed — ${reason}`);
  // The calendar may still be open over the next one.
  await page.keyboard.press("Escape").catch(() => undefined);
  return { label, month, reason, failureClass: failureClassOf(err) };
}

/** What came of one account's months. */
type Tally = { saved: string[]; none: string[]; failed: number; offered: boolean; closed: boolean };

/**
 * The months in the order they are asked for: every account's current month, then the months never left
 * unserved, then the unserved ones. In each round the account whose first month was left unserved
 * longest ago goes first, so what one account's silence takes of the step's budget is not taken from
 * the same other account every night.
 */
function rounds(wanted: readonly Wanted[], current: string): { of: Wanted; months: string[] }[] {
  const unserved = recordedKeys("santander", UNSERVED_KIND);
  const place = (w: Wanted, m: string) => unserved.indexOf(ledgerKey(w.account, m));
  const inRound: ((w: Wanted) => string[])[] = [
    (w) => w.months.filter((m) => m === current),
    (w) => w.months.filter((m) => m !== current && place(w, m) === -1),
    (w) => w.months.filter((m) => m !== current && place(w, m) !== -1).toSorted((a, b) => place(w, a) - place(w, b)),
  ];
  return inRound.flatMap((monthsOf) =>
    wanted
      .map((w) => ({ of: w, months: monthsOf(w) }))
      .flatMap((r) => (r.months[0] === undefined ? [] : [{ ...r, asked: place(r.of, r.months[0]) }]))
      .toSorted((a, b) => a.asked - b.asked)
  );
}

/** The accounts with older months the bank gave no answer for and that are still wanted: one notice each, for this step's subjects. */
function reportUnserved(step: SubjectStep, wanted: readonly Wanted[], current: string, failures: readonly MonthsFailure[]): void {
  const unserved = recordedKeys("santander", UNSERVED_KIND);
  // The list on file and not `hasDocument`, which answers no to everything under `--force`.
  const answeredFor = recordedKeys("santander", LEDGER_KIND);
  const notices = wanted.flatMap((w) => {
    const months = w.months.filter((m) => m !== current && unserved.includes(ledgerKey(w.account, m)) && !answeredFor.includes(ledgerKey(w.account, m)));
    if (months.length === 0) return [];
    const reason = failures.find((f) => f.unserved && f.account === w.account && f.months.some((m) => months.includes(m)))?.reason;
    const text = `cartolas of ${w.label} the bank's site did not serve: ${months.toSorted().join(", ")}${reason ? ` (${reason})` : ""}. Each full run asks for them again.`;
    return [{ subject: ingestNoticeSubject(step, normalizeAccountNumber(w.account).slice(-4)), text: text.slice(0, INGEST_RUN_STEP_LINE_MAX) }];
  });
  reportKeyedNotices("cartola-month-unserved", notices, process.env, { subjectPrefixes: [`${step}-`] });
}

/** Fetch what is wanted, and say per account what came and what did not. */
async function fetchSiteCartolas(page: Page, recorder: Recorder, wanted: readonly Wanted[], opts: SiteCartolaOptions & { step: SubjectStep }): Promise<string> {
  const current = closedMonths(opts.today, 1)[0]!;
  const currentWanted = wanted.some((w) => w.months.includes(current));
  const failures: MonthsFailure[] = [];
  const failed = async (err: unknown, label: string, month: string | null, account: string, months: readonly string[]): Promise<Failure> => {
    const failure = await failureOf(page, err, label, month);
    const unserved = bankGaveNoAnswer(err);
    failures.push({ ...failure, account, months, unserved });
    if (opts.remember && unserved) for (const m of months) recordDocument("santander", UNSERVED_KIND, ledgerKey(account, m), { last: true });
    return failure;
  };
  const settle = (): void => {
    if (opts.remember) reportUnserved(opts.step, wanted, current, failures);
  };
  const earlier = pendingDownloads.get(page);
  if (earlier !== undefined) {
    const message = "not asked: a cartola's download of the step before may still arrive";
    settle();
    if (!currentWanted) return `${message}; left for the next run`;
    throw earlier === "unclassified" ? new Error(message) : new ClassifiedStepError(earlier, message);
  }
  const deadline = Date.now() + STEP_BUDGET_MS;
  /** Months answered for in this run: a capture run writes no ledger, and must still not ask before the cartola Nº 1. */
  const done = new Set<string>();
  const answeredFor = (account: string, month: string): void => {
    done.add(ledgerKey(account, month));
    if (opts.remember) recordDocument("santander", LEDGER_KIND, ledgerKey(account, month));
  };
  try {
    // Already on the view (the step before this one), the route changes nothing and the view asks nothing.
    if (!page.url().includes(ROUTE.cartolas)) {
      const from = recorder.calls.length;
      await openRoute(page, ROUTE.cartolas);
      await answered(() => recorder.calls.slice(from).some((c) => cartolaHistoryRequest(c) !== null) || undefined, "the month it opens on");
    }
    await page.locator(SELECTOR.cartolaDateSearch).waitFor({ state: "visible", timeout: ANSWER_WAIT_MS });
  } catch (err) {
    if (currentWanted || !bankGaveNoAnswer(err)) throw err;
    for (const w of wanted) await failed(err, w.label, null, w.account, w.months);
    settle();
    return `the view did not open (${errorMessage(err).split("\n")[0]}); only older months were wanted`;
  }
  const tallies = new Map(wanted.map((w): [Wanted, Tally] => [w, { saved: [], none: [], failed: 0, offered: true, closed: false }]));
  for (const { of, months } of rounds(wanted, current)) {
    const { account, label, stopAtFirstCartola } = of;
    const tally = tallies.get(of)!;
    const open = () => !pendingDownloads.has(page) && Date.now() <= deadline;
    if (tally.closed || !open() || months.every((m) => done.has(ledgerKey(account, m)))) continue;
    try {
      if (!(await showAccount(page, recorder, account))) {
        tally.offered = false;
        tally.closed = true;
        continue;
      }
    } catch (err) {
      const rest = of.months.filter((m) => !done.has(ledgerKey(account, m)) && !tally.none.includes(m));
      await failed(err, label, null, account, rest);
      tally.failed += rest.length;
      tally.closed = true;
      continue;
    }
    for (const month of months) {
      if (!open()) break;
      if (done.has(ledgerKey(account, month))) continue;
      let outcome: MonthOutcome;
      try {
        outcome = await fetchMonth(page, recorder, account, month, opts.destDir);
      } catch (err) {
        const failure = await failed(err, label, month, account, [month]);
        tally.failed++;
        if (err instanceof PendingDownloadError) pendingDownloads.set(page, failure.failureClass);
        continue;
      }
      log(`  ${label} ${month}: ${outcome.kind === "saved" ? `cartola Nº ${outcome.number} saved` : outcome.why}`);
      (outcome.kind === "saved" ? tally.saved : tally.none).push(month);
      if (outcome.kind === "saved" || monthIsSettled(month, opts.today)) answeredFor(account, month);
      if (stopAtFirstCartola && outcome.kind === "saved" && outcome.number === "1") {
        for (const older of of.months.filter((m) => m < month)) answeredFor(account, older);
      }
    }
  }
  const summary = wanted.map((w) => accountLine(w, tallies.get(w)!, done)).join("; ");
  settle();
  const failing = failures.filter((f) => !f.unserved || f.months.includes(current));
  if (failing.length > 0) throw stepError(failing, summary);
  return summary;
}

/** What the step says of one account. */
function accountLine(w: Wanted, t: Tally, done: ReadonlySet<string>): string {
  if (!t.offered) return `${w.label}: not offered by the site (${w.months.length} month(s) missing)`;
  const asked = t.saved.length + t.none.length + t.failed;
  const left = w.months.filter((m) => !done.has(ledgerKey(w.account, m))).length - t.failed - t.none.filter((m) => !done.has(ledgerKey(w.account, m))).length;
  if (asked === 0) return `${w.label}: ${left} left for the next run`;
  return (
    `${w.label}: ${t.saved.length} saved${t.saved.length > 0 ? ` (${t.saved.join(", ")})` : ""}, ${t.none.length} the bank does not have` +
    (t.failed > 0 ? `, ${t.failed} failed` : "") +
    (left > 0 ? `, ${left} left for the next run` : "")
  );
}

export type SiteCartolaOptions = { destDir: string; today: string; remember: boolean };

/** `checking-cartolas`: the months the server states as gaps. */
export async function fetchGapCartolas(page: Page, recorder: Recorder, gaps: BankStatementGapsResult, opts: SiteCartolaOptions): Promise<string> {
  logStep("cartolas — months missing from the history");
  const wanted = gaps.accounts
    .map((a): Wanted => ({ account: a.number, label: `·${a.number.slice(-4)}`, months: unanswered(a.number, a.months) }))
    .filter((w) => w.months.length > 0);
  if (wanted.length === 0) {
    if (opts.remember) reportUnserved("gap", [], "", []);
    return gaps.accounts.length === 0 ? "no month missing" : "the bank has none of the months still missing";
  }
  return fetchSiteCartolas(page, recorder, wanted, { ...opts, step: "gap" });
}

/** `checking-usd-cartolas`: the dollar account's closed months. */
export async function fetchUsdCartolas(page: Page, recorder: Recorder, opts: SiteCartolaOptions): Promise<string> {
  logStep("cartolas — cuenta corriente USD");
  const account = usdCheckingNumber(collectDepositBalances(recorder));
  if (account === null) return "no dollar account at the bank";
  const months = unanswered(account, closedMonths(opts.today, USD_MONTHS_BACK));
  if (months.length === 0) {
    if (opts.remember) reportUnserved("usd", [], "", []);
    return "no new closed month";
  }
  return fetchSiteCartolas(page, recorder, [{ account, label: "USD", months, stopAtFirstCartola: true }], { ...opts, step: "usd" });
}
