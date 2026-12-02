/**
 * Inbox pipeline for new files dropped under `cfraser/inbox/` (an ingest command). Every step is an ingest command that reads
 * documents and sends them to the server, or a server task it asks for over the API — this
 * process never opens the database.
 *
 * 0. A Fintual certificado dropped in the inbox: install + reconcile, report only
 *    (`import:fintual-cert --from-inbox`).
 * 1. Organize inbox PDFs → credit-card / cartola folders (writes the inbox manifest). The
 *    organizer decrypts and repairs what it files; a PDF no rule places stays in the inbox and is a
 *    problem of the step, named: the pipeline goes on with what was filed and exits non-zero at the
 *    end (an organizer that dies without its manifest stops it at once). The cartolas it filed are
 *    recorded pending at once (`recordFiledCartolas`), so a run that stops or skips the cartola
 *    import before it answers never loses them: the next run sends them.
 * 2. Organize checking cartola `.xlsx` from the inbox → `excels/cuenta corriente/` (a workbook it
 *    cannot file is deferred like step 1's; the ones filed are pending at once)
 * 3. Parse credit-card PDFs (per-PDF cache) → merged CSV. A statement whose parsed lines do not
 *    add up to what it prints is withheld from the CSV (its rows on file stay as they are): the
 *    pipeline goes on with the others and the step ends failed, naming it in its problems.
 * 4. Send the parsed statements (`card.statement`, canonical)
 * 5. Checking cartolas (the ones the inbox filed plus the pending ones, or all with
 *    `--checking`: `cartolaSteps.ts`), the daily «ultimos movimientos» xlsx, the card-payment
 *    receipts, then the server tasks `synthetic_cc_payments_check` and `cc_payment_mirrors`
 * 6. Cuenta vista cartolas (filed plus pending, or all with `--cuenta-vista`)
 *    A cartola step's failure is deferred: the pipeline runs on and exits non-zero at the end.
 * 7. Grocery receipts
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
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IngestTaskName } from "nw-tracker-contracts";
import { resolveRepoRoot } from "../paths.js";
import { loadRootDotenv } from "../rootDotenv.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { parseReconciliationPath, withheldStatementProblems } from "../cards/parseReconciliation.js";
import {
  basenamesFromCfraserOrganizePaths,
  emptyCfraserOrganizeManifest,
  loadCfraserOrganizeManifest,
  resolveCfraserOrganizeManifestPath,
} from "./organizeManifest.js";
import { checkingCartolaStepArgs, cuentaVistaCartolaStepArgs, deferStepFailure, organizeStepOutcome } from "./cartolaSteps.js";
import { readPendingCartolas, recordFiledCartolas } from "../santander/cartolaPending.js";

const REPO_ROOT = resolveRepoRoot();

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function argValue(name: string): string | undefined {
  const eq = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(eq));
  if (hit) return hit.slice(eq.length);
  const idx = process.argv.indexOf(`--${name}`);
  const next = idx >= 0 ? process.argv[idx + 1] : undefined;
  return next && !next.startsWith("--") ? next : undefined;
}

function runStep(label: string, cmd: string, args: string[], env?: NodeJS.ProcessEnv): number {
  console.log(`\n=== ${label} ===`);
  const r = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    stdio: "inherit",
    env: { ...process.env, ...env },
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

  if (!skipFintualCert) {
    // A certificado dropped in the inbox is installed and reconciled against the cert accounts,
    // report only (ingest: `import:fintual-cert --from-inbox`; nothing to do without one). Run
    // `npm run import:fintual-cert -- --apply` to add the rows it reports missing.
    const args = ["run", "import:fintual-cert", "-w", "nw-tracker-ingest", "--", "--from-inbox"];
    if (dryRun) args.push("--dry-run");
    const code = runStep("Fintual certificado de transacciones (install + reconcile, report only)", "npm", args);
    if (code !== 0) process.exit(code);
  } else {
    console.log("\n=== Fintual certificado CSV (skipped) ===");
  }

  // A failure that does not stop the steps below: reported at the end.
  let deferredFailureCode = 0;
  const filedAt = new Date().toISOString();

  let organizeManifest = emptyCfraserOrganizeManifest();
  if (!skipOrganize) {
    const manifestPath = resolveCfraserOrganizeManifestPath();
    // A run that dies before writing its manifest must not leave the last run's lists to be read again.
    fs.rmSync(manifestPath, { force: true });
    const organizeArgs = ["run", "organize:inbox", "-w", "nw-tracker-ingest", "--", `--manifest=${manifestPath}`];
    if (dryRun) organizeArgs.push("--dry-run");
    const code = runStep("Organize PDFs (cfraser/inbox → statements/)", "npm", organizeArgs);
    const manifestWritten = fs.existsSync(manifestPath);
    organizeManifest = loadCfraserOrganizeManifest(manifestPath);
    // The cartolas it filed have left the inbox: pending until their import answers for them,
    // recorded before anything below can stop the run.
    if (!dryRun) {
      recordFiledCartolas("checking", basenamesFromCfraserOrganizePaths(organizeManifest.checking_pdfs), filedAt);
      recordFiledCartolas("cuenta-vista", basenamesFromCfraserOrganizePaths(organizeManifest.cuenta_vista_pdfs), filedAt);
    }
    const outcome = organizeStepOutcome(code, manifestWritten, organizeManifest.errors);
    if (outcome === "exit") process.exit(code);
    // Every PDF the organizer left unplaced is a problem of this step, named in the run message; it
    // stays in the inbox and fails the step on every run, but blocks no other document.
    if (outcome === "defer") {
      for (const p of organizeManifest.errors) console.error(`# UNPLACED: ${p}`);
      reportStepResult({ problems: organizeManifest.errors });
      deferredFailureCode = deferStepFailure(deferredFailureCode, code !== 0 ? code : 1);
    }
  } else {
    console.log("\n=== Organize PDFs (skipped) ===");
  }

  let xlsxMoved: { from: string; to: string }[] = [];
  if (!skipOrganize) {
    const xlsxManifest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nw-inbox-")), "checking-xlsx.json");
    const args = ["run", "organize:checking-cartola-xlsx", "-w", "nw-tracker-ingest", "--", `--manifest=${xlsxManifest}`];
    if (dryRun) args.push("--dry-run");
    const code = runStep("Organize checking cartola xlsx (inbox → excels/)", "npm", args);
    // Like the PDF organizer: a workbook it could not file is a problem of the step and stays in
    // the inbox; what it filed goes on (and is pending at once). No manifest = it died: stop.
    if (!fs.existsSync(xlsxManifest)) process.exit(code !== 0 ? code : 1);
    const xlsx = JSON.parse(fs.readFileSync(xlsxManifest, "utf8")) as {
      moved: { from: string; to: string }[];
      errors: { file: string; error: string }[];
    };
    xlsxMoved = xlsx.moved;
    if (!dryRun) recordFiledCartolas("checking", xlsxMoved.map((m) => path.basename(m.to)), filedAt);
    const xlsxErrors = xlsx.errors.map((e) => `${e.file}: ${e.error}`);
    const xlsxOutcome = organizeStepOutcome(code, true, xlsxErrors);
    if (xlsxOutcome === "exit") process.exit(code);
    if (xlsxOutcome === "defer") {
      reportStepResult({ problems: xlsxErrors });
      deferredFailureCode = deferStepFailure(deferredFailureCode, code !== 0 ? code : 1);
    }
  }

  if (!skipParse) {
    const code = runStep("Parse credit-card PDFs", "npm", ["run", "parse:cc-pdfs", "-w", "nw-tracker-ingest"]);
    if (code !== 0) {
      console.error(
        "Parse failed or left PDFs with 0 rows (see # WARN zero_rows in output). Fix parser or PDF, then retry."
      );
      process.exit(code);
    }
    // A statement that does not reconcile fails only itself: the others import below, and the
    // step fails at the end with the withheld ones as its problems.
    const withheld = withheldStatementProblems(parseReconciliationPath());
    if (withheld.length > 0) {
      for (const p of withheld) console.error(`# WITHHELD: ${p}`);
      reportStepResult({ problems: withheld });
      deferredFailureCode = 1;
    }
  } else {
    console.log("\n=== Parse credit-card PDFs (skipped) ===");
  }

  if (!skipCcImport) {
    // Ingest sends the parsed statements (`card.statement`, canonical) and the server imports the
    // ones whose rows changed.
    const importArgs = ["run", "import:cc-statements", "-w", "nw-tracker-ingest", "--"];
    if (dryRun) importArgs.push("--dry-run");
    const csv = argValue("csv");
    if (csv) importArgs.push(`--csv=${csv}`);
    const code = runStep("Import parsed credit-card statements (ingest)", "npm", importArgs);
    if (code !== 0) process.exit(code);
    // The import took this run's parses: they are accepted, and a later parser version keeps
    // them (python/cc_parse_acceptance.py). Only for the parse this run made, really imported.
    if (!dryRun && !skipParse && !csv) {
      const accepted = runStep("Accept the imported statement parses", "npm", ["run", "accept:cc-parses", "-w", "nw-tracker-ingest"]);
      if (accepted !== 0) process.exit(accepted);
    }
  } else {
    console.log("\n=== Import parsed credit-card CSV (skipped) ===");
  }

  // A cartola step that fails (a refused or unreadable cartola, the server down) is reported at
  // the end: the steps below still run (`deferStepFailure`). Refused and unreadable cartolas stay
  // pending and are sent again on every run (`santander/cartolaPending.ts`).
  const inboxCheckingPdfs = basenamesFromCfraserOrganizePaths(organizeManifest.checking_pdfs);
  const checkingArgs = hasFlag("skip-checking")
    ? null
    : checkingCartolaStepArgs({
        force: forceChecking,
        skipCheckingPdf,
        skipPdfParse: hasFlag("skip-checking-pdf-parse"),
        dryRun,
        xlsxFiled: xlsxMoved.map((m) => path.basename(m.to)),
        pdfFiled: inboxCheckingPdfs,
        pending: readPendingCartolas("checking").map((p) => p.document),
      });
  if (checkingArgs) {
    if (forceChecking) console.log("\n  (--checking: full xlsx + pdf scan, every month on file cross-checked)");
    const code = runStep("Import checking cartolas", "npm", checkingArgs);
    deferredFailureCode = deferStepFailure(deferredFailureCode, code);
  } else {
    console.log("\n=== Import checking cartolas (skipped; pass --checking or drop cartola in inbox) ===");
  }

  // Daily checking «últimos movimientos» xlsx from the web session (fetchCheckingMovements):
  // ingest decodes it and sends the rows to the server (`bank_account.movements`). Rows dated
  // after today are real: Santander's bank day ends at 14:00, so wires after the cutoff post on
  // the next workday — the monthly cartola carries the same posting date, so the incremental row
  // dedupes against it.
  if (!hasFlag("skip-checking")) {
    const code = runStep("Checking ultimos movimientos xlsx (ingest)", "npm", [
      "run",
      "import:checking-movements",
      "-w",
      "nw-tracker-ingest",
      ...(dryRun ? ["--", "--dry-run"] : []),
    ]);
    if (code !== 0) process.exit(code);
  }

  // Santander CC payment receipts (staged by fetch:santander-docs): ingest sends each one
  // (`card.payment_receipt`) and the server re-dates the checking debit from the bank's
  // next-workday posting date to the real payment date, or synthesizes the payment when no feed
  // has listed it yet. Runs AFTER the xlsx import so a same-run debit is re-dated the same night.
  // Then the server's alarm for synthesized payments no bank feed ever listed — on every run,
  // not only when a receipt is staged.
  if (!hasFlag("skip-checking")) {
    const receipts = runStep(`CC payments from Santander receipts (ingest)${dryRun ? " (dry run)" : ""}`, "npm", [
      "run",
      "import:santander-receipts",
      "-w",
      "nw-tracker-ingest",
      ...(dryRun ? ["--", "--dry-run"] : []),
    ]);
    if (receipts !== 0) process.exit(receipts);
    const overdue = await runTaskStep("Synthesized card payments without a bank listing", "synthetic_cc_payments_check", false);
    if (overdue !== 0) process.exit(overdue);
  }

  // Checking↔CC payment mirrors: convert unblocked pairs into pago_tarjeta
  // transfers dated at the card's credit date. Runs after the receipts step so a re-dated
  // debit converts as a same-day pair in the same night.
  if (!hasFlag("skip-checking")) {
    const code = await runTaskStep(`Convert CC payment mirrors${dryRun ? " (dry run)" : ""}`, "cc_payment_mirrors", dryRun);
    if (code !== 0) process.exit(code);
  }

  const inboxVistaPdfs = basenamesFromCfraserOrganizePaths(organizeManifest.cuenta_vista_pdfs);
  const vistaArgs = hasFlag("skip-cuenta-vista")
    ? null
    : cuentaVistaCartolaStepArgs({
        force: forceCuentaVista,
        skipPdfParse: hasFlag("skip-cuenta-vista-pdf-parse"),
        dryRun,
        pdfFiled: inboxVistaPdfs,
        pending: readPendingCartolas("cuenta-vista").map((p) => p.document),
      });
  if (vistaArgs) {
    if (forceCuentaVista) console.log("\n  (--cuenta-vista: full pdf scan, every month on file cross-checked)");
    const code = runStep("Import cuenta vista cartolas (pdf)", "npm", vistaArgs);
    deferredFailureCode = deferStepFailure(deferredFailureCode, code);
  } else {
    console.log(
      "\n=== Import cuenta vista cartolas (skipped; pass --cuenta-vista or drop CM cartola in inbox) ==="
    );
  }

  // Grocery receipts (ingest: photo inbox → staged → OCR/parse → `store.receipt`): the Lider
  // «Boleta Digital» PDFs staged by fetch:lider-boletas plus the generic cfraser/grocery-receipts/
  // root. Incremental: the command stops at once when no photo waits in the inbox and every
  // staged receipt carries a current import stamp, so it runs on every pass.
  {
    const receiptArgs = ["run", "import:grocery-receipts", "-w", "nw-tracker-ingest"];
    if (dryRun) receiptArgs.push("--", "--dry-run");
    const code = runStep(`Import grocery receipts${dryRun ? " (dry run)" : ""}`, "npm", receiptArgs);
    // A receipt that will not parse fails the step so the nightly names it, but it is not a
    // reason to hold back the steps below — the pipeline still exits non-zero at the end. (A
    // new store is not a failure: the receipt is flagged and pairs with the card's own line.)
    deferredFailureCode = deferStepFailure(deferredFailureCode, code);
  }

  console.log("\n=== import:cfraser-inbox done ===");
  if (deferredFailureCode !== 0) process.exit(deferredFailureCode);
}

await main();
