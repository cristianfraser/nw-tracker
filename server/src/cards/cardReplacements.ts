/**
 * Two card accounts of which the newer replaced the older, or may have (`card_replacements`), kept from an import that
 * could not tell, or could not join them, until a printed proof joins them (`joinCardAccounts.ts`) or a person answers
 * (`cardAccountSplit.ts`). While one is open, what the older card owes after its last bill is not known: the newer
 * one may have carried that bill and the cuotas on, and paid them. Its owed figures then read as those of
 * a card with none on file (null), so no total counts them, and it has no months to come (`cardStoppedBilling`).
 * Nothing stored changes, so every figure is back once the pair is settled.
 */
import type { CardAccountsOfOneCard } from "nw-tracker-contracts";
import type { CardOwedUnknownDto } from "nw-tracker-contracts/dto/creditCard";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { listCcStatementsForAccount } from "../ccStatementsDb.js";
import { db } from "../db.js";
import { dbStateMemo } from "../dbStateMemo.js";
import { cardDebtNeverStated } from "./billingLedger.js";
import { cardGapOwedUnknownOn } from "./cardStatementGaps.js";

/**
 * Two of the owner's choices, each a switch. Accounts proved one card are joined by the import with nobody asked;
 * false: the import proves, and a person joins them from the notice.
 */
export const JOIN_PROVEN_CARDS_UNASKED: boolean = true;
/** What the older card owes also reads as unknown while a proven pair stays two accounts (its join was refused, or waits for a person); false: only while the pair is in doubt. */
const PROVEN_PAIR_DEBT_UNKNOWN: boolean = true;

/** The card that may have replaced this one, and what the last bill of this one closed: the last day, and billing month, its debt is known. */
export type OpenReplacement = { newer_last4: string; known_through: string; last_billing_month: string };

export function openReplacement(accountId: number): OpenReplacement | null {
  return dbStateMemo("card_open_replacement", accountId, () => {
    const row = db
      .prepare(`SELECT newer_last4 FROM card_replacements WHERE older_account_id = ? AND state = 'open' ORDER BY newer_account_id LIMIT 1`)
      .get(accountId) as { newer_last4: string } | undefined;
    if (!row) return null;
    let last: { known_through: string; last_billing_month: string } | null = null;
    for (const st of listCcStatementsForAccount(accountId)) {
      if (st.source_kind.startsWith("listing") || (last && st.statement_date_iso <= last.known_through)) continue;
      if (!st.billing_month) throw new Error(`card account ${accountId}: the statement closed ${st.statement_date} has no billing month`);
      last = { known_through: st.statement_date_iso, last_billing_month: st.billing_month };
    }
    if (!last) throw new Error(`card account ${accountId} may have been replaced and has no statement`);
    return { newer_last4: row.newer_last4, ...last };
  });
}

/** Whether what the card owes on `ymd` is not known: it may have been replaced, no statement answers for the day, or the card has none at all. */
export function cardOwedUnknownOn(accountId: number, ymd: string): boolean {
  return cardOwedUnknownWhy(accountId, ymd) != null;
}

/** Why what the card owes on `ymd` is not known, and the last day it was (a card with no statement has none); null when it is known. */
export function cardOwedUnknownWhy(accountId: number, ymd: string): CardOwedUnknownDto | null {
  const open = openReplacement(accountId);
  if (open != null && ymd > open.known_through) return { after: open.known_through, newer_last4: open.newer_last4 };
  if (cardDebtNeverStated(accountId)) return { no_statement: true };
  const gap = cardGapOwedUnknownOn(accountId, ymd);
  return gap && { after: addDaysIso(gap.from_day, -1), first_missing_month: gap.first_missing_month, last_missing_month: gap.last_missing_month };
}

/** Whether what the card billed in `billingMonth`, and what its plans had left after it, is known. */
export function cardPlansKnownIn(accountId: number, billingMonth: string): boolean {
  const open = openReplacement(accountId);
  return open == null || billingMonth <= open.last_billing_month;
}

/** A person said the two are two cards. */
export function saidToBeTwoCards(a: number, b: number): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM card_replacements WHERE state = 'two_cards' AND ((older_account_id = ? AND newer_account_id = ?) OR (older_account_id = ? AND newer_account_id = ?))`)
      .get(a, b, b, a) != null
  );
}

/** Stores a person's answer that the two are two cards. */
export function recordTwoCards(older: number, newer: number, newerLast4: string): void {
  db.prepare(
    `INSERT INTO card_replacements (older_account_id, newer_account_id, newer_last4, state) VALUES (?, ?, ?, 'two_cards')
     ON CONFLICT(older_account_id, newer_account_id) DO UPDATE SET state = 'two_cards'`
  ).run(older, newer, newerLast4);
}

/**
 * The open pairs an import of every statement on file found, in place of those the last one did; returns the older
 * accounts whose reading changed.
 */
export function replaceOpenReplacements(pairs: readonly CardAccountsOfOneCard[]): number[] {
  const wanted = new Map(pairs.filter((p) => PROVEN_PAIR_DEBT_UNKNOWN || !p.proven).map((p) => [`${p.older_account_id}|${p.newer_account_id}`, p]));
  const stored = db.prepare(`SELECT older_account_id, newer_account_id FROM card_replacements WHERE state = 'open'`).all() as {
    older_account_id: number;
    newer_account_id: number;
  }[];
  const changed = new Set<number>();
  for (const s of stored) {
    if (wanted.delete(`${s.older_account_id}|${s.newer_account_id}`)) continue;
    db.prepare(`DELETE FROM card_replacements WHERE older_account_id = ? AND newer_account_id = ?`).run(s.older_account_id, s.newer_account_id);
    changed.add(s.older_account_id);
  }
  for (const p of wanted.values()) {
    db.prepare(`INSERT INTO card_replacements (older_account_id, newer_account_id, newer_last4) VALUES (?, ?, ?)`).run(p.older_account_id, p.newer_account_id, p.newer_last4);
    changed.add(p.older_account_id);
  }
  return [...changed];
}
