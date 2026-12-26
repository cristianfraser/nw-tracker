/**
 * Read AFP UNO's mandatory account, in every fund it is in (the nightly, every night):
 *
 *   npm run fetch:afp-uno -w nw-tracker-ingest                          # report only
 *   npm run fetch:afp-uno -w nw-tracker-ingest -- --apply --background  # write (the nightly)
 *   … -- --certificates                                                 # read them regardless
 *   … -- --min-interval=0                                               # a manual run: no 30-min gap
 *   … -- --stored                                                       # what earlier reads kept, no sign-in
 *
 * The home page's balance goes to the server first (`pension_account.balance`). When its cuotas
 * equal the ledger's, the server checks the stated pesos against the app's value and that is
 * the read. When they differ, something moved, and the certificates are read and sent as one
 * `pension_account.certificates`, which says what and writes it: the contributions, and the movements of
 * each fund. The site ignores the fund it is asked for and prints every fund's rows (it did for two funds the
 * account never held, 2026-12-25), so one certificate is read and split by the fund on each row.
 *
 * A fund with no ledger yet is read in full. The site gives the account's whole life, the years at
 * earlier managers included: `numPeriodos: "T"`, and any `strPerDesde`. The rest is read for twelve months.
 *
 * The private site signs in from www.uno.cl (RUT + clave; the page's own invisible reCAPTCHA
 * makes its token — nothing here touches it) and its home page then calls the portal's JSON
 * API for the stated balance (`productos-voluntarios/consulta`) and the recent movements
 * (`afiliado-movimientos/movimientos-portal`, tipoProducto CCO). The two certificates are asked
 * of the same API with the headers the page itself sent: `afiliado-certificado/cotizaciones` and
 * `afiliado-certificado/movimientos-pdf`, each a base64 PDF.
 * The server decides what is new.
 *
 * The home page's two answers are kept as received (`cfraser/afp-uno-readings/`, `account.ts`), before
 * anything reads them; never the headers. `--stored` sends what is kept, oldest first: every day's
 * certificates with that day's account, then the newest account. Certificates from before the answers were
 * kept (2026-12-26) have no account to go with and are left out.
 *
 * The PDFs are kept only when the server wrote rows from them (`cfraser/afp-uno-certs/
 * <issued>-cotizaciones.pdf` / `-movimientos.pdf`, the evidence for those rows); a read with
 * nothing new deletes them — the site issues the same certificates again on request. A
 * certificate that does not parse stays in `afp-uno-certs/incoming/` for a look, until the next
 * run clears it.
 *
 * Only the mandatory account (CCO) is read. Money the site states in another one (APV, cuenta 2, agreed
 * deposits) fails the run, which names it: the app would be missing it.
 *
 * Exit status: non-zero when the read fails or the server reports a problem.
 */
import fs from "node:fs";
import path from "node:path";
import type { APIRequestContext, Page, Response } from "playwright-core";
import {
  pensionAccountBalanceKind,
  pensionAccountCertificatesKind,
  type IngestResult,
  type PensionAccountBalanceApplyDetails,
  type PensionAccountCertificatesApplyDetails,
  type PensionValueCheck,
} from "nw-tracker-contracts";
import { firstPage, launchBrowser } from "../browser.js";
import { runStampNow } from "../capture.js";
import { SiteRun } from "../siteRun.js";
import { loadBankConfig } from "../config.js";
import { readKeychainSecret } from "../keychain.js";
import { log } from "../log.js";
import { AnswerNotKeptError, ensureDir, resolveCfraserDir } from "../paths.js";
import { RawReading, storedReadings } from "../rawReadings.js";
import { assertRunAllowed, minIntervalArg } from "../runGuard.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import {
  ACCOUNT_READING,
  BALANCE_ANSWER,
  balanceEnvelope,
  balancesOf,
  CERTIFICATE_PERIODS,
  certificatesEnvelope,
  homeOf,
  homeSoFar,
  isBalanceAnswer,
  keptCertificates,
  MOVEMENTS_ANSWER,
  movementsOf,
  recentPeriods,
  stampOf,
  storedSends,
  type Home,
} from "./account.js";
import { pdfLayoutText } from "./certificates.js";
import { tryLogin } from "./login.js";
import { gotoOnceMore } from "../navigation.js";
import { noteStepFailure } from "../stepFailure.js";
import { reportStepResult } from "../stepResult.js";
import { redactPath, redactUrl } from "../redactUrl.js";

const BANK = "afp-uno" as const;

// A run the runner kills at its time limit must end at once: Playwright's own SIGTERM handler only
// starts closing the browser and leaves the process alive until the SIGKILL, which skips the exit
// handler that kills Chrome's own process group.
process.on("SIGTERM", () => process.exit(143));
const START_URL = "https://www.uno.cl/";
const PORTAL_API = "https://portal.uno.cl/api";
const LOGIN_RESPONSE = /\/api\/autenticar(?:\?|$)/;
const HOME_WAIT_MS = 90_000;
/**
 * The sign-in answer, from «Enter»: 24–43 s on the nights it came (the site's invisible captcha),
 * so a minute is too tight.
 */
const LOGIN_ANSWER_TIMEOUT_MS = 90_000;
/** The month the AFP system began: a movements certificate from here holds everything. */
const FIRST_PERIOD = "198105";

const apply = process.argv.includes("--apply");
const background = process.argv.includes("--background");
const force = process.argv.includes("--force");
/** The gap since the last attempt (`--min-interval=<minutes>`; a manual run passes 0). */
const minIntervalMinutes = minIntervalArg(process.argv);
/** Read the certificates even when the stated cuotas equal the ledger's. */
const forceCertificates = process.argv.includes("--certificates");

/** The headers of the page's own portal API call: its session, replayed for the certificates and never kept. */
type SessionHeaders = Record<string, string>;

function certsDir(): string {
  return ensureDir(path.join(resolveCfraserDir(), "afp-uno-certs"));
}

function incomingDir(): string {
  return ensureDir(path.join(certsDir(), "incoming"));
}

/** The headers worth replaying: the session's, never the transport's. */
function replayHeaders(all: Record<string, string>): Record<string, string> {
  const drop = new Set(["host", "content-length", "cookie", "connection", "accept-encoding"]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(all)) if (!drop.has(k.toLowerCase()) && !k.startsWith(":")) out[k] = v;
  return out;
}

/** A screenshot and the page's text, for an unattended failure; returns where they went. */
async function saveDiagnostics(page: Page, label: string, extra: readonly string[] = []): Promise<string> {
  const base = path.join(ensureDir(path.join(resolveCfraserDir(), "scraper-diagnostics")), `${label}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  try {
    await page.screenshot({ path: `${base}.png`, fullPage: true });
    const tail = extra.length > 0 ? `\n\n${extra.join("\n")}` : "";
    fs.writeFileSync(`${base}.txt`, `${redactUrl(page.url())}\n\n${await page.evaluate(() => document.body?.innerText ?? "")}${tail}`);
    return `see ${path.relative(resolveCfraserDir(), base)}.png`;
  } catch (err) {
    return `no screenshot: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/**
 * Sign in and wait for the home page's own API calls. One retry, as a person would reload: the
 * site's invisible captcha sometimes rejects the first attempt and passes on a reload.
 */
async function signInAndReadHome(page: Page, rut: string, clave: string, run: SiteRun, reading: RawReading): Promise<{ home: Home; headers: SessionHeaders }> {
  let headers: SessionHeaders | null = null;
  // The file ends with the answers this read is sent with, not with what the page asks for later.
  let done = false;
  // Every portal API answer (time, status, path), kept for the diagnostics of a home page that
  // never delivered what the read needs.
  const apiAnswers: string[] = [];
  const notKept: AnswerNotKeptError[] = [];
  page.on("response", (response) => {
    void (async () => {
      const url = response.url();
      if (url.startsWith(PORTAL_API)) {
        apiAnswers.push(`${new Date().toISOString()} ${response.status()} ${redactPath(url.slice(PORTAL_API.length).split("?")[0]!)}`);
      }
      if (!url.startsWith(PORTAL_API) || response.status() !== 200) return;
      if (url.includes("/afiliado-movimientos/movimientos-portal")) {
        const body = response.request().postDataJSON() as { tipoProducto?: string } | null;
        if (body?.tipoProducto !== "CCO") return;
        // Asked for first: the wait below ends on the answer.
        const sent = replayHeaders(await response.request().allHeaders());
        const answer: unknown = await response.json();
        if (done) return;
        movementsOf(reading.store(MOVEMENTS_ANSWER, {}, answer));
        headers = sent;
      } else if (url.includes("/productos-voluntarios/consulta")) {
        const answer: unknown = await response.json();
        if (!done && isBalanceAnswer(url, answer)) balancesOf(reading.store(BALANCE_ANSWER, {}, answer));
      }
    })().catch((err: unknown) => {
      if (err instanceof AnswerNotKeptError) notKept.push(err);
      log(`AFP UNO: home API response not read — ${err instanceof Error ? err.message : String(err)}`);
    });
  });

  run.begin("login");
  let loginPage: Page = page;
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (attempt === 2) log("AFP UNO: reloading for a second sign-in attempt");
    await gotoOnceMore(page, "AFP UNO", START_URL, { waitUntil: "domcontentloaded" });
    // The clock starts at «Enter», not before the form is filled (the two together passed a minute).
    const submitted: { page?: Page; answer?: Promise<Response> } = {};
    const filled = await tryLogin(page, rut, clave, (p) => {
      submitted.page = p;
      submitted.answer = p.waitForResponse((r) => LOGIN_RESPONSE.test(r.url()), { timeout: LOGIN_ANSWER_TIMEOUT_MS });
      // Settled by the await below; a sign-in that throws first must not leave it unhandled.
      submitted.answer.catch(() => undefined);
    });
    const { page: formPage, answer } = submitted;
    if (formPage) loginPage = formPage;
    if (!filled || !formPage || !answer) {
      throw new Error(`AFP UNO: sign-in form not found on www.uno.cl (${await saveDiagnostics(page, "afp-uno-login")})`);
    }
    const response = await answer.catch(async (err: unknown) => {
      throw new Error(
        `AFP UNO: no sign-in answer ${LOGIN_ANSWER_TIMEOUT_MS / 1000} s after «Enter» (${err instanceof Error ? err.message.split("\n")[0] : String(err)}; ` +
          `${await saveDiagnostics(formPage, "afp-uno-login")})`,
      );
    });
    const body = (await response.json().catch(() => null)) as { codigo?: string; mensaje?: string } | null;
    if (body?.codigo === "0") break;
    const why = body?.mensaje ?? `HTTP ${response.status()}`;
    if (attempt === 2) throw new Error(`AFP UNO: sign-in refused twice — «${why}»`);
    log(`AFP UNO: sign-in refused — «${why}»`);
    await run.end(formPage, `login-attempt-${attempt}`, false, `refused: ${why}`);
  }
  await run.end(loginPage, "login", true);
  run.begin("home");

  const waitForHome = async (): Promise<void> => {
    const deadline = Date.now() + HOME_WAIT_MS;
    while ((!headers || !homeOf(reading)) && notKept.length === 0 && Date.now() < deadline) await page.waitForTimeout(500);
    if (notKept[0]) throw notKept[0];
  };
  await waitForHome();
  const missing = () => (homeSoFar(reading).movements ? "balance" : "movements");
  if (!homeOf(reading)) {
    // The home page can show the balance without the scraper ever seeing its `consulta` answer
    // (2026-11-12 and 11-19; the next night's run passed both times): reload it once, as a person
    // would, and wait again. The listener above stays attached across the reload.
    log(`AFP UNO: the home page's ${missing()} answer did not arrive — reloading the home page once`);
    await run.end(page, "home-first-wait", false, `the ${missing()} answer did not arrive; reloading once`);
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForHome();
  }
  const home = homeOf(reading);
  done = true;
  if (!home || !headers) {
    log(`AFP UNO: ${await saveDiagnostics(page, "afp-uno-home", ["--- portal API answers ---", ...(apiAnswers.length > 0 ? apiAnswers : ["(none)"])])}`);
    throw new Error(`AFP UNO: the home page did not load its ${missing()} within ${HOME_WAIT_MS / 1000} s`);
  }
  await run.end(page, "home", true);
  return { home, headers };
}

async function certificatePdf(api: APIRequestContext, headers: Record<string, string>, endpoint: string, body: object): Promise<Buffer> {
  const res = await api.post(`${PORTAL_API}/afiliado-certificado/${endpoint}`, { headers, data: body, timeout: 90_000 });
  if (!res.ok()) throw new Error(`AFP UNO ${endpoint}: HTTP ${res.status()}`);
  const json = (await res.json()) as { codigo?: string; mensaje?: string; data?: { bytes?: string } };
  if (json.codigo !== "0" || !json.data?.bytes) throw new Error(`AFP UNO ${endpoint}: ${json.mensaje ?? "no certificate"}`);
  const pdf = Buffer.from(json.data.bytes, "base64");
  if (pdf.subarray(0, 5).toString("latin1") !== "%PDF-") throw new Error(`AFP UNO ${endpoint}: the answer is not a PDF`);
  return pdf;
}

function printDetails(d: PensionAccountCertificatesApplyDetails): void {
  for (const f of d.funds) {
    console.log(`  fund ${f.fund} (account ${f.account_id})`);
    for (const r of f.rows) {
      const id = r.movement_id != null ? ` → movement ${r.movement_id}` : "";
      console.log(
        `  ${r.occurred_on ?? "(pending)"}  ${r.period}  ${r.kind.padEnd(22)} ${String(r.pesos).padStart(9)} clp ${r.cuotas.toFixed(2).padStart(7)} cuotas  [${r.state}${id}]${r.detail ? ` ${r.detail}` : ""}`
      );
    }
    if (f.opening) console.log(`  ${f.opening.occurred_on}  held before: ${f.opening.cuotas.toFixed(2)} cuotas, ${f.opening.pesos} clp`);
    if (f.earlier_manager_rows > 0) console.log(`  ${f.earlier_manager_rows} row(s) of before that, left out`);
    console.log(`  balance: stated ${f.balance.stated_cuotas.toFixed(4)} cuotas, ledger after this read ${f.balance.ledger_cuotas_after.toFixed(4)}`);
    if (f.value_check) printValueCheck(f.value_check);
  }
  if (d.applied && apply) console.log(`  → ${d.inserted} row(s) written`);
  for (const p of d.problems) console.log(`  PROBLEM: ${p}`);
}

function printValueCheck(v: PensionValueCheck) {
  console.log(
    v.status === "waiting"
      ? `  value: website ${v.site_pesos} pesos — ${v.detail}`
      : `  value: website ${v.site_pesos} pesos (${v.site_cuotas} × ${v.site_valor_cuota}), app ${v.app_pesos} on ${v.app_day} — ${v.status}${v.status === "mismatch" ? ` (${v.diff_clp})` : ""}`
  );
}

function printBalance(b: PensionAccountBalanceApplyDetails) {
  for (const f of b.funds) {
    console.log(`\nAFP UNO balance, fund ${f.fund}: website ${f.stated_cuotas.toFixed(4)} cuotas, ledger ${f.ledger_cuotas.toFixed(4)}`);
    if (f.value_check) printValueCheck(f.value_check);
  }
}

/** Says which accounts the site states money in and this read leaves out; returns whether there is any. */
function reportOtherAccounts(home: Home): boolean {
  if (home.otherAccounts.length === 0) return false;
  console.log(`  PROBLEM: AFP UNO states money in ${home.otherAccounts.join(", ")}, which the app does not read (only CCO, the mandatory account): it is missing from the app`);
  return true;
}

type SavedPdf = { file: string; keepAs: (issuedOn: string) => string };

async function main(): Promise<number> {
  if (process.argv.includes("--stored")) return sendStored();
  // Config and Keychain first: a setup error is not a run and must not start the guard's clock.
  const config = loadBankConfig(BANK);
  const clave = readKeychainSecret(config.keychain_service, config.loginAccount);
  assertRunAllowed(BANK, minIntervalMinutes, force);

  // A run's certificates are kept or deleted when it ends; anything left here is from a run
  // that failed to parse them, and the certificates of this run supersede it.
  for (const stale of fs.readdirSync(incomingDir())) fs.rmSync(path.join(incomingDir(), stale), { force: true });

  const readAt = new Date();
  // The always-on trace of this read (docs/ingest-diagnostics-plan.md §5.4); a failure names its folder.
  const run = new SiteRun(BANK, runStampNow(), [clave]);
  try {
    const code = await readAndSend(run, config.rut, clave, readAt);
    run.finish(code === 0);
    return code;
  } catch (err) {
    await run.failOpenStage(err);
    run.finish(false, err);
    throw run.describe(err);
  }
}

/** The server's report. A document it holds with other figures (a reading sent again after its parser changed) has none. */
function reportOf<T>(result: IngestResult): T {
  if (result.status === "conflict") throw new Error(`the server refused it: ${result.message ?? "conflict"}`);
  return result.details as T;
}

async function sendBalance(home: Home, at: Date): Promise<PensionAccountBalanceApplyDetails> {
  const { payload, source } = balanceEnvelope(home, at);
  return reportOf(await ingestClient().send(pensionAccountBalanceKind, payload, source));
}

async function sendCertificates({ payload, source }: ReturnType<typeof certificatesEnvelope>): Promise<PensionAccountCertificatesApplyDetails> {
  return reportOf(await ingestClient().send(pensionAccountCertificatesKind, payload, source, { dryRun: !apply }));
}

/** Sends what earlier reads kept (`--stored`): nothing is fetched, moved or deleted. */
async function sendStored(): Promise<number> {
  const { sends, unread } = storedSends([...storedReadings(ACCOUNT_READING)], keptCertificates(certsDir()));
  for (const day of unread) log(`AFP UNO: the certificates of ${day} are left out: no reading of the account is kept from that day`);
  if (sends.length === 0) {
    log("AFP UNO: no reading of the account is kept");
    reportStepResult({ nothing_to_do: "no reading of the account is kept" });
    return 0;
  }
  let failed = false;
  try {
    for (const { at, home, certificates } of sends) {
      log(`AFP UNO: the account as read ${at.toISOString()}${certificates ? `, with the certificates of ${certificates.issuedOn}` : ""}`);
      const balance = await sendBalance(home, at);
      printBalance(balance);
      let problems = balance.problems;
      if (certificates && balance.funds.length > 0) {
        const text = (file: string) => pdfLayoutText(fs.readFileSync(file));
        const details = await sendCertificates(certificatesEnvelope(home, at, { contributions: text(certificates.contributions), movements: text(certificates.movements) }, balance.funds));
        printDetails(details);
        problems = details.problems;
      } else {
        for (const p of problems) console.log(`  PROBLEM: ${p}`);
        if (balance.certificates_needed) log("AFP UNO: the ledger lacks movements no kept certificate has");
      }
      // Of an earlier read, the next one's certificates may settle them.
      failed = problems.length > 0;
    }
  } catch (err) {
    console.log(`AFP UNO: FAILED — ${describeIngestFailure(err)}`);
    return 1;
  }
  const newest = sends.at(-1);
  return (newest && reportOtherAccounts(newest.home)) || failed ? 1 : 0;
}

async function readAndSend(run: SiteRun, rut: string, clave: string, readAt: Date): Promise<number> {
  const context = await launchBrowser({ bank: BANK, headless: false, background });
  run.attachContext(context);
  const saved: SavedPdf[] = [];
  /** Asks for a certificate and keeps it in `incoming/` before anything reads it. */
  const certificateText = async (headers: SessionHeaders, endpoint: string, body: object, name: string): Promise<string> => {
    const pdf = await certificatePdf(context.request, headers, endpoint, { ...body, TipoProducto: "CCO", adjuntoCorreo: false });
    const file = path.join(incomingDir(), `${stampOf(readAt)}-${name}.pdf`);
    fs.writeFileSync(file, pdf);
    saved.push({ file, keepAs: (issuedOn) => `${issuedOn}-${name}.pdf` });
    return pdfLayoutText(fs.readFileSync(file));
  };
  let home: Home;
  let envelope: ReturnType<typeof certificatesEnvelope>;
  try {
    const page = await firstPage(context);
    run.attach(page);
    const read = await signInAndReadHome(page, rut, clave, run, RawReading.live(ACCOUNT_READING, readAt));
    home = read.home;
    log(`AFP UNO: signed in — ${home.funds.map((f) => `${f.saldoCuota} cuotas in fund ${f.tipo}`).join(", ") || "no fund"}, ${home.movements.length} recent movement(s)`);
    // The stated cuotas decide whether the certificates are read: anything that moved cuotas
    // changes them. Equal, the server checks the stated pesos against the app's value instead.
    let balance: PensionAccountBalanceApplyDetails;
    run.begin("balance");
    try {
      balance = await sendBalance(home, readAt);
    } catch (err) {
      console.log(`AFP UNO: FAILED — ${describeIngestFailure(err)}`);
      await run.end(page, "balance", false, `not sent: ${describeIngestFailure(err)}`);
      return 1;
    }
    printBalance(balance);
    await run.end(
      page,
      "balance",
      balance.problems.length === 0,
      balance.problems.length > 0 ? `${balance.problems.length} problem(s)` : balance.certificates_needed ? "certificates needed" : "ledger agrees",
    );
    if (balance.funds.length === 0 || (!balance.certificates_needed && !forceCertificates)) {
      for (const p of balance.problems) console.log(`  PROBLEM: ${p}`);
      return reportOtherAccounts(home) || balance.problems.length > 0 ? 1 : 0;
    }
    log(
      balance.certificates_needed
        ? "AFP UNO: the website's cuotas are not the ledger's — reading the certificates"
        : "AFP UNO: reading the certificates (--certificates)"
    );
    run.begin("certificates");
    const inFull = new Set(balance.funds.filter((f) => f.history === "full").map((f) => f.fund));
    const recent = recentPeriods(readAt);
    const contributions = await certificateText(read.headers, "cotizaciones", { numPeriodos: inFull.size > 0 ? "T" : String(CERTIFICATE_PERIODS) }, "cotizaciones");
    const movements = await certificateText(
      read.headers,
      "movimientos-pdf",
      { TipoFondo: balance.funds[0]!.fund, strPerDesde: inFull.size > 0 ? FIRST_PERIOD : recent.from, strPerHasta: recent.to },
      "movimientos"
    );
    envelope = certificatesEnvelope(home, readAt, { contributions, movements }, balance.funds);
    await run.end(page, "certificates", true);
  } catch (err) {
    // Before the window closes, so the failed stage keeps its page.
    await run.failOpenStage(err);
    throw err;
  } finally {
    await context.close();
  }
  run.begin("certificates-send");
  const dropSaved = () => {
    for (const s of saved) fs.rmSync(s.file, { force: true });
  };
  const { contributions, movements } = envelope.payload;
  log(`AFP UNO: ${contributions.rows.length} contribution(s), ${movements.map((m) => `${m.rows.length} movement(s) in fund ${m.fund}`).join(", ")} on the certificates`);

  let details: PensionAccountCertificatesApplyDetails;
  try {
    details = await sendCertificates(envelope);
  } catch (err) {
    console.log(`AFP UNO: FAILED — ${describeIngestFailure(err)}`);
    dropSaved();
    await run.end(null, "certificates-send", false, `not sent: ${describeIngestFailure(err)}`);
    return 1;
  }
  console.log(`\nAFP UNO ${apply ? "" : "(report only) "}— folios ${contributions.folio} / ${movements[0]!.folio}`);
  printDetails(details);
  await run.end(null, "certificates-send", details.problems.length === 0, details.problems.length > 0 ? `${details.problems.length} problem(s)` : `${details.inserted} row(s) written`);

  if (apply && details.inserted > 0) {
    for (const s of saved) {
      const kept = path.join(certsDir(), s.keepAs(contributions.issued_on));
      fs.renameSync(s.file, kept);
      console.log(`  kept ${path.relative(resolveCfraserDir(), kept)}`);
    }
  } else dropSaved();
  if (!apply) console.log("\nReport only — nothing written.");
  return reportOtherAccounts(home) || details.problems.length > 0 ? 1 : 0;
}

process.exitCode = await main().catch((err: unknown) => {
  log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
  // What the failure is (a timeout, the run guard), for the run report's step (`stepFailure.ts`).
  noteStepFailure(err);
  return 1;
});
