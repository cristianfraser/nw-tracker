import { EMPTY_CARD_STATEMENT_HEADER, type CardCanonicalLine, type CardCanonicalStatement, type CardListingLine } from "nw-tracker-contracts";
import { replaceStatementLines } from "../cards/statementLinePlanApply.js";
import { statementKeysOf } from "../ccInstallmentLedgerMerge.js";
import { db } from "../db.js";
import { minorAmountSql } from "../moneySql.js";
import { applyListing, balanceRow, listing, listingCard } from "./cardListingPayloads.js";

/**
 * A synthetic card told by its documents alone, for tests that import the same ones in several
 * orders: each document is a function, and {@link cardLedger} is what they leave on file, with no
 * row id in it.
 */
export type TestCard = { accountId: number; issuer: "santander" | "bci"; number: string; last4: string };

/** A statement's line; `plastic` is the one it is printed under, when another than the card's own. */
export function billedLine(
  iso: string,
  merchant: string,
  amount: number,
  opts: { currency?: "clp" | "usd"; plastic?: string; n?: number } = {}
): CardCanonicalLine {
  const id = ["vitest-doc", iso, merchant, amount, opts.currency ?? "clp", opts.n ?? 0].join("|");
  return {
    kind: amount > 0 ? "card_purchase" : /PAGO|CANCELADO/.test(merchant) ? "card_payment" : "card_refund",
    transaction_date: iso,
    posting_date: null,
    printed_transaction_date: null,
    printed_posting_date: null,
    merchant,
    description: null,
    place: null,
    country: null,
    currency: opts.currency ?? "clp",
    amount,
    origin_amount: null,
    installment: null,
    origin_card_last4: opts.plastic ?? null,
    cuota_purchase: null,
    document: { line_id: id, dedupe_key: id, section: "compact", raw_text: merchant, duplicate_across_statements: false },
  };
}

const dmy = (iso: string) => iso.split("-").reverse().join("/");

/** The import of one statement of `card`. */
export function statementDocument(
  card: TestCard,
  period: { from: string; close: string },
  lines: CardCanonicalLine[],
  currency: "clp" | "usd" = "clp"
): () => void {
  const statement: CardCanonicalStatement = {
    document: `vitest-doc ${card.last4} ${period.close} ${currency}.pdf`,
    card_group: card.issuer === "santander" ? "santander" : "bci_lider",
    close: dmy(period.close),
    period_from: dmy(period.from),
    period_to: dmy(period.close),
    pay_by: null,
    card_last4: card.last4,
    card_product: null,
    currency,
    layout: currency === "clp" ? "compact" : "international_usd",
    header: EMPTY_CARD_STATEMENT_HEADER,
    lines,
  };
  return () => void replaceStatementLines(card.accountId, [statement], { replaceStatementKeys: statementKeysOf([statement]) });
}

/** The import of one listing of `card`, as read at `observedAt`; `close` is the close it states, `used` the cupo it states per currency. */
export function listingDocument(
  card: TestCard,
  observedAt: string,
  lines: CardListingLine[],
  opts: { close?: { date: string; clp?: number | null; usd?: number | null }; used?: Partial<Record<"clp" | "usd", number>> } = {}
): () => void {
  const rows = Object.entries(opts.used ?? {}).map(([currency, used]) =>
    balanceRow(card.number, card.last4, currency as "clp" | "usd", 10_000_000, used, undefined, card.issuer)
  );
  const payload = listing(
    [listingCard(card.number, lines, opts.close ?? null, card.issuer)],
    rows.length > 0 ? { status: "observed", observed_at: observedAt, rows } : undefined,
    observedAt
  );
  return () => void applyListing(payload, `vitest-doc listing ${card.last4} ${observedAt}`);
}

/** What the card holds, by content: its lines per statement or open bucket, and its annulled purchases. */
export function cardLedger(accountId: number): { lines: string[]; annulled: string[] } {
  const lines = db
    .prepare(
      `SELECT s.source_kind AS source, s.statement_date AS close, l.transaction_date AS day, l.merchant, l.currency,
              ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.origin_card_last4 AS plastic, l.kind
       FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ?`
    )
    .all(accountId) as Record<string, string | number | null>[];
  const annulled = db
    .prepare(
      `SELECT purchase_date, annulled_on, merchant, currency, ${minorAmountSql("amount_minor", "currency")} AS amount, basis, bank_credit
       FROM cc_annulled_purchases WHERE account_id = ?`
    )
    .all(accountId) as Record<string, string | number | null>[];
  const text = (r: Record<string, string | number | null>) => Object.values(r).join(" | ");
  return { lines: lines.map(text).sort(), annulled: annulled.map(text).sort() };
}
