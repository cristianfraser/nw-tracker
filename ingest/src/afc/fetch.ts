/**
 * The nightly AFC read (Fondo de Cesantía, personas.afc.cl):
 *
 *   npm run fetch:afc -w nw-tracker-ingest                          # report only
 *   npm run fetch:afc -w nw-tracker-ingest -- --apply --background  # write (the nightly)
 *
 *   npm run fetch:afc -w nw-tracker-ingest -- --stored [--apply]    # what earlier reads kept, no sign-in
 *
 * Signs in with the AFC's own clave (RUT from `cfraser/afc-fetch.json`, clave from its Keychain
 * item — no second factor), or through ClaveÚnica with its e-mail code (Keychain
 * `nw-tracker-clave-unica`) when that file says `"login": "clave_unica"` or `--clave-unica` is
 * passed, then:
 *
 *  1. reads the home page's own summary call (`sva-portada/v1`: the stated saldo and the last
 *     contribution month the fund has credited) and sends it as `unemployment_fund.balance` —
 *     the server keeps the reading beside the app's value of the account; report only. The answer is kept
 *     as received in `cfraser/afc-readings/` before it is read (`home.ts`);
 *  2. has the page produce the certificate of paid contributions over the whole history (its
 *     «Cotizaciones pagadas» card, «Histórico», «Descargar» — the API behind it wants the page's
 *     own captcha token), keeps it as `cfraser/afc-certs/cotizaciones-latest.pdf`, parses it and
 *     sends it with every cartola staged under `cfraser/afc-certs/cartolas/` (the mail fetcher's) as one
 *     `unemployment_fund.documents` — idempotent: a contribution already in the ledger is unchanged,
 *     a new one (the employer's payment credited at the fund) is written at its pay date.
 *
 * A «Saldo no disponible» home page (the summary call answered 500 on two of seven captures) is
 * reported as an unavailable balance, never as zero. Exit status: non-zero when the sign-in, a
 * document or the server fails.
 */
import { isPdfFileName } from "nw-tracker-contracts/formats/pdfFileName";
import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import {
  unemploymentFundBalanceKind,
  unemploymentFundDocumentsKind,
  type UnemploymentFundBalanceApplyDetails,
  type UnemploymentFundDocumentsApplyDetails,
} from "nw-tracker-contracts";
import { firstPage, launchBrowser } from "../browser.js";
import { runStampNow } from "../capture.js";
import { SiteRun } from "../siteRun.js";
import { CLAVE_UNICA_KEYCHAIN_SERVICE, saveClaveUnicaDiagnostics, signInWithClaveUnica } from "../claveUnica/login.js";
import { waitForClaveUnicaCode } from "../claveUnica/codeMail.js";
import { loadBankConfig, type AfcLoginMethod } from "../config.js";
import { readKeychainSecret } from "../keychain.js";
import { log } from "../log.js";
import { AnswerNotKeptError, ensureDir, resolveCfraserDir } from "../paths.js";
import { RawReading, storedReadings } from "../rawReadings.js";
import { assertRunAllowed } from "../runGuard.js";
import { reportStepResult } from "../stepResult.js";
import { decodeDataUrl } from "../wait.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { afcIsSignedIn } from "./capture.js";
import { signInWithAfcClave } from "./login.js";
import { parseAfcCotizacionesCertificate, pdfTextLayout, unemploymentFundDocumentsPayload, type AfcCotizacionesCertificate } from "./documents.js";
import { AFC_CERTIFICATE, afcSource, balanceEnvelope, HOME_ANSWER, HOME_READING, homePortada, newestHome, type HomeAnswer, type Portada } from "./home.js";
import { readStagedAfcCartolas } from "./stagedCartolas.js";
import { gotoOnceMore } from "../navigation.js";
import { redactUrl } from "../redactUrl.js";

const BANK = "afc" as const;
const START_URL = "https://personas.afc.cl/auth/login";
const API = "https://apis.afc.cl";
const PORTADA_PATH = "/sva-portada/v1";
const HOME_WAIT_MS = 60_000;

export type AfcFetchOptions = {
  apply: boolean;
  background: boolean;
  force: boolean;
  minIntervalMinutes: number;
  login: AfcLoginMethod;
  /** The payroll month (YYYY-MM) whose contribution this read looks for, when the server named one. */
  expectedPeriod?: string | null;
  /** The certificate still lacking `expectedPeriod` fails the run: its month has ended with no payment credited. */
  overdue?: boolean;
};

export function resolveAfcCertsDir(): string {
  return ensureDir(path.join(resolveCfraserDir(), "afc-certs"));
}

/** Waits for the home page's summary call and keeps its answer; null when the page made none. One that cannot be kept fails the read. */
async function readHome(page: Page, reading: RawReading): Promise<Portada | null> {
  let portada: Portada | null = null;
  const notKept: AnswerNotKeptError[] = [];
  page.on("response", (response) => {
    void (async () => {
      const url = response.url();
      if (url !== `${API}${PORTADA_PATH}` && url !== `${API}${PORTADA_PATH}/`) return;
      const body: unknown = await response.json().catch(() => null);
      // The first that can be read is this read's: the file ends with it.
      if (portada) return;
      reading.store(HOME_ANSWER, {}, { status: response.status(), body } satisfies HomeAnswer);
      portada = homePortada(reading);
    })().catch((err: unknown) => {
      if (err instanceof AnswerNotKeptError) notKept.push(err);
      log(`AFC: home API response not read — ${err instanceof Error ? err.message : String(err)}`);
    });
  });
  const deadline = Date.now() + HOME_WAIT_MS;
  // The poll starts before the sign-in: a sign-in that fails closes the browser under it, and the
  // sign-in's own error is the one to report — never this poll's.
  while (!portada && notKept.length === 0 && Date.now() < deadline && !page.isClosed()) await page.waitForTimeout(500).catch(() => undefined);
  if (notKept[0]) throw notKept[0];
  return portada;
}

const CERTIFICADOS_URL = "https://personas.afc.cl/documentos/certificados";
const CLICK_TIMEOUT_MS = 10_000;
const DOWNLOAD_WAIT_MS = 60_000;

/** The first visible element with exactly this text, clicked; throws when there is none. */
async function clickVisibleText(page: Page, text: string): Promise<void> {
  const target = page.locator("body").getByText(text, { exact: true }).locator("visible=true").first();
  if (!(await target.count().catch(() => 0))) throw new Error(`AFC: «${text}» is not on the page (${redactUrl(page.url())})`);
  await target.click({ timeout: CLICK_TIMEOUT_MS });
}

/**
 * The certificate of paid contributions, as the page itself produces it: its «Cotizaciones
 * pagadas» card, «Histórico» in the period chooser, «Descargar». The certificate API refuses a
 * direct call («Error sin captcha», 2026-10-17): the page attaches its invisible reCAPTCHA's token
 * and hands the PDF over as a page-built blob, which browser.ts's init script keeps on
 * `window.__nwInlineDownloads`.
 */
async function downloadCertificatePdf(page: Page): Promise<Buffer> {
  await gotoOnceMore(page, "AFC certificates", CERTIFICADOS_URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3_000);
  await clickVisibleText(page, "Cotizaciones pagadas");
  await page.waitForTimeout(1_500);
  await clickVisibleText(page, "Seleccione período");
  await page.waitForTimeout(1_000);
  await clickVisibleText(page, "Histórico");
  await page.waitForTimeout(1_000);
  // Emptied in place: the init script keeps its own reference to the array, so a fresh array
  // here would receive nothing (run 9, 2026-10-17).
  await page.evaluate(() => {
    const w = window as unknown as { __nwInlineDownloads?: unknown[] };
    (w.__nwInlineDownloads ?? []).splice(0);
  });
  const download = page.waitForEvent("download", { timeout: DOWNLOAD_WAIT_MS }).catch(() => null);
  await clickVisibleText(page, "Descargar");
  const deadline = Date.now() + DOWNLOAD_WAIT_MS;
  while (Date.now() < deadline) {
    const entries = await page
      .evaluate(() => {
        const w = window as unknown as { __nwInlineDownloads?: { name: string; href: string }[] };
        return (w.__nwInlineDownloads ?? []).splice(0);
      })
      .catch(() => [] as { name: string; href: string }[]);
    const pdf = entries.find((e) => e.href.startsWith("data:application/pdf") || isPdfFileName(e.name));
    if (pdf) {
      const bytes = decodeDataUrl(pdf.href);
      if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") throw new Error(`AFC: the page-built file «${pdf.name}» is not a PDF`);
      log(`AFC: certificate «${pdf.name}» (${bytes.length} bytes)`);
      return bytes;
    }
    const text = await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
    if (/captcha/i.test(text)) throw new Error("AFC: the page asks for a captcha — not worked around");
    await page.waitForTimeout(500);
  }
  const native = await download;
  if (native) {
    const file = await native.path();
    if (file) {
      log(`AFC: certificate downloaded as «${native.suggestedFilename()}»`);
      return fs.readFileSync(file);
    }
  }
  throw new Error(`AFC: no certificate PDF within ${DOWNLOAD_WAIT_MS / 1000} s of «Descargar» (${await saveClaveUnicaDiagnostics(page, "afc-certificate")})`);
}

export async function runAfcFetch(opts: AfcFetchOptions): Promise<number> {
  const config = loadBankConfig(BANK);
  const clave = readKeychainSecret(opts.login === "clave_unica" ? CLAVE_UNICA_KEYCHAIN_SERVICE : config.keychain_service, config.loginAccount);
  assertRunAllowed(BANK, opts.minIntervalMinutes, opts.force);
  // The always-on trace of this read (docs/ingest-diagnostics-plan.md §5.4); a failure names its folder.
  const run = new SiteRun(BANK, runStampNow(), [clave]);
  try {
    const code = await readAndSend(run, opts, config.rut, clave);
    run.finish(code === 0);
    return code;
  } catch (err) {
    await run.failOpenStage(err);
    run.finish(false, err);
    throw run.describe(err);
  }
}

async function readAndSend(run: SiteRun, opts: AfcFetchOptions, rut: string, clave: string): Promise<number> {
  const now = new Date();
  const context = await launchBrowser({ bank: BANK, headless: false, background: opts.background });
  run.attachContext(context);
  let portada: Portada | null;
  let certificatePdf: Buffer;
  try {
    let page = await firstPage(context);
    run.attach(page);
    run.begin("login");
    const homeRead = readHome(page, RawReading.live(HOME_READING, now));
    // Awaited after the sign-in: a failure meanwhile must not be an unhandled one.
    homeRead.catch(() => undefined);
    await gotoOnceMore(page, "AFC", START_URL, { waitUntil: "domcontentloaded" });
    page =
      opts.login === "clave_unica"
        ? await signInWithClaveUnica(page, {
            run: rut,
            clave,
            label: "AFC",
            isSignedIn: afcIsSignedIn,
            code: async (requestedAt) => {
              const code = await waitForClaveUnicaCode({ requestedAt });
              run.addSecret(code);
              return code;
            },
          })
        : await signInWithAfcClave(page, { rut, clave, label: "AFC", isSignedIn: afcIsSignedIn });
    run.attach(page);
    await run.end(page, "login", true);
    run.begin("home");
    portada = await homeRead;
    // A home page that made no summary call, or got an error for it, ends without the balance it
    // was read for; the read goes on (the balance is reported unavailable, never zero).
    await run.end(page, "home", portada !== null && portada.error === null, portada === null ? "no summary call within the wait" : (portada.error ?? ""));
    run.begin("certificate");
    certificatePdf = await downloadCertificatePdf(page);
    await run.end(page, "certificate", true);
  } catch (err) {
    // Before the window closes, so the failed stage keeps its page.
    await run.failOpenStage(err);
    throw err;
  } finally {
    await context.close().catch(() => undefined);
  }

  // The certificate: kept as the latest copy (the cartola import's base), parsed, sent with the cartolas.
  const certsDir = resolveAfcCertsDir();
  const latest = path.join(certsDir, AFC_CERTIFICATE);
  fs.writeFileSync(latest, certificatePdf);
  const cert = parseAfcCotizacionesCertificate(pdfTextLayout(latest));
  const last = cert.legs[cert.legs.length - 1];
  log(`AFC: certificate — ${cert.legs.length} legs, total ${cert.total_clp} CLP, latest ${last?.period_ym ?? "—"} paid ${last?.pay_ymd ?? "—"}`);
  let failed = false;
  if (opts.expectedPeriod && (last == null || last.period_ym < opts.expectedPeriod)) {
    await run.end(null, "contribution-credited", false, opts.overdue ? "overdue: not credited" : "not credited yet");
    if (opts.overdue) {
      log(`AFC: OVERDUE — the contribution for ${opts.expectedPeriod} is still not credited (certificate ends at ${last?.period_ym ?? "—"})`);
      failed = true;
    } else log(`AFC: the contribution for ${opts.expectedPeriod} is not credited yet (certificate ends at ${last?.period_ym ?? "—"})`);
  }
  run.begin("documents-send");
  const documents = await sendDocuments(cert, now, opts.apply);
  if (documents.wrote) {
    const dated = path.join(certsDir, `${now.toISOString().slice(0, 10)}-cotizaciones.pdf`);
    fs.copyFileSync(latest, dated);
    log(`AFC: rows written — certificate kept as ${path.basename(dated)}`);
  }
  await run.end(null, "documents-send", documents.notSent === null, documents.notSent ?? "");

  run.begin("balance-send");
  const balanceNotSent = await sendBalance(portada, now);
  await run.end(null, "balance-send", balanceNotSent === null, balanceNotSent ?? "");
  return failed || documents.failed || balanceNotSent !== null ? 1 : 0;
}

/** The certificate with every staged cartola. `failed` counts a cartola that could not be read, too. */
async function sendDocuments(cert: AfcCotizacionesCertificate, at: Date, apply: boolean): Promise<{ wrote: boolean; notSent: string | null; failed: boolean }> {
  const { files: cartolaFiles, cartolas, unreadable } = readStagedAfcCartolas();
  log(`AFC: ${cartolas.length} cartola(s) staged${cartolaFiles.length ? ` (${cartolaFiles.join(", ")})` : ""}`);
  for (const u of unreadable) log(`AFC: cartola ${u.file} NOT read — ${u.error}`);
  try {
    const result = await ingestClient().send(unemploymentFundDocumentsKind, unemploymentFundDocumentsPayload(cert, cartolas), afcSource(at), { dryRun: !apply });
    const d = result.details as UnemploymentFundDocumentsApplyDetails;
    for (const line of d.report) log(`  ${line}`);
    const wrote = /inserted (\d+)/.exec(d.report.join("\n"));
    return { wrote: !result.dry_run && wrote !== null && Number(wrote[1]) > 0, notSent: null, failed: unreadable.length > 0 };
  } catch (err) {
    log(`AFC documents FAILED — ${describeIngestFailure(err)}`);
    return { wrote: false, notSent: describeIngestFailure(err), failed: true };
  }
}

/** The stated balance: compared, and the commission it shows booked as provisional. Returns why it was not sent, or null. */
async function sendBalance(portada: Portada | null, at: Date, dryRun = false): Promise<string | null> {
  try {
    const { payload, source } = balanceEnvelope(portada, at);
    const result = await ingestClient().send(unemploymentFundBalanceKind, payload, source, { dryRun });
    const d = result.details as UnemploymentFundBalanceApplyDetails;
    if (d.stated_pesos == null) log(`AFC balance: not available (${portada?.error ?? "no summary"}); app ${d.app_value_clp} CLP`);
    else {
      log(
        `AFC balance: site ${d.stated_pesos} CLP, app ${d.app_value_clp} CLP, difference ${d.difference_clp} (${d.difference_pct ?? 0}%)` +
          `; last credited month ${portada?.fechaUltimaCotizacion?.slice(0, 7) ?? "—"} (ledger ${d.ledger_last_contribution_month ?? "—"})`
      );
    }
    if (d.provisional_fee) log(`AFC commission: ${d.provisional_fee.cuotas} cuotas (${d.provisional_fee.amount_clp} CLP) booked as provisional until the next cartola`);
    for (const v of d.verdicts) {
      if (v.status === "ok") continue;
      log(`AFC ${v.check}: differs by ${v.diff} (read ${v.streak} in a row${v.notified ? ", notified" : ""})`);
    }
    return null;
  } catch (err) {
    log(`AFC balance FAILED — ${describeIngestFailure(err)}`);
    return describeIngestFailure(err);
  }
}

/** Sends what earlier reads kept (`--stored`): the last certificate with the staged cartolas, then the newest stated balance. */
export async function sendStoredAfc(apply: boolean): Promise<number> {
  const certificate = path.join(resolveAfcCertsDir(), AFC_CERTIFICATE);
  const home = newestHome(storedReadings(HOME_READING));
  let failed = false;
  if (fs.existsSync(certificate)) {
    failed = (await sendDocuments(parseAfcCotizacionesCertificate(pdfTextLayout(certificate)), fs.statSync(certificate).mtime, apply)).failed;
  } else log("AFC: no certificate is kept");
  if (home) failed = (await sendBalance(home.portada, home.at, !apply)) !== null || failed;
  else log("AFC: no reading of the home page is kept");
  if (!home && !fs.existsSync(certificate)) reportStepResult({ nothing_to_do: "no AFC certificate or reading is kept" });
  return failed ? 1 : 0;
}
