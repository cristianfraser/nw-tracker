import type { Page } from "playwright-core";
import type { ApiCall, Recorder } from "../capture.js";
import { hasDocument, recordDocument } from "../documentLedger.js";
import { log, logStep } from "../log.js";
import { ClassifiedStepError } from "../stepFailure.js";
import { openRoute } from "./navigate.js";
import { pick, pickString } from "./payload.js";
import { ENDPOINT, ROUTE, SELECTOR, TEXT } from "./routes.js";
import { ANSWER_WAIT_MS, answered, NoAnswerError, writePdf } from "./siteView.js";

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
 * The bank may redirect a call instead of answering it, for a while or (one year, 2026-12-25) at every
 * try; why is not known. That is no answer: the year is asked again at the next run. The step fails for
 * it, once the other years are done, only while the year is due: an older one would fail every night.
 * A year whose call the view never made is asked again too, and fails the step whatever its age: that may
 * be a view that changed.
 */

/** The document ledger's kind; its key is the income year. */
const LEDGER_KIND = "site-deposit-certificate";
/** The site offered three years on 2026-12-25. */
const YEARS_BACK = 3;
/** From this day on, last year's certificate that is not there will not come. */
const SETTLED_FROM = "07-01";

const CERTIFICATE = "1890";
/** No answer: a redirect to the bank's «fuera de línea» page. */
const isOffline = (c: ApiCall): boolean => c.status >= 300 && c.status < 400;

/** The income years whose certificate the bank has not answered for yet, latest first. */
export function certificateYearsWanted(today: string): number[] {
  const last = Number(today.slice(0, 4)) - 1;
  return Array.from({ length: YEARS_BACK }, (_, i) => last - i).filter((y) => !hasDocument("santander", LEDGER_KIND, String(y)));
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

type YearOutcome = { kind: "saved"; count: number } | { kind: "none"; why: string } | { kind: "offline" } | { kind: "unanswered"; why: string };

async function fetchYear(page: Page, recorder: Recorder, year: number, destDir: string): Promise<YearOutcome> {
  const from = recorder.calls.length;
  if (!(await chooseYear(page, year))) return { kind: "none", why: "not offered" };
  let listed = await answered(() => certificatesListed(recorder.calls.slice(from), year), `the tax certificates of ${year}`);
  if (listed === "offline") {
    const again = recorder.calls.length;
    await page.getByText(TEXT.retryCertificates).filter({ visible: true }).first().click({ timeout: 10_000 });
    listed = await answered(() => certificatesListed(recorder.calls.slice(again), year), `the tax certificates of ${year}, asked again`);
  }
  if (listed === "offline") return { kind: "offline" };
  if (listed === 0) return { kind: "none", why: "no deposit certificate" };
  const cards = page.locator(SELECTOR.certificateCard).filter({ hasText: CERTIFICATE });
  await cards.first().waitFor({ state: "visible", timeout: ANSWER_WAIT_MS });
  for (let i = 0; i < listed; i++) {
    const before = recorder.calls.length;
    await cards.nth(i).locator(SELECTOR.certificateDownload).click({ timeout: 10_000 });
    const answer = await answered(() => certificateFileCall(recorder.calls.slice(before), year), `the certificate of ${year}`);
    if (isOffline(answer)) return { kind: "offline" };
    if (answer.status !== 200) throw new Error(`certificate of ${year}: HTTP ${answer.status}`);
    const name = `santander-certificado-${CERTIFICATE}-${year}${i === 0 ? "" : `-${i + 1}`}.pdf`;
    writePdf(Buffer.from(pickString(answer.responseBody, "content") ?? "", "base64"), `certificate of ${year}`, destDir, name);
  }
  return { kind: "saved", count: listed };
}

export async function fetchTaxCertificates(page: Page, recorder: Recorder, opts: { destDir: string; today: string; remember: boolean }): Promise<string> {
  logStep("certificados tributarios — depósitos a plazo");
  const years = certificateYearsWanted(opts.today);
  if (years.length === 0) return "no certificate missing";
  await openRoute(page, ROUTE.taxCertificates);
  await page.locator(SELECTOR.taxYearSelect).first().waitFor({ state: "visible", timeout: ANSWER_WAIT_MS });
  const lines: string[] = [];
  let failed = false;
  for (const year of years) {
    const outcome = await fetchYear(page, recorder, year, opts.destDir).catch((err: unknown): YearOutcome => {
      // A closed page answers nothing either, and is the run's to see.
      if (!(err instanceof NoAnswerError) || page.isClosed()) throw err;
      return { kind: "unanswered", why: err.message };
    });
    const settled = yearIsSettled(year, opts.today);
    if (outcome.kind === "unanswered") failed = true;
    else if (outcome.kind === "offline") failed ||= !settled;
    else if (opts.remember && (outcome.kind === "saved" || settled)) recordDocument("santander", LEDGER_KIND, String(year));
    const line = `${year}: ${outcome.kind === "saved" ? `${outcome.count} saved` : outcome.kind === "none" || outcome.kind === "unanswered" ? outcome.why : "the bank did not answer (redirected)"}`;
    log(`  ${line}`);
    lines.push(line);
  }
  if (failed) throw new ClassifiedStepError({ class: "transient", kind: "timeout" }, lines.join("; "));
  return lines.join("; ");
}
