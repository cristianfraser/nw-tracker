import fs from "node:fs";
import {
  canonicalStatementsFromParsedRows,
  cardParsedStatementRowsSchema,
  cardStatementKind,
  INGEST_RUN_STEP_LINE_MAX,
  ingestNoticeSubject,
  type CardCanonicalStatementsPayload,
  type CardParsedStatementRows,
  type CardStatementsApplyDetails,
} from "nw-tracker-contracts";

/**
 * The card statement parser's merged output (`cfraser/cc-statements-parsed-all.csv`, written by
 * `parse:cc-pdfs`) → canonical card statements (`card.statement`, format `canonical`): the parser's
 * cells read once, here, by the contracts' converter (`canonicalStatementsFromParsedRows`). The
 * CSV is read as the parser writes it (RFC 4180 quoting, headers trimmed / lower-cased / spaces to
 * `_`, blank rows dropped, a short row padded with "").
 */

function normHeader(s: string): string {
  return String(s ?? "")
    .trim()
    .replace(/^﻿/, "")
    .toLowerCase()
    .replace(/\s+/g, "_");
}

export function parseCsvWithQuotes(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const pushField = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    if (row.length > 1 || row.some((x) => String(x).trim())) rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      pushField();
    } else if (c === "\n") {
      pushField();
      pushRow();
    } else if (c !== "\r") {
      field += c;
    }
  }
  pushField();
  if (row.length) pushRow();
  return rows;
}

/** The parsed CSV as columns + rows; null when the file is missing or holds no line. */
export function readParsedStatementsCsv(file: string): { columns: string[]; rows: string[][] } | null {
  if (!fs.existsSync(file)) return null;
  const table = parseCsvWithQuotes(fs.readFileSync(file, "utf8"));
  if (table.length < 2) return null;
  const columns = table[0]!.map(normHeader);
  const rows = table
    .slice(1)
    .filter((row) => row.some((c) => String(c).trim()))
    .map((row) => columns.map((_, j) => row[j] ?? ""));
  return rows.length > 0 ? { columns, rows } : null;
}

export function checkedParsedRows(csv: { columns: string[]; rows: string[][] }): CardParsedStatementRows {
  return cardParsedStatementRowsSchema.parse({ columns: csv.columns, rows: csv.rows });
}

/** The parsed CSV as canonical statements, the `card.statement` payload the server imports. */
export function canonicalStatementsPayload(csv: { columns: string[]; rows: string[][] }): CardCanonicalStatementsPayload {
  const statements = canonicalStatementsFromParsedRows(checkedParsedRows(csv));
  return cardStatementKind.payload.parse({ format: "canonical", statements }) as CardCanonicalStatementsPayload;
}

/**
 * One keyed notice per statement the server left out (`card-statement-held`). One that waits for another
 * of its card is a notice only once that one is late.
 */
export function heldStatementNotices(details: CardStatementsApplyDetails): { subject: string; text: string }[] {
  return (details.held ?? [])
    .filter((h) => h.notify)
    .map((h) => ({
      subject: ingestNoticeSubject(h.card_last4, h.currency, h.close),
      text: `${h.document} (${h.currency.toUpperCase()} ${h.close.slice(0, 7)}) is not imported — ${h.reason}`.slice(0, INGEST_RUN_STEP_LINE_MAX),
    }));
}

/** One keyed notice per pair of accounts that are, or may be, one card (`card-account-split`). */
export function splitCardNotices(details: CardStatementsApplyDetails): { subject: string; text: string }[] {
  return (details.split_cards ?? []).map((s) => ({
    subject: ingestNoticeSubject(s.older_last4, s.newer_last4),
    text: s.proven
      ? `Cards ·${s.older_last4} (account ${s.older_account_id}) and ·${s.newer_last4} (account ${s.newer_account_id}) are one card by their statements, and have two accounts: what the first one shows as owed is counted twice.`
      : `Card ·${s.newer_last4} (account ${s.newer_account_id}) may have replaced ·${s.older_last4} (account ${s.older_account_id}): the statements between them are not on file, so ·${s.older_last4} still shows its last bill as owed.`,
  }));
}

/** One keyed notice per statement on file that no check has verified (`card-statement-unverified`). */
export function unverifiedStatementNotices(details: CardStatementsApplyDetails): { subject: string; text: string }[] {
  return details.accounts.flatMap((account) =>
    (account.unverified_standing ?? []).map((u) => ({
      subject: ingestNoticeSubject(u.card_last4 ?? `account${account.account_id}`, u.currency, u.billing_month),
      text: `${account.label}: ${u.statement} (${u.currency.toUpperCase()} ${u.billing_month}) is not verified — ${u.reason}`,
    }))
  );
}
