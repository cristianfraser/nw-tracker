import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CARD_STATEMENT_PDF_ISSUERS,
  cardStatementKind,
  type CardCanonicalStatement,
  type CardLineRemovedWithoutPair,
  type CardStatementPdfIssuer,
} from "nw-tracker-contracts";
import { ccIssuerSlugForMasterAccount } from "./ccIssuerForAccount.js";
import { requestFeederParse } from "./ingestFeeder.js";
import { resolveCcStatementSlotDir } from "./cfraserPaths.js";
import { db } from "./db.js";
import { InputError } from "./inputError.js";
import {
  archivedCreditCardStatementPdfFileName,
  canonicalCcStatementPdfName,
} from "./importSyncDocumentFilePath.js";
import { statementKeysOf } from "./ccInstallmentLedgerMerge.js";
import { importStatementDocuments } from "./cards/statementLinePlanApply.js";
import type { CcImportFlowItem, SkippedCcImportFlowItem } from "./ccStatementsImport.js";
import { cardAccountForStatement, cardLast4OfStatement } from "./cards/documentAccount.js";

export type CcPdfUploadFile = {
  originalname: string;
  buffer: Buffer;
};

export type CcStatementPdfImportResult = {
  account_id: number;
  /** Original upload filenames. */
  files: string[];
  /** Basenames written under `cfraser/credit-card-statements/<card>/clp|usd/` (may differ after rename). */
  saved_pdfs: string[];
  csv_rows: number;
  /** Flat counters + per-line arrays — the shape the import panel reads (parity with checking). */
  lines_parsed: number;
  inserted: number;
  /** Rows on file the statements restated in place (their open-bucket lines, a re-imported copy). */
  restated: number;
  skipped_duplicate: number;
  skipped_fuzzy_duplicate: number;
  skipped_installment_overlap: number;
  overlap_removed: number;
  /** Lines on file the import removed without handing their identity to another row. */
  removed_without_pair: CardLineRemovedWithoutPair[];
  statement_count: number;
  inserted_flows: CcImportFlowItem[];
  skipped_flows: SkippedCcImportFlowItem[];
  parse_errors: string[];
  statements: {
    statementCount: number;
    linesInserted: number;
    linesSkippedDuplicate: number;
  };
  ledger: {
    purchaseUpserts: number;
    paymentUpserts: number;
  };
  parse_failures: string[];
};

const stmtCardIssuer = db.prepare(`SELECT issuer FROM credit_card_account_config WHERE account_id = ?`);

/**
 * The issuer the PDF parser reads the account's statements as — the card master's own
 * (`credit_card_account_config.issuer`), never guessed from the PDF — or null when the account is
 * no card master or its issuer's statements are not read by the parser (CMR, the demo issuers).
 * The account page offers the PDF upload only where this is not null (`accountImportSpecs`).
 */
export function cardStatementPdfIssuerOfAccount(accountId: number): CardStatementPdfIssuer | null {
  const row = stmtCardIssuer.get(accountId) as { issuer: string | null } | undefined;
  if (!row) return null;
  const issuer = ccIssuerSlugForMasterAccount(accountId);
  return CARD_STATEMENT_PDF_ISSUERS.find((i) => i === issuer) ?? null;
}

/** The parser's issuer for an upload, refused as an input error before anything is written. */
function requireCardStatementPdfIssuer(accountId: number): CardStatementPdfIssuer {
  const issuer = cardStatementPdfIssuerOfAccount(accountId);
  if (issuer == null) {
    const row = stmtCardIssuer.get(accountId) as { issuer: string | null } | undefined;
    throw new InputError(
      row
        ? `Card statement PDFs are read for ${CARD_STATEMENT_PDF_ISSUERS.join(" and ")} cards; account ${accountId} is a ${row.issuer} card`
        : `Account ${accountId} is not a card master: statement PDFs are uploaded to a card master`
    );
  }
  return issuer;
}

/**
 * Each uploaded PDF goes to the ingest service's card statement parser
 * (`POST /parse/card_statement.pdf`, with the account's issuer), which answers with its canonical
 * statements (`card.statement`, format `canonical`). A file it cannot read is a parse failure; the
 * service not answering throws.
 */
async function parseUploadedPdfs(
  files: readonly { name: string; buffer: Buffer }[],
  issuer: CardStatementPdfIssuer
): Promise<{
  statements: CardCanonicalStatement[];
  failures: string[];
}> {
  const statements: CardCanonicalStatement[] = [];
  const failures: string[] = [];
  for (const file of files) {
    const answer = await requestFeederParse("card_statement.pdf", file.buffer, file.name, { issuer });
    if (answer.status === "unavailable") throw new Error(`The PDF could not be read: ${answer.message}`);
    if (answer.status !== "parsed") {
      failures.push(`${file.name}: ${answer.message}`);
      continue;
    }
    if (answer.result.kind !== cardStatementKind.kind || answer.result.schema_version !== cardStatementKind.schema_version) {
      throw new Error(`ingest answered ${answer.result.kind} v${answer.result.schema_version}, not ${cardStatementKind.kind}`);
    }
    const payload = cardStatementKind.payload.parse(answer.result.payload);
    if (payload.format !== "canonical") throw new Error("ingest answered an issuer statement for a statement PDF");
    statements.push(...payload.statements);
  }
  return { statements, failures };
}

function archivePath(destDir: string, fileName: string): string {
  const base = path.basename(fileName).replace(/\s*\(\d+\)(?=\.pdf$)/i, "");
  return path.join(destDir, base);
}

/**
 * Copy parsed uploads into `resolveCfraserPdfsDir()` and align `source_pdf` / ledger sample fields
 * with on-disk basenames when the name changes.
 */
function persistUploadedCcStatementPdfs(opts: {
  tmpDir: string;
  accountId: number;
  bySourcePdf: Map<string, CardCanonicalStatement[]>;
}): string[] {
  const saved: string[] = [];

  const updStmt = db.prepare(
    `UPDATE cc_statements SET source_pdf = ? WHERE account_id = ? AND source_pdf = ?`
  );
  const updPurch = db.prepare(
    `UPDATE cc_installment_purchases SET source_pdf_sample = ? WHERE account_id = ? AND source_pdf_sample = ?`
  );
  const updPay = db.prepare(
    `UPDATE cc_installment_payments SET source_pdf = ?
     WHERE source_pdf = ? AND purchase_id IN (SELECT id FROM cc_installment_purchases WHERE account_id = ?)`
  );

  for (const [oldName, statements] of opts.bySourcePdf) {
    const tmpSrc = path.join(opts.tmpDir, oldName);
    if (!fs.existsSync(tmpSrc)) continue;

    const first = statements[0]!;
    const last4 = first.card_last4 ?? "";
    const usd = first.currency === "usd"; // convention-ok: the PDF parser's statements are peso or dollar only
    const destDir = resolveCcStatementSlotDir(last4, usd);
    fs.mkdirSync(destDir, { recursive: true });
    let archiveBase =
      archivedCreditCardStatementPdfFileName({ period_to: first.period_to ?? "", card_last4: last4, currency: first.currency }) ??
      canonicalCcStatementPdfName(first.period_to ?? undefined, last4, { usd }) ??
      oldName;
    if (!archiveBase.toLowerCase().endsWith(".pdf")) {
      archiveBase = `${archiveBase}.pdf`;
    }

    const destPath = archivePath(destDir, archiveBase);
    fs.copyFileSync(tmpSrc, destPath);
    const newBase = path.basename(destPath);
    saved.push(newBase);

    if (newBase !== oldName) {
      const tx = db.transaction(() => {
        updStmt.run(newBase, opts.accountId, oldName);
        updPurch.run(newBase, opts.accountId, oldName);
        updPay.run(newBase, oldName, opts.accountId);
      });
      tx();
    }
  }

  return saved;
}

export async function importCcStatementPdfsForAccount(
  accountId: number,
  files: CcPdfUploadFile[]
): Promise<CcStatementPdfImportResult> {
  if (!files.length) {
    throw new Error("At least one PDF file is required");
  }

  // Refused before anything is written: a card whose statements the parser does not read.
  const issuer = requireCardStatementPdfIssuer(accountId);

  // The uploads are kept here under their own names: `persistUploadedCcStatementPdfs` files
  // each one in its card's statement folder once its lines are imported.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nw-cc-pdf-"));
  const uploadedNames: string[] = [];

  try {
    for (const f of files) {
      const name = f.originalname.endsWith(".pdf") ? f.originalname : `${f.originalname}.pdf`;
      fs.writeFileSync(path.join(tmp, name), f.buffer);
      uploadedNames.push(name);
    }

    const parsed = await parseUploadedPdfs(
      files.map((f, i) => ({ name: uploadedNames[i]!, buffer: f.buffer })),
      issuer
    );
    const parseFailures = parsed.failures;
    if (parsed.statements.length === 0) {
      throw new Error(parseFailures[0] ?? "PDF parse produced no output");
    }

    const statements: CardCanonicalStatement[] = [];
    const bySourcePdf = new Map<string, CardCanonicalStatement[]>();
    // Track what the uploaded PDFs actually resolved to, for a diagnosable error.
    const seenLast4: Set<string> = new Set();
    const seenAccountIds: Set<number> = new Set();

    for (const statement of parsed.statements) {
      const src = statement.document;
      // The parser renames PDFs to canonical names (e.g. `<client number>.pdf` →
      // `2026-06-26 estado de cuenta tarjeta <last4>.pdf`) so source_pdf never
      // matches the original upload filename. The tmp dir is isolated to the
      // uploaded files, so all rows here come from them — no allowedNames guard needed.
      // Match parity with the CLI/inbox import: prefer the parser's card_last4,
      // fall back to the filename only when it is absent.
      const l4 = cardLast4OfStatement(statement);
      const target = cardAccountForStatement(statement);
      if (l4) seenLast4.add(l4);
      if (target != null) seenAccountIds.add(target);
      if (target !== accountId) continue;
      statements.push(statement);
      const list = bySourcePdf.get(src) ?? [];
      list.push(statement);
      bySourcePdf.set(src, list);
    }

    const lineCount = statements.reduce((n, st) => n + st.lines.length, 0);
    if (lineCount === 0) {
      const last4s = [...seenLast4].sort().join(", ") || "none";
      const accIds = [...seenAccountIds].sort((a, b) => a - b).join(", ") || "none";
      throw new Error(
        `No parsed rows matched this card account (account_id=${accountId}). ` +
          `Parsed card last4: [${last4s}]; resolved to account ids: [${accIds}].`
      );
    }

    const replaceKeys = statementKeysOf(statements);
    const merged = importStatementDocuments(accountId, statements, {
      replaceStatementKeys: replaceKeys,
    });

    const savedPdfs = persistUploadedCcStatementPdfs({
      tmpDir: tmp,
      accountId,
      bySourcePdf,
    });

    return {
      account_id: accountId,
      files: uploadedNames,
      saved_pdfs: savedPdfs,
      csv_rows: lineCount,
      lines_parsed: lineCount,
      inserted: merged.statements.linesInserted,
      restated: merged.statements.linesRestated,
      skipped_duplicate: merged.statements.linesSkippedDuplicate,
      skipped_fuzzy_duplicate: merged.statements.linesSkippedFuzzyDuplicate,
      skipped_installment_overlap: merged.statements.linesSkippedInstallmentOverlap,
      overlap_removed: merged.overlap_removed,
      removed_without_pair: merged.keep_rows.removed_without_pair,
      statement_count: merged.statements.statementCount,
      inserted_flows: merged.statements.inserted_flows,
      skipped_flows: merged.statements.skipped_flows,
      parse_errors: parseFailures,
      statements: {
        statementCount: merged.statements.statementCount,
        linesInserted: merged.statements.linesInserted,
        linesSkippedDuplicate: merged.statements.linesSkippedDuplicate,
      },
      ledger: {
        purchaseUpserts: merged.ledger.purchaseUpserts,
        paymentUpserts: merged.ledger.paymentUpserts,
      },
      parse_failures: parseFailures,
    };
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
