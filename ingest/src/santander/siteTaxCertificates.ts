import type { Page } from "playwright-core";
import type { ApiCall, Recorder } from "../capture.js";
import { hasDocument, recordDocument, recordedKeys } from "../documentLedger.js";
import { log, logStep } from "../log.js";
import { reportStepResult } from "../stepResult.js";
import { openRoute } from "./navigate.js";
import { pick, pickString } from "./payload.js";
import { ENDPOINT, ROUTE, SELECTOR, TEXT } from "./routes.js";
import { ANSWER_WAIT_MS, answered, failureClassOf, stepError, writePdf, type Failure } from "./siteView.js";
import { browserGoneError, errorMessage } from "./stepSupport.js";

/**
 * The yearly certificate of what the bank's term deposits paid (DJ 1890), from the site's tax
 * certificates view (`tax-certificates`): it lists every period of every deposit, the renewals the
 * bank mails nothing of among them.
 *
 * Only downloads: the PDF goes to the inbox, where the organizer files it by its text. A year the
 * bank answered for is written in the document ledger and never asked again. The bank publishes a
 * year's certificates in the first months of the next one, so until July a missing one is asked for
 * at every run.
 *
 * A year never obtained is not forgotten when it leaves the three-year window: every year asked for is
 * written in the ledger too, and stays wanted until it is obtained or the bank lists no certificate
 * for it. A view that no longer offers such a year has not said that.
 *
 * The bank may redirect a call instead of answering it, for a while or (one year, 2026-12-25) at every
 * try; why is not known. That is no answer: the year is asked again at the next run. The step fails for
 * it, once the other years are done, only while the year is due: an older one would fail every night.
 * It is a notice of the run instead, as is a year past the window that the view does not offer.
 *
 * Any other failure of a year fails the step too, after the other years. One from a certificate's click
 * on, with no refusal from the bank, ends the asking, and that year is asked for after the others from
 * then on, so it never stands in their way.
 */

/** The document ledger's kinds, each keyed by income year: answered for, asked for, failed at its click. */
const LEDGER_KIND = "site-deposit-certificate";
const ASKED_KIND = "site-deposit-certificate-asked";
const CLICK_FAILED_KIND = "site-deposit-certificate-click-failed";
/** As the cartolas' step: what is left waits for the next run. */
const STEP_BUDGET_MS = 120_000;
/** The site offered three years on 2026-12-25. */
const YEARS_BACK = 3;
/** From this day on, last year's certificate that is not there will not come. */
const SETTLED_FROM = "07-01";

const CERTIFICATE = "1890";
/** No answer: a redirect to the bank's «fuera de línea» page. */
const isOffline = (c: ApiCall): boolean => c.status >= 300 && c.status < 400;

/** The oldest income year the bank's last three reach. */
const windowStart = (today: string): number => Number(today.slice(0, 4)) - YEARS_BACK;

/**
 * The income years whose certificate the bank has not answered for yet: the last three and every one
 * asked for before. Latest first, those that once failed at their click after the others.
 */
export function certificateYearsWanted(today: string): number[] {
  const years = new Set(recordedKeys("santander", ASKED_KIND).map(Number));
  for (let i = 0; i < YEARS_BACK; i++) years.add(windowStart(today) + i);
  const failed = new Set(recordedKeys("santander", CLICK_FAILED_KIND).map(Number));
  return [...years]
    .filter((y) => !hasDocument("santander", LEDGER_KIND, String(y)))
    .toSorted((a, b) => Number(failed.has(a)) - Number(failed.has(b)) || b - a);
}

/** Whether «none» is the bank's last word on a year. */
export function yearIsSettled(year: number, today: string): boolean {
  return today >= `${year + 1}-${SETTLED_FROM}`;
}

/**
 * How many deposit certificates the bank lists for a year: undefined while the view has not asked,
 * `offline` when its last answer was the redirect. Throws on an answer of another shape or year.
 */
export function certificatesListed(calls: readonly ApiCall[], year: number): number | "offline" | undefined {
  const call = calls.findLast((c) => c.endpoint === ENDPOINT.taxCertificates && c.url.includes(`/${year}/inversiones/`));
  if (!call) return undefined;
  if (isOffline(call)) return "offline";
  const list = pick(call.responseBody, "certificados");
  if (call.status !== 200 || !Array.isArray(list)) throw new Error(`tax certificates of ${year}: HTTP ${call.status} with no list`);
  if (pickString(call.responseBody, "periodo") !== String(year)) throw new Error(`tax certificates of ${year}: the bank answered for another year`);
  return list.filter((c) => pickString(c, "numero") === CERTIFICATE).length;
}

/**
 * The answer to a certificate's own call: `{ fileName, content }`, the PDF in base64. It is read from
 * there and not as a download, so the file is known to be the year's. The call's last segment is
 * `<rut>|<year>|inversiones|1890|<n>` in base64.
 */
export function certificateFileCall(calls: readonly ApiCall[], year: number): ApiCall | undefined {
  return calls.findLast((c) => Buffer.from(decodeURIComponent(c.endpoint), "base64").toString("latin1").includes(`|${year}|inversiones|${CERTIFICATE}|`));
}

/** Choose a year; false when the view does not offer it. */
async function chooseYear(page: Page, year: number): Promise<boolean> {
  await page.locator(SELECTOR.taxYearSelect).first().click({ timeout: 10_000 });
  await page.locator(SELECTOR.selectOption).first().waitFor({ state: "visible", timeout: 10_000 });
  const at = (await page.locator(SELECTOR.selectOption).allInnerTexts()).findIndex((t) => t.trim().startsWith(`${year} `));
  if (at === -1) {
    await page.keyboard.press("Escape");
    return false;
  }
  await page.locator(SELECTOR.selectOption).nth(at).click({ timeout: 5_000 });
  return true;
}

type YearOutcome = { kind: "saved"; count: number } | { kind: "none" } | { kind: "not-offered" } | { kind: "offline" };

/** A certificate's click brought neither its file nor a refusal. */
class UnansweredDownloadError extends Error {}

async function fetchYear(page: Page, recorder: Recorder, year: number, destDir: string): Promise<YearOutcome> {
  const from = recorder.calls.length;
  if (!(await chooseYear(page, year))) return { kind: "not-offered" };
  let listed = await answered(() => certificatesListed(recorder.calls.slice(from), year), `the tax certificates of ${year}`);
  if (listed === "offline") {
    const again = recorder.calls.length;
    await page.getByText(TEXT.retryCertificates).filter({ visible: true }).first().click({ timeout: 10_000 });
    listed = await answered(() => certificatesListed(recorder.calls.slice(again), year), `the tax certificates of ${year}, asked again`);
  }
  if (listed === "offline") return { kind: "offline" };
  if (listed === 0) return { kind: "none" };
  const cards = page.locator(SELECTOR.certificateCard).filter({ hasText: CERTIFICATE });
  await cards.first().waitFor({ state: "visible", timeout: ANSWER_WAIT_MS });
  for (let i = 0; i < listed; i++) {
    const before = recorder.calls.length;
    let refused = false;
    try {
      await cards.nth(i).locator(SELECTOR.certificateDownload).click({ timeout: 10_000 });
      const answer = await answered(() => certificateFileCall(recorder.calls.slice(before), year), `the certificate of ${year}`);
      if (isOffline(answer)) return { kind: "offline" };
      refused = answer.status !== 200;
      if (refused) throw new Error(`certificate of ${year}: HTTP ${answer.status}`);
      const name = `santander-certificado-${CERTIFICATE}-${year}${i === 0 ? "" : `-${i + 1}`}.pdf`;
      writePdf(Buffer.from(pickString(answer.responseBody, "content") ?? "", "base64"), `certificate of ${year}`, destDir, name);
    } catch (err) {
      if (refused || browserGoneError(page, err)) throw err;
      throw new UnansweredDownloadError(errorMessage(err), { cause: err });
    }
  }
  return { kind: "saved", count: listed };
}

/** What the step says of a year. */
function outcomeLine(outcome: YearOutcome): string {
  switch (outcome.kind) {
    case "saved": return `${outcome.count} saved`;
    case "none": return "no deposit certificate";
    case "not-offered": return "not offered";
    case "offline": return "the bank did not answer (redirected)";
  }
}

const stillMissing = (year: number, outcome: YearOutcome): string => `deposit certificate of ${year} still not obtained: ${outcomeLine(outcome)}`;

export async function fetchTaxCertificates(page: Page, recorder: Recorder, opts: { destDir: string; today: string; remember: boolean }): Promise<string> {
  logStep("certificados tributarios — depósitos a plazo");
  const years = certificateYearsWanted(opts.today);
  if (years.length === 0) return "no certificate missing";
  const deadline = Date.now() + STEP_BUDGET_MS;
  const remember = (kind: string, year: number): void => {
    if (opts.remember) recordDocument("santander", kind, String(year));
  };
  // Before the view is opened: a step that fails on its way there must not lose the oldest year on 1 January.
  for (const year of years) remember(ASKED_KIND, year);
  await openRoute(page, ROUTE.taxCertificates);
  await page.locator(SELECTOR.taxYearSelect).first().waitFor({ state: "visible", timeout: ANSWER_WAIT_MS });
  const lines: string[] = [];
  const failures: Failure[] = [];
  const notices: string[] = [];
  const failed = (year: number, reason: string, failureClass: Failure["failureClass"]): void => {
    failures.push({ label: String(year), month: null, reason, failureClass });
  };
  for (const [i, year] of years.entries()) {
    if (Date.now() > deadline) {
      lines.push(`${years.slice(i).join(", ")}: left for the next run`);
      break;
    }
    let outcome: YearOutcome;
    try {
      outcome = await fetchYear(page, recorder, year, opts.destDir);
    } catch (err) {
      if (browserGoneError(page, err)) throw err;
      const reason = errorMessage(err).split("\n")[0]!;
      log(`  ${year}: failed — ${reason}`);
      // The year's list of choices may still be open over the next one.
      await page.keyboard.press("Escape").catch(() => undefined);
      failed(year, reason, failureClassOf(err));
      lines.push(`${year}: failed`);
      if (!(err instanceof UnansweredDownloadError)) continue;
      remember(CLICK_FAILED_KIND, year);
      const left = years.slice(i + 1);
      if (left.length > 0) lines.push(`${left.join(", ")}: left for the next run`);
      break;
    }
    const settled = yearIsSettled(year, opts.today);
    const line = `${year}: ${outcomeLine(outcome)}`;
    log(`  ${line}`);
    lines.push(line);
    if (outcome.kind === "offline") {
      if (!settled) failed(year, outcomeLine(outcome), { class: "transient", kind: "timeout" });
      else notices.push(stillMissing(year, outcome));
      continue;
    }
    // A year past the window that the view does not offer was never answered for.
    const final = outcome.kind === "saved" || (settled && (outcome.kind === "none" || year >= windowStart(opts.today)));
    if (final) remember(LEDGER_KIND, year);
    else if (outcome.kind === "not-offered" && year < windowStart(opts.today)) notices.push(stillMissing(year, outcome));
  }
  // The step passes over these, and a passed step's line is only in the log.
  if (notices.length > 0) reportStepResult({ notices });
  if (failures.length > 0) throw stepError(failures, lines.join("; "));
  return lines.join("; ");
}
