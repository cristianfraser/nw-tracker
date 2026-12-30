import type { DepositCertificateYearsResult } from "nw-tracker-contracts";
import type { Page } from "playwright-core";
import type { ApiCall, Recorder } from "../capture.js";
import { hasDocument, recordDocument, recordedKeys } from "../documentLedger.js";
import { log, logStep } from "../log.js";
import { reportKeyedNotices } from "../stepResult.js";
import { certificateYearUploaded, SITE_YEAR_KIND } from "../termDeposits/santanderCertificate.js";
import { openRoute } from "./navigate.js";
import { assertGatewayReached, pick, pickString } from "./payload.js";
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
 * for it. A view that does not offer the year has not said that. One a person uploaded in the app is
 * obtained too once it is imported (`termDeposits/certificateUpload.ts`), recorded apart: the bank has not answered for it.
 *
 * The bank may redirect a call instead of answering it, for a while or (one year, 2026-12-25) at every
 * try; why is not known. A redirected list or file is asked for once more on the spot (by hand, a second
 * click on the download brought the file the first one had not, 2026-12-26). Redirected again, that is
 * no answer: the year is asked again at the next run. The step fails for it, once the other years are
 * done, only while the year is due: an older one would fail every night. An older one is a keyed notice
 * instead, as is one the view does not offer: one condition per year, open until the year is answered for.
 *
 * A past year in which no deposit was paid out or renewed has no certificate, and the site may answer an error for
 * it every night. It is not asked for while the app proves there was none (`deposit_certificate_years`); that is
 * asked again at every run and never written in the ledger, since a deposit may still turn up.
 *
 * Any other failure of a year fails the step too, whatever the year's age, after the other years: a view
 * that never asks for it is one. One from a certificate's click on, with no refusal from the bank, ends
 * the asking. The next run starts with the years asked longest ago, so neither that nor the step's
 * budget leaves a year unasked for ever.
 */

/** The document ledger's kind of the income years asked for, the last asked at the end; the ones answered for are `SITE_YEAR_KIND`. */
const ASKED_KIND = "site-deposit-certificate-asked";
/** As the cartolas' step: what is left waits for the next run. */
const STEP_BUDGET_MS = 120_000;
/** The site offered three years on 2026-12-25. */
const YEARS_BACK = 3;
/** From this day on, last year's certificate that is not there will not come. */
const SETTLED_FROM = "07-01";

const CERTIFICATE = "1890";
/** No answer: a redirect to the bank's «fuera de línea» page. */
const isOffline = (c: ApiCall): boolean => c.status >= 300 && c.status < 400;

/**
 * The income years whose certificate is still to be obtained: the last three and every one
 * asked for before. Those never asked first, latest first; then the one asked longest ago.
 */
export function certificateYearsWanted(today: string): number[] {
  const asked = recordedKeys("santander", ASKED_KIND).map(Number);
  const last = Number(today.slice(0, 4)) - 1;
  const neverAsked = Array.from({ length: YEARS_BACK }, (_, i) => last - i).filter((y) => !asked.includes(y));
  return [...neverAsked, ...asked].filter((y) => !hasDocument("santander", SITE_YEAR_KIND, String(y)) && !certificateYearUploaded(y));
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
  assertGatewayReached(call.responseBody, call.endpoint);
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
  /** One click on a certificate's download, and the answer to the call it makes. */
  const download = async (i: number, what: string): Promise<ApiCall> => {
    const before = recorder.calls.length;
    await cards.nth(i).locator(SELECTOR.certificateDownload).click({ timeout: 10_000 });
    return answered(() => certificateFileCall(recorder.calls.slice(before), year), what);
  };
  for (let i = 0; i < listed; i++) {
    let refused = false;
    try {
      let answer = await download(i, `the certificate of ${year}`);
      if (isOffline(answer)) answer = await download(i, `the certificate of ${year}, asked again`);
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

/**
 * The past years still missing, as this run found them. A year the budget left unasked keeps the notice
 * it has: the judgment is of the others.
 */
function reportMissing(missing: ReadonlyMap<number, YearOutcome>, left: readonly number[], paid: ReadonlyMap<number, PaidDeposits>): void {
  // The fact is why the year is wanted, not how the site failed this time: closed by hand, it returns only when that changes.
  const why = (year: number) => (paid.get(year) === "yes" ? "a deposit was paid out or renewed that year" : "the app cannot tell whether a deposit was paid out or renewed that year");
  const notices = [...missing].map(([year, outcome]) => ({ subject: String(year), facts: [why(year)], text: `deposit certificate of ${year} still not obtained: ${outcomeLine(outcome)}. If the bank's site gives you its PDF, upload it with «Import» on the term deposit account's page.` }));
  const judged = recordedKeys("santander", ASKED_KIND).filter((y) => !left.includes(Number(y)));
  reportKeyedNotices("deposit-certificate-missing", notices, process.env, left.length > 0 ? { subjectPrefixes: judged } : {});
}

type PaidDeposits = DepositCertificateYearsResult["years"][number]["paid"];
type CertificateOptions = {
  destDir: string;
  today: string;
  remember: boolean;
  /** What the app knows of the years' deposits. */
  paidDeposits: (years: number[]) => Promise<DepositCertificateYearsResult>;
};

export async function fetchTaxCertificates(page: Page, recorder: Recorder, opts: CertificateOptions): Promise<string> {
  logStep("certificados tributarios — depósitos a plazo");
  const wanted = certificateYearsWanted(opts.today);
  if (wanted.length === 0) {
    if (opts.remember) reportMissing(new Map(), [], new Map());
    return "no certificate missing";
  }
  const deadline = Date.now() + STEP_BUDGET_MS;
  const remember = (kind: string, year: number, order: { last?: boolean } = {}): void => {
    if (opts.remember) recordDocument("santander", kind, String(year), order);
  };
  // Before the view is opened: a step that fails on its way there must not lose the oldest year on 1 January.
  for (const year of wanted) remember(ASKED_KIND, year);
  // A year still due is asked for whatever the app knows: the tax office may not have every bank's report yet.
  const past = wanted.filter((y) => yearIsSettled(y, opts.today));
  const paid = new Map(past.length > 0 ? (await opts.paidDeposits(past)).years.map((y) => [y.year, y.paid]) : []);
  const years = wanted.filter((y) => paid.get(y) !== "no");
  const lines = wanted.filter((y) => !years.includes(y)).map((y) => `${y}: no deposit paid`);
  for (const line of lines) log(`  ${line}`);
  if (years.length === 0) {
    if (opts.remember) reportMissing(new Map(), [], paid);
    return lines.join("; ");
  }
  await openRoute(page, ROUTE.taxCertificates);
  await page.locator(SELECTOR.taxYearSelect).first().waitFor({ state: "visible", timeout: ANSWER_WAIT_MS });
  const failures: Failure[] = [];
  const missing = new Map<number, YearOutcome>();
  let left: number[] = [];
  const failed = (year: number, reason: string, failureClass: Failure["failureClass"]): void => {
    failures.push({ label: String(year), month: null, reason, failureClass });
  };
  for (const [i, year] of years.entries()) {
    if (Date.now() > deadline) {
      left = years.slice(i);
      break;
    }
    remember(ASKED_KIND, year, { last: true });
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
      left = years.slice(i + 1);
      break;
    }
    const settled = yearIsSettled(year, opts.today);
    const line = `${year}: ${outcomeLine(outcome)}`;
    log(`  ${line}`);
    lines.push(line);
    if (outcome.kind === "saved" || (outcome.kind === "none" && settled)) remember(SITE_YEAR_KIND, year);
    else if (settled) missing.set(year, outcome);
    else if (outcome.kind === "offline") failed(year, outcomeLine(outcome), { class: "transient", kind: "timeout" });
  }
  if (left.length > 0) lines.push(`${left.join(", ")}: left for the next run`);
  if (opts.remember) reportMissing(missing, left, paid);
  if (failures.length > 0) throw stepError(failures, lines.join("; "));
  return lines.join("; ");
}
