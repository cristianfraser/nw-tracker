/**
 * Inbox pipeline for new files dropped under `cfraser/inbox/` (an ingest command). Every step is an ingest command that reads
 * documents and sends them to the server, or a server task it asks for over the API — this
 * process never opens the database.
 *
 * 0. A Fintual certificado dropped in the inbox: install + reconcile, report only
 *    (`import:fintual-cert --from-inbox`).
 * 1. Organize inbox PDFs → credit-card / cartola folders (writes the inbox manifest). The
 *    organizer decrypts and repairs what it files, and files a known document that is no statement
 *    aside; a PDF no rule places stays in the inbox, named, and is a condition of its own
 *    (`inbox-pdf-unplaced`) until it is placed, removed or marked «not a statement»: it fails
 *    nothing. An organizer that dies without its manifest stops the pipeline at once; one that
 *    fails with it fails the step at the end. The cartolas it filed are
 *    recorded pending at once (`recordFiledCartolas`), so a run that stops or skips the cartola
 *    import before it answers never loses them: the next run sends them.
 * 2. Parse credit-card PDFs (per-PDF cache) → merged CSV. A statement whose parsed lines do not
 *    add up to what it prints is withheld from the CSV (its rows on file stay as they are): the
 *    pipeline goes on with the others and the step ends failed, naming it in its problems.
 * 3. Send the parsed statements (`card.statement`, canonical).
 * 4. Checking cartolas (the ones the inbox filed plus the pending ones, or all with
 *    `--checking`: `cartolaSteps.ts`), the daily «ultimos movimientos» xlsx
 * 5. Cuenta vista cartolas (filed plus pending, or all with `--cuenta-vista`), then, once every bank
 *    document of the run is in (a cuenta vista pays cards too), the card-payment receipts and the
 *    server tasks `synthetic_cc_payments_check`, `synthetic_retiros_check` and `cc_payment_mirrors`.
 *    With them, the bank's yearly deposit certificates not sent yet (`import:term-deposit-certificates`).
 * 6. Grocery receipts
 *
 * A step's failure is deferred (`deferStepFailure`): the steps after it run on and the pipeline exits
 * non-zero at the end. Only the organizer dying without its manifest stops it.
 *
 * Usage (repo root):
 *   npm run import:cfraser-inbox
 *   npm run import:cfraser-inbox -- --dry-run
 *   npm run import:cfraser-inbox -- --checking          # full checking cartola import
 *   npm run import:cfraser-inbox -- --cuenta-vista      # full cuenta vista import
 *   npm run import:cfraser-inbox -- --skip-organize
 *   npm run import:cfraser-inbox -- --skip-checking-pdf
 *
 * `--skip-checking`, `--skip-cuenta-vista` disable those steps. Market data is not this
 * pipeline's: the server's own scheduler syncs what is stale (the old `--sync` flag is gone).
 *
 * Each step is its `ingest/package.json` script run directly (`/bin/sh -c` of the script's command
 * in `ingest/`, both `node_modules/.bin` on the PATH, as the runner runs a step), not through
 * `npm run`, which cost up to a second per step. A step whose input is absent — no certificado CSV,
 * no PDF in the inbox, no xlsx, no staged receipt, no grocery receipt pending — is not started: the
 * pipeline prints what the command would have said and reports what it would have reported.
 */
import { isPdfFileName } from "nw-tracker-contracts/formats/pdfFileName";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { IngestTaskName } from "nw-tracker-contracts";
import { chileDayOf } from "nw-tracker-contracts/formats/dates";
import { findFintualCertificadoInboxCsv } from "../fintual/certificadoInbox.js";
import { listGroceryReceiptInboxFiles } from "../grocery/inbox.js";
import { defaultStagingRoots, hasPendingGroceryReceipts } from "../grocery/stagedReceipts.js";
import { resolveCfraserDir, resolveInboxDir, resolveRepoRoot } from "../paths.js";
import { readIngestScripts, stepCommandLine } from "../runner/steps.js";
import { depositCertificatesToSend } from "../termDeposits/santanderCertificate.js";
import { stagedCheckingMovementFiles } from "../santander/checkingMovements.js";
import { listStagedReceiptFiles } from "../santander/paymentReceipts.js";
import { reportWaitingReceipts } from "../santander/sendPaymentReceipts.js";
import { loadRootDotenv } from "../rootDotenv.js";
import { takeInboxPayslips } from "../payroll/payslipIntake.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportKeyedNotices, reportStepResult } from "../stepResult.js";
import { parseReconciliationPath, withheldStatementProblems } from "../cards/parseReconciliation.js";
import {
  basenamesFromCfraserOrganizePaths,
  emptyCfraserOrganizeManifest,
  errorsBeyondUnplaced,
  loadCfraserOrganizeManifest,
  resolveCfraserOrganizeManifestPath,
  unplacedPdfNotices,
} from "./organizeManifest.js";
import { checkingCartolaStep, cuentaVistaCartolaStep, deferStepFailure, foreignCheckingCartolaStep, inboxHoldsPdf, organizeStepOutcome, type IngestScriptStep } from "./cartolaSteps.js";
import { readPendingCartolas, recordFiledCartolas } from "../santander/cartolaPending.js";

const INGEST_DIR = path.join(resolveRepoRoot(), "ingest");
const SCRIPTS = readIngestScripts(INGEST_DIR);
const BIN_PATH = [path.join(INGEST_DIR, "node_modules", ".bin"), path.join(INGEST_DIR, "..", "node_modules", ".bin"), ...(process.env.PATH ? [process.env.PATH] : [])].join(path.delimiter);

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

/** Whether a folder holds a PDF at any depth (a missing folder holds none). */
function holdsPdf(dir: string): boolean {
  return fs.existsSync(dir) && fs.readdirSync(dir, { recursive: true }).some((name) => isPdfFileName(String(name)));
}

function argValue(name: string): string | undefined {
  const eq = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(eq));
  if (hit) return hit.slice(eq.length);
  const idx = process.argv.indexOf(`--${name}`);
  const next = idx >= 0 ? process.argv[idx + 1] : undefined;
  return next && !next.startsWith("--") ? next : undefined;
}

/** Run an `ingest/package.json` script as a step: what `npm run <script> -w nw-tracker-ingest -- <args>` ran, without npm. */
function runStep(label: string, step: IngestScriptStep): number {
  console.log(`\n=== ${label} ===`);
  const r = spawnSync("/bin/sh", ["-c", stepCommandLine(SCRIPTS, step)], {
    cwd: INGEST_DIR,
    stdio: "inherit",
    env: { ...process.env, PATH: BIN_PATH },
  });
  if (r.error) {
    console.error(r.error.message);
    return 1;
  }
  return r.status ?? 1;
}

/** A server task as a step: its report, and 1 when it fails or the server cannot be reached. */
async function runTaskStep(label: string, task: IngestTaskName, dryRun: boolean): Promise<number> {
  console.log(`\n=== ${label} ===`);
  try {
    const result = await ingestClient().runTask(task, { dry_run: dryRun });
    for (const line of result.report) (result.ok ? console.log : console.error)(line);
    return result.ok ? 0 : 1;
  } catch (err) {
    console.error(`FAILED — ${describeIngestFailure(err)}`);
    return 1;
  }
}

async function main(): Promise<void> {
  loadRootDotenv();
  const dryRun = hasFlag("dry-run");
  const skipOrganize = hasFlag("skip-organize");
  const skipParse = hasFlag("skip-parse");
  const skipCcImport = hasFlag("skip-cc-import");
  const skipCheckingPdf = hasFlag("skip-checking-pdf");
  const skipFintualCert = hasFlag("skip-fintual-cert");

  const forceChecking = hasFlag("checking");
  const forceCuentaVista = hasFlag("cuenta-vista");

  // A failure that does not stop the steps below: reported at the end.
  let deferredFailureCode = 0;

  if (!skipFintualCert) {
    // A certificado dropped in the inbox is installed and reconciled against the cert accounts,
    // report only (ingest: `import:fintual-cert --from-inbox`; nothing to do without one). Run
    // `npm run import:fintual-cert -- --apply` to add the rows it reports missing.
    const label = "Fintual certificado de transacciones (install + reconcile, report only)";
    if (findFintualCertificadoInboxCsv() == null) {
      console.log(`\n=== ${label} ===\nNo certificado CSV in cfraser/inbox/.`);
    } else {
      const args = ["--from-inbox"];
      if (dryRun) args.push("--dry-run");
      const code = runStep(label, { script: "import:fintual-cert", args });
      deferredFailureCode = deferStepFailure(deferredFailureCode, code);
    }
  } else {
    console.log("\n=== Fintual certificado CSV (skipped) ===");
  }

  const filedAt = new Date().toISOString();

  if (!skipOrganize && !dryRun && inboxHoldsPdf(resolveInboxDir())) {
    // Before the organizer, which knows bank papers only: what is no payslip stays for it.
    console.log("\n=== Payslips dropped in cfraser/inbox ===");
    try {
      const taken = await takeInboxPayslips(resolveInboxDir(), ingestClient());
      for (const t of taken) console.log(`  ${t.file}: ${t.status === "review" ? "waits for you on the income page" : t.status}`);
      if (taken.length === 0) console.log("None.");
    } catch (err) {
      console.error(`FAILED — ${describeIngestFailure(err)}`);
      deferredFailureCode = deferStepFailure(deferredFailureCode, 1);
    }
  }

  let organizeManifest = emptyCfraserOrganizeManifest();
  if (!skipOrganize) {
    const manifestPath = resolveCfraserOrganizeManifestPath();
    // A run that dies before writing its manifest must not leave the last run's lists to be read again.
    fs.rmSync(manifestPath, { force: true });
    const organizeLabel = "Organize PDFs (cfraser/inbox → statements/)";
    let code = 0;
    let manifestWritten = true;
    if (!inboxHoldsPdf(resolveInboxDir())) {
      // Nothing for the organizer to read: what it would have filed is the empty manifest.
      console.log(`\n=== ${organizeLabel} ===\nNo PDF in cfraser/inbox/.`);
    } else {
      const organizeArgs = [`--manifest=${manifestPath}`];
      if (dryRun) organizeArgs.push("--dry-run");
      code = runStep(organizeLabel, { script: "organize:inbox", args: organizeArgs });
      manifestWritten = fs.existsSync(manifestPath);
      organizeManifest = loadCfraserOrganizeManifest(manifestPath);
    }
    // The cartolas it filed have left the inbox: pending until their import answers for them,
    // recorded before anything below can stop the run.
    if (!dryRun) {
      recordFiledCartolas("checking", basenamesFromCfraserOrganizePaths(organizeManifest.checking_pdfs), filedAt);
      recordFiledCartolas("foreign-checking", basenamesFromCfraserOrganizePaths(organizeManifest.foreign_checking_pdfs), filedAt);
      recordFiledCartolas("cuenta-vista", basenamesFromCfraserOrganizePaths(organizeManifest.cuenta_vista_pdfs), filedAt);
    }
    const outcome = organizeStepOutcome(code, manifestWritten);
    if (outcome === "exit") process.exit(code);
    // Each PDF still unplaced is a condition of its own, keyed by its bytes; one that was placed,
    // recognised, removed or marked «not a statement» since is no longer listed, which ends its
    // condition. It stays in the inbox and is judged again on every run, and fails nothing.
    // A dry run decrypts nothing, so it judges nothing.
    for (const u of organizeManifest.unplaced) console.error(`# UNPLACED: ${u.file}: ${u.reason}`);
    if (!dryRun) reportKeyedNotices("inbox-pdf-unplaced", unplacedPdfNotices(organizeManifest));
    // An organizer error that is no file left in the inbox fails the step, at the end.
    if (outcome === "defer") {
      const problems = errorsBeyondUnplaced(organizeManifest);
      for (const p of problems) console.error(`# ORGANIZE FAILED: ${p}`);
      reportStepResult({ problems });
      deferredFailureCode = deferStepFailure(deferredFailureCode, code);
    }
  } else {
    console.log("\n=== Organize PDFs (skipped) ===");
  }

  // Without a card statement on file there is nothing to parse or import; statements the parser
  // could not go through are not imported, and hold back no cartola.
  let importCards = !skipCcImport;
  if (!skipParse && !holdsPdf(path.join(resolveCfraserDir(), "credit-card-statements"))) {
    console.log("\n=== Parse credit-card PDFs ===\nNo card statement on file.");
    importCards = argValue("csv") != null && importCards;
  } else if (!skipParse) {
    const code = runStep("Parse credit-card PDFs", { script: "parse:cc-pdfs", args: [] });
    if (code !== 0) {
      console.error(
        "Parse failed or left PDFs with 0 rows (see # WARN zero_rows in output). Fix parser or PDF, then retry."
      );
      deferredFailureCode = deferStepFailure(deferredFailureCode, code);
      importCards = false;
    }
    // A statement that does not reconcile fails only itself: the others import below, and the
    // step fails at the end with the withheld ones as its problems.
    const withheld = code === 0 ? withheldStatementProblems(parseReconciliationPath()) : [];
    if (withheld.length > 0) {
      for (const p of withheld) console.error(`# WITHHELD: ${p}`);
      reportStepResult({ problems: withheld });
      deferredFailureCode = 1;
    }
  } else {
    console.log("\n=== Parse credit-card PDFs (skipped) ===");
  }

  if (importCards) {
    // Ingest sends the parsed statements (`card.statement`, canonical) and the server imports the
    // ones whose rows changed.
    const importArgs: string[] = [];
    if (dryRun) importArgs.push("--dry-run");
    const csv = argValue("csv");
    // npm ran the script in ingest/, as this does: a relative --csv was read from there.
    if (csv) importArgs.push(`--csv=${csv}`);
    const code = runStep("Import parsed credit-card statements (ingest)", { script: "import:cc-statements", args: importArgs });
    deferredFailureCode = deferStepFailure(deferredFailureCode, code);
    // The import took this run's parses: they are accepted, and a later parser version keeps
    // them (python/cc_parse_acceptance.py). Only for the parse this run made, really imported.
    if (code === 0 && !dryRun && !skipParse && !csv) {
      const accepted = runStep("Accept the imported statement parses", { script: "accept:cc-parses", args: [] });
      deferredFailureCode = deferStepFailure(deferredFailureCode, accepted);
    }
  } else {
    console.log("\n=== Import parsed credit-card CSV (skipped) ===");
  }

  // A cartola step that fails (a refused or unreadable cartola, the server down) is reported at
  // the end: the steps below still run (`deferStepFailure`). Refused and unreadable cartolas stay
  // pending and are sent again on every run (`santander/cartolaPending.ts`).
  const inboxCheckingPdfs = basenamesFromCfraserOrganizePaths(organizeManifest.checking_pdfs);
  const checkingStep = hasFlag("skip-checking")
    ? null
    : checkingCartolaStep({
        force: forceChecking,
        skipCheckingPdf,
        skipPdfParse: hasFlag("skip-checking-pdf-parse"),
        dryRun,
        pdfFiled: inboxCheckingPdfs,
        pending: readPendingCartolas("checking").map((p) => p.document),
      });
  if (checkingStep) {
    if (forceChecking) console.log("\n  (--checking: full xlsx + pdf scan, every month on file cross-checked)");
    const code = runStep("Import checking cartolas", checkingStep);
    deferredFailureCode = deferStepFailure(deferredFailureCode, code);
  } else {
    console.log("\n=== Import checking cartolas (skipped; pass --checking or drop cartola in inbox) ===");
  }

  // The foreign-currency cuenta corriente's cartolas. One no evidence settles yet (its currency, the
  // year of its rows) stays pending and is sent again on every run.
  const foreignStep = hasFlag("skip-checking")
    ? null
    : foreignCheckingCartolaStep({
        force: forceChecking,
        skipPdfParse: hasFlag("skip-checking-pdf-parse"),
        dryRun,
        pdfFiled: basenamesFromCfraserOrganizePaths(organizeManifest.foreign_checking_pdfs),
        pending: readPendingCartolas("foreign-checking").map((p) => p.document),
      });
  if (foreignStep) {
    const code = runStep("Import foreign-currency checking cartolas", foreignStep);
    deferredFailureCode = deferStepFailure(deferredFailureCode, code);
  } else {
    console.log("\n=== Import foreign-currency checking cartolas (skipped; pass --checking or drop cartola in inbox) ===");
  }

  // Daily checking «últimos movimientos» xlsx from the web session (fetchCheckingMovements):
  // ingest decodes it and sends the rows to the server (`bank_account.movements`). Rows dated
  // after today are real: Santander's bank day ends at 14:00, so wires after the cutoff post on
  // the next workday — the monthly cartola carries the same posting date, so the incremental row
  // dedupes against it.
  if (!hasFlag("skip-checking")) {
    const label = "Checking ultimos movimientos xlsx (ingest)";
    if (stagedCheckingMovementFiles().length === 0) {
      console.log(`\n=== ${label} ===\n=== Checking ultimos movimientos xlsx (none in inbox) ===`);
    } else {
      const code = runStep(label, { script: "import:checking-movements", args: dryRun ? ["--dry-run"] : [] });
      deferredFailureCode = deferStepFailure(deferredFailureCode, code);
    }
  }

  const inboxVistaPdfs = basenamesFromCfraserOrganizePaths(organizeManifest.cuenta_vista_pdfs);
  const vistaStep = hasFlag("skip-cuenta-vista")
    ? null
    : cuentaVistaCartolaStep({
        force: forceCuentaVista,
        skipPdfParse: hasFlag("skip-cuenta-vista-pdf-parse"),
        dryRun,
        pdfFiled: inboxVistaPdfs,
        pending: readPendingCartolas("cuenta-vista").map((p) => p.document),
      });
  if (vistaStep) {
    if (forceCuentaVista) console.log("\n  (--cuenta-vista: full pdf scan, every month on file cross-checked)");
    const code = runStep("Import cuenta vista cartolas (pdf)", vistaStep);
    deferredFailureCode = deferStepFailure(deferredFailureCode, code);
  } else {
    console.log(
      "\n=== Import cuenta vista cartolas (skipped; pass --cuenta-vista or drop CM cartola in inbox) ==="
    );
  }

  // The bank's yearly deposit certificates, after the cartolas: a checking credit dates a payout.
  // Refused or unreadable ones are sent again on every run.
  if (depositCertificatesToSend().length > 0) {
    const code = runStep("Import term deposit certificates", { script: "import:term-deposit-certificates", args: dryRun ? ["--dry-run"] : [] });
    deferredFailureCode = deferStepFailure(deferredFailureCode, code);
  } else if (!dryRun) {
    // A pending one that was deleted leaves nothing to send, and its notice ends.
    reportKeyedNotices("deposit-certificate-pending", []);
  }

  // Santander CC payment receipts (staged by fetch:santander-docs): ingest sends each one
  // (`card.payment_receipt`) and the server re-dates the checking debit from the bank's
  // next-workday posting date to the real payment date, or synthesizes the payment when the bank's
  // documents do not reach it yet. Runs AFTER every bank document of the run, so its debit is re-dated
  // the same night.
  // Then the server's alarm for synthesized payments missing from the bank's documents — on every
  // run, not only when a receipt is staged.
  if (!hasFlag("skip-checking")) {
    const label = `CC payments from Santander receipts (ingest)${dryRun ? " (dry run)" : ""}`;
    if (listStagedReceiptFiles().length === 0) {
      // What the command reports when nothing is staged.
      console.log(`\n=== ${label} ===\nNo staged Santander payment receipts.`);
      reportStepResult({ nothing_to_do: "no staged receipts" });
      if (!dryRun) reportWaitingReceipts({ waiting: [], withoutAccount: [] }, chileDayOf(new Date()));
    } else {
      const receipts = runStep(label, { script: "import:santander-receipts", args: dryRun ? ["--dry-run"] : [] });
      deferredFailureCode = deferStepFailure(deferredFailureCode, receipts);
    }
    const overdue = await runTaskStep("Synthesized card payments without a bank listing", "synthetic_cc_payments_check", false);
    deferredFailureCode = deferStepFailure(deferredFailureCode, overdue);
  }
  // On every run, whatever it imported: the broker mail import says it too, but is skipped with no new mail.
  if (!hasFlag("skip-checking") || vistaStep) {
    const retiros = await runTaskStep(`Retiros from mail without a bank listing${dryRun ? " (dry run)" : ""}`, "synthetic_retiros_check", dryRun);
    deferredFailureCode = deferStepFailure(deferredFailureCode, retiros);
  }

  // Checking↔CC payment mirrors: convert unblocked pairs into pago_tarjeta
  // transfers dated at the card's credit date. Runs after the receipts step so a re-dated
  // debit converts as a same-day pair in the same night. A receipt that failed holds no pair back:
  // the full sources poll converts whatever this step did, and a mail-only install has no other pass.
  if (!hasFlag("skip-checking")) {
    const code = await runTaskStep(`Convert CC payment mirrors${dryRun ? " (dry run)" : ""}`, "cc_payment_mirrors", dryRun);
    deferredFailureCode = deferStepFailure(deferredFailureCode, code);
  }

  // Grocery receipts (ingest: photo inbox → staged → OCR/parse → `store.receipt`): the Lider
  // «Boleta Digital» PDFs staged by fetch:lider-boletas plus the generic cfraser/grocery-receipts/
  // root. Incremental: the command stops at once when no photo waits in the inbox and every
  // staged receipt carries a current import stamp, so it runs on every pass.
  const groceryLabel = `Import grocery receipts${dryRun ? " (dry run)" : ""}`;
  if (listGroceryReceiptInboxFiles().length === 0 && !hasPendingGroceryReceipts(defaultStagingRoots())) {
    // The command's own early stop (`importReceiptsMain.ts`), without starting it.
    console.log(`\n=== ${groceryLabel} ===\nGrocery receipts: nothing pending.`);
  } else {
    const code = runStep(groceryLabel, { script: "import:grocery-receipts", args: dryRun ? ["--dry-run"] : [] });
    // A receipt that will not parse fails only itself (a notice the first run it fails; the app's
    // receipt photos list shows it). A step that fails anyway (the machine cannot read receipts, a
    // refused send) is not a reason to hold back the steps below — the pipeline still exits
    // non-zero at the end. (A new store is not a failure: the receipt is flagged and pairs with the
    // card's own line.)
    deferredFailureCode = deferStepFailure(deferredFailureCode, code);
  }

  console.log("\n=== import:cfraser-inbox done ===");
  if (deferredFailureCode !== 0) process.exit(deferredFailureCode);
}

await main();
