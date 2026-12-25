/**
 * Read AFP UNO's mandatory account, in every fund it is in (the nightly, every night):
 *
 *   npm run fetch:afp-uno -w nw-tracker-ingest                          # report only
 *   npm run fetch:afp-uno -w nw-tracker-ingest -- --apply --background  # write (the nightly)
 *   … -- --certificates                                                 # read them regardless
 *   … -- --min-interval=0                                               # a manual run: no 30-min gap
 *
 * The home page's balance goes to the server first (`pension_account.balance`). When its cuotas
 * equal the ledger's, the server checks the stated pesos against the app's value and that is
 * the read. When they differ, something moved, and the certificates are read and sent as one
 * `pension_account.certificates`, which says what and writes it: the contributions, and the movements of
 * each fund the server names (the stated ones and any its ledger still holds).
 *
 * A fund with no ledger yet is asked for in full. The site gives the account's whole life, the years at
 * earlier managers included: `numPeriodos: "T"`, and any `strPerDesde`. The rest is asked for twelve months.
 *
 * The private site signs in from www.uno.cl (RUT + clave; the page's own invisible reCAPTCHA
 * makes its token — nothing here touches it) and its home page then calls the portal's JSON
 * API for the stated balance (`productos-voluntarios/consulta`) and the recent movements
 * (`afiliado-movimientos/movimientos-portal`, tipoProducto CCO). The two certificates are asked
 * of the same API with the headers the page itself sent: `afiliado-certificado/cotizaciones` and
 * `afiliado-certificado/movimientos-pdf`, each a base64 PDF.
 * The server decides what is new.
 *
 * The PDFs are kept only when the server wrote rows from them (`cfraser/afp-uno-certs/
 * <issued>-cotizaciones.pdf` / `-movimientos-<fund>.pdf`, the evidence for those rows); a read with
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
  type PensionAccountBalanceApplyDetails,
  type PensionAccountBalancePayload,
  type PensionAccountCertificatesApplyDetails,
  type PensionAccountCertificatesPayload,
  type PensionValueCheck,
} from "nw-tracker-contracts";
import { firstPage, launchBrowser } from "../browser.js";
import { runStampNow } from "../capture.js";
import { SiteRun } from "../siteRun.js";
import { loadBankConfig } from "../config.js";
import { parseChileanNumber } from "nw-tracker-contracts";
import { readKeychainSecret } from "../keychain.js";
import { log } from "../log.js";
import { ensureDir, resolveCfraserDir } from "../paths.js";
import { assertRunAllowed, minIntervalArg } from "../runGuard.js";
import { chileWallClock } from "../santander/fetchHistory.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { parseContributionsCertificate, parseMovementsCertificate, pdfLayoutText } from "./certificates.js";
import { tryLogin } from "./login.js";
import { gotoOnceMore } from "../navigation.js";
import { noteStepFailure } from "../stepFailure.js";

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
const CERTIFICATE_PERIODS = 12;
/** The month the AFP system began: a movements certificate from here holds everything. */
const FIRST_PERIOD = "198105";

const apply = process.argv.includes("--apply");
const background = process.argv.includes("--background");
const force = process.argv.includes("--force");
/** The gap since the last attempt (`--min-interval=<minutes>`; a manual run passes 0). */
const minIntervalMinutes = minIntervalArg(process.argv);
/** Read the certificates even when the stated cuotas equal the ledger's. */
const forceCertificates = process.argv.includes("--certificates");

type PortalMovement = {
  periodoCotizacion: string;
  codigoMovimiento: string;
  descripcionMovimiento: string;
  fechaAcreditacion: string;
  valorMilesMovimiento: string;
  valorCuotasMovimiento: string;
};

type ConsultaFund = { saldo: number; saldoCuota: number; tipo: string; valorCuota: number };

type HomeRead = {
  /** Headers of the page's own portal API call — its session, replayed for the certificates. */
  headers: Record<string, string>;
  movements: PortalMovement[];
  /** The mandatory account's funds; empty once it holds none. */
  funds: ConsultaFund[];
  /** Codes of the other accounts the site states money in, filled as the page's answers arrive. */
  otherAccounts: Set<string>;
};

function certsDir(): string {
  return ensureDir(path.join(resolveCfraserDir(), "afp-uno-certs"));
}

function incomingDir(): string {
  return ensureDir(path.join(certsDir(), "incoming"));
}

function yyyymmToPeriod(raw: string): string {
  if (!/^\d{6}$/.test(raw)) throw new Error(`AFP UNO: período "${raw}" is not YYYYMM`);
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

function yyyymmddToIso(raw: string): string {
  if (!/^\d{8}$/.test(raw)) throw new Error(`AFP UNO: date "${raw}" is not YYYYMMDD`);
  return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6)}`;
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
    fs.writeFileSync(`${base}.txt`, `${page.url()}\n\n${await page.evaluate(() => document.body?.innerText ?? "")}${tail}`);
    return `see ${path.relative(resolveCfraserDir(), base)}.png`;
  } catch (err) {
    return `no screenshot: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/**
 * Sign in and wait for the home page's own API calls. One retry, as a person would reload: the
 * site's invisible captcha sometimes rejects the first attempt and passes on a reload.
 */
async function signInAndReadHome(page: Page, rut: string, clave: string, run: SiteRun): Promise<HomeRead> {
  let movements: { list: PortalMovement[]; headers: Record<string, string> } | null = null;
  let funds: ConsultaFund[] | null = null;
  const otherAccounts = new Set<string>();
  // Every portal API answer (time, status, path), kept for the diagnostics of a home page that
  // never delivered what the read needs.
  const apiAnswers: string[] = [];
  page.on("response", (response) => {
    void (async () => {
      const url = response.url();
      if (url.startsWith(PORTAL_API)) {
        apiAnswers.push(`${new Date().toISOString()} ${response.status()} ${url.slice(PORTAL_API.length).split("?")[0]}`);
      }
      if (!url.startsWith(PORTAL_API) || response.status() !== 200) return;
      if (url.includes("/afiliado-movimientos/movimientos-portal")) {
        const body = response.request().postDataJSON() as { tipoProducto?: string } | null;
        if (body?.tipoProducto !== "CCO") return;
        const json = (await response.json()) as { codigo?: string; mensaje?: string; movimientoPortalList?: PortalMovement[] };
        if (json.codigo !== "0") throw new Error(`movimientos-portal: ${json.mensaje ?? "no codigo 0"}`);
        movements = { list: json.movimientoPortalList ?? [], headers: replayHeaders(await response.request().allHeaders()) };
      } else if (url.includes("/productos-voluntarios/consulta")) {
        const json = (await response.json()) as {
          respuestaTraerDetalleSaldos?: { cuentaDetalleSaldo?: { cuenta: string; fondo: ConsultaFund[] }[] };
        };
        const accounts = json.respuestaTraerDetalleSaldos?.cuentaDetalleSaldo ?? [];
        for (const a of accounts) if (a.cuenta !== "CCO" && a.fondo.some((f) => f.saldoCuota > 0)) otherAccounts.add(a.cuenta);
        const cco = accounts.filter((a) => a.cuenta === "CCO");
        // The page also asks about the voluntary products; those answers carry no CCO.
        if (cco.length === 0) return;
        if (cco.length !== 1) throw new Error(`consulta: ${cco.length} CCO accounts, expected one`);
        funds = cco[0]!.fondo;
      }
    })().catch((err: unknown) => log(`AFP UNO: home API response not read — ${err instanceof Error ? err.message : String(err)}`));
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
    while ((!movements || !funds) && Date.now() < deadline) await page.waitForTimeout(500);
  };
  await waitForHome();
  if (!movements || !funds) {
    // The home page can show the balance without the scraper ever seeing its `consulta` answer
    // (2026-11-12 and 11-19; the next night's run passed both times): reload it once, as a person
    // would, and wait again. The listener above stays attached across the reload.
    log(`AFP UNO: the home page's ${!movements ? "movements" : "balance"} answer did not arrive — reloading the home page once`);
    await run.end(page, "home-first-wait", false, `the ${!movements ? "movements" : "balance"} answer did not arrive; reloading once`);
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForHome();
  }
  if (!movements || !funds) {
    log(`AFP UNO: ${await saveDiagnostics(page, "afp-uno-home", ["--- portal API answers ---", ...(apiAnswers.length > 0 ? apiAnswers : ["(none)"])])}`);
    throw new Error(`AFP UNO: the home page did not load its ${!movements ? "movements" : "balance"} within ${HOME_WAIT_MS / 1000} s`);
  }
  await run.end(page, "home", true);
  const m = movements as { list: PortalMovement[]; headers: Record<string, string> };
  return { headers: m.headers, movements: m.list, funds: funds as ConsultaFund[], otherAccounts };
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

function monthsBack(ym: string, months: number): string {
  const [y, m] = [Number(ym.slice(0, 4)), Number(ym.slice(4))];
  const idx = y * 12 + (m - 1) - months;
  return `${Math.floor(idx / 12)}${String((idx % 12) + 1).padStart(2, "0")}`;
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

/** What both kinds state of the account. */
function statedAccount(home: HomeRead, readAt: Date): PensionAccountBalancePayload {
  return {
    manager: "uno",
    product: "mandatory",
    read_at: readAt.toISOString(),
    holdings: home.funds.map((f) => ({ fund: f.tipo, cuotas: f.saldoCuota, valor_cuota: f.valorCuota, pesos: f.saldo })),
    recent_movements: recentMovements(home),
  };
}

function recentMovements(home: HomeRead) {
  return home.movements.map((m) => ({
    credited_on: yyyymmddToIso(m.fechaAcreditacion),
    period: yyyymmToPeriod(m.periodoCotizacion),
    code: m.codigoMovimiento,
    description: m.descripcionMovimiento,
    pesos: parseChileanNumber(m.valorMilesMovimiento),
    cuotas: parseChileanNumber(m.valorCuotasMovimiento),
  }));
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
function reportOtherAccounts(home: HomeRead): boolean {
  if (home.otherAccounts.size === 0) return false;
  console.log(`  PROBLEM: AFP UNO states money in ${[...home.otherAccounts].sort().join(", ")}, which the app does not read (only CCO, the mandatory account): it is missing from the app`);
  return true;
}

type SavedPdf = { file: string; keepAs: (issuedOn: string) => string };

async function main(): Promise<number> {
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

async function readAndSend(run: SiteRun, rut: string, clave: string, readAt: Date): Promise<number> {
  const ym = chileWallClock(readAt).slice(0, 7).replace("-", "");
  const context = await launchBrowser({ bank: BANK, headless: false, background });
  run.attachContext(context);
  const stamp = readAt.toISOString().replace(/[:.]/g, "-");
  const saved: SavedPdf[] = [];
  /** Asks for a certificate and keeps it in `incoming/` before anything reads it. */
  const certificateText = async (home: HomeRead, endpoint: string, body: object, name: string): Promise<string> => {
    const pdf = await certificatePdf(context.request, home.headers, endpoint, { ...body, TipoProducto: "CCO", adjuntoCorreo: false });
    const file = path.join(incomingDir(), `${stamp}-${name}.pdf`);
    fs.writeFileSync(file, pdf);
    saved.push({ file, keepAs: (issuedOn) => `${issuedOn}-${name}.pdf` });
    return pdfLayoutText(pdf);
  };
  let home: HomeRead;
  let contributions: ReturnType<typeof parseContributionsCertificate>;
  const movements: PensionAccountCertificatesPayload["movements"] = [];
  try {
    const page = await firstPage(context);
    run.attach(page);
    home = await signInAndReadHome(page, rut, clave, run);
    log(`AFP UNO: signed in — ${home.funds.map((f) => `${f.saldoCuota} cuotas in fund ${f.tipo}`).join(", ") || "no fund"}, ${home.movements.length} recent movement(s)`);
    // The stated cuotas decide whether the certificates are read: anything that moved cuotas
    // changes them. Equal, the server checks the stated pesos against the app's value instead.
    let balance: PensionAccountBalanceApplyDetails;
    run.begin("balance");
    try {
      const result = await ingestClient().send(pensionAccountBalanceKind, statedAccount(home, readAt), {
        channel: "web_session",
        ref: `afp-uno-balance-${stamp}`,
        fetched_at: readAt.toISOString(),
      });
      balance = result.details as PensionAccountBalanceApplyDetails;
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
    contributions = parseContributionsCertificate(
      await certificateText(home, "cotizaciones", { numPeriodos: inFull.size > 0 ? "T" : String(CERTIFICATE_PERIODS) }, "cotizaciones")
    );
    const funds = new Set(balance.funds.map((f) => f.fund));
    // A fund the account left before its first read is stated nowhere: its contributions name it.
    if (inFull.size === funds.size) {
      for (const { fund } of contributions.rows) {
        if (funds.has(fund)) continue;
        funds.add(fund);
        inFull.add(fund);
      }
    }
    for (const fund of funds) {
      const text = await certificateText(
        home,
        "movimientos-pdf",
        { TipoFondo: fund, strPerDesde: inFull.has(fund) ? FIRST_PERIOD : monthsBack(ym, CERTIFICATE_PERIODS), strPerHasta: ym },
        `movimientos-${fund}`
      );
      movements.push({ fund, ...parseMovementsCertificate(text) });
    }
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
  log(`AFP UNO: ${contributions.rows.length} contribution(s), ${movements.map((m) => `${m.rows.length} movement(s) in fund ${m.fund}`).join(", ")} on the certificates`);

  const payload: PensionAccountCertificatesPayload = pensionAccountCertificatesKind.payload.parse({ ...statedAccount(home, readAt), contributions, movements });

  let details: PensionAccountCertificatesApplyDetails;
  try {
    const result = await ingestClient().send(pensionAccountCertificatesKind, payload, {
      channel: "web_session",
      ref: `afp-uno-${stamp}`,
      fetched_at: readAt.toISOString(),
    }, { dryRun: !apply });
    details = result.details as PensionAccountCertificatesApplyDetails;
  } catch (err) {
    console.log(`AFP UNO: FAILED — ${describeIngestFailure(err)}`);
    dropSaved();
    await run.end(null, "certificates-send", false, `not sent: ${describeIngestFailure(err)}`);
    return 1;
  }
  console.log(`\nAFP UNO ${apply ? "" : "(report only) "}— folios ${[contributions, ...movements].map((c) => c.folio).join(" / ")}`);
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
