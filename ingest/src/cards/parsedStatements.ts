import fs from "node:fs";
import {
  canonicalStatementsFromParsedRows,
  cardParsedStatementRowsSchema,
  cardStatementKind,
  INGEST_RUN_STEP_LINE_MAX,
  ingestNoticeSubject,
  unverifiedStatementNoticeSubject,
  type CardCanonicalStatementsPayload,
  type CardParsedStatementRows,
  type CardStatementsApplyDetails,
} from "nw-tracker-contracts";
import { parseCsvWithQuotes } from "../formats/commaCsv.js";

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

/**
 * One keyed notice per pair of accounts that are, or may be, one card (`card-account-split`). Its fact is what is said
 * of the pair, so closed by hand it stays listed with its question, and is raised again only when a doubt becomes a proof.
 */
export function splitCardNotices(details: CardStatementsApplyDetails): { subject: string; text: string; facts: string[] }[] {
  return (details.split_cards ?? []).map((s) => {
    const older = `·${s.older_last4} (account ${s.older_account_id})`;
    const newer = `·${s.newer_last4} (account ${s.newer_account_id})`;
    const debt = s.debt_unknown ? ` Until that is settled, what ·${s.older_last4} owes after its last bill counts in no total.` : "";
    return {
      subject: ingestNoticeSubject(s.older_last4, s.newer_last4),
      text: s.proven
        ? `Cards ${older} and ${newer} are one card by their statements, and the import did not join their accounts.${debt}`
        : `Card ${newer} may have replaced ${older}, and the statements between them are not on file.${debt}`,
      facts: [s.proven ? `·${s.older_last4} and ·${s.newer_last4} are one card by their statements` : `·${s.newer_last4} may have replaced ·${s.older_last4}`],
    };
  });
}

/**
 * The keyed notices of the statements on file that no check verified and nobody accepted (`card-statement-unverified`): one
 * per card, currency and month, which two statements may share. Its facts are what the check found of each, so that one
 * closed by hand stays closed: some can be neither accepted nor completed in the app.
 */
export function unverifiedStatementNotices(details: CardStatementsApplyDetails): { subject: string; text: string; facts: string[] }[] {
  const bySubject = new Map<string, { subject: string; text: string; facts: string[] }>();
  for (const account of details.accounts) {
    for (const u of account.unverified_standing ?? []) {
      const subject = unverifiedStatementNoticeSubject(account.account_id, u);
      const text = `${account.label}: ${u.statement} (${u.currency.toUpperCase()} ${u.billing_month}) is not verified — ${u.reason}`;
      const said = bySubject.get(subject);
      bySubject.set(subject, { subject, text: said ? `${said.text}\n${text}` : text, facts: [...(said?.facts ?? []), `${u.statement}: ${u.reason}`] });
    }
  }
  return [...bySubject.values()];
}
