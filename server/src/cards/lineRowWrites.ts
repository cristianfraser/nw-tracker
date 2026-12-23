/**
 * The row-level card-line writes the funnel's plans perform (`applyCardLinePlan`, inside a card-line
 * write): a document line inserted, a line on file restated by a document line in place, a line
 * folded into another. The funnel orchestrates (evidence dates, the carries that live outside the
 * flow, the deletes); these write the rows and their flows' evidence.
 *
 * **Restate** ({@link restateCardLineRow}): the row keeps its id, so its flow (`flow_id`), the flow's
 * arrival stamp and event time, and every table that names the line by id (its category override,
 * a plan converted from it, a prepayment, a learned grocery branch, a mirror merge, a traspaso link
 * rebuilt from the final lines) stay as they are. It moves to the document's statement and takes
 * every stated column of the document line — days (padded), merchant, place, description, country,
 * amounts and currency, origin amount and currency, cuota fields, dedupe key, parser row, raw line,
 * origin card, kind — exactly as an insert of that line would store them. Its evidence becomes the
 * document's (kind by the statement's source, document key, day, amount, wording, authority), the
 * evidence it had staying on the flow as history when it came from another document
 * (`keepEvidenceAsHistory`); a one-shot line's flow then answers to the line's new key and follows
 * its most trusted evidence (`adoptFlow` → `refreshFlowFromEvidence`: the document's day, amount
 * and wording) — except a line under a cuota plan (a conversion leaves it on the plan's flow), whose
 * flow keeps answering to the plan's key. The change log sees the update (the mark trigger logs the account's old and new
 * days). A cuota line's flow is its plan's: its evidence changes, the flow does not.
 *
 * **Fold** ({@link foldCardLineFlowInto}): a row that is the same charge as a kept row — its flow
 * folds into the kept row's (the earlier arrival's assignments win, the older arrival stays,
 * `mergeFlowInto`), its evidence kept as history; the caller deletes the row.
 */
import { minorAmountSql } from "../moneySql.js";
import type { CardCanonicalLine, CardCanonicalStatement } from "nw-tracker-contracts";
import { db } from "../db.js";
import { assertStoredCardLineDates, storedLineColumns } from "./statementStorage.js";
import { ccLineOriginCurrency } from "../ccOriginCurrency.js";
import { buildExpenseKey } from "../expenseKeys.js";
import { keepEvidenceAsHistory } from "../flows/flowEvidence.js";
import {
  adoptFlow,
  foldRetiredFlowOfDocumentInto,
  refreshFlowFromEvidence,
  takeBackRetiredCardLineFlow,
  type RetiredCardLineAdoption,
} from "../flows/flowAdoption.js";
import { compareArrival, flowArrival } from "../flows/flowFirstSeen.js";
import { isListingSourceKind } from "../ccStatementSourceKind.js";
import { toMinorIn } from "../displayUnits.js";

/** The columns a document line is stored with (the line importer's INSERT). */
const STORED = [
  "statement_id", "transaction_date", "posting_date", "place", "merchant", "description_merged", "country", "amount_orig",
  "orig_currency", "amount", "currency", "installment_flag", "nro_cuota_current", "nro_cuota_total", "cuota_amount",
  "interest_rate_text", "tipo_cuota", "dedupe_key", "parser_row_id", "raw_line", "origin_card_last4", "kind",
] as const;

export type StoredCardLine = Record<(typeof STORED)[number], unknown>;

/** The row a document line is stored as on `statementId` (`where` names the document in errors). */
export function storedDocumentLine(
  statementId: number,
  statement: CardCanonicalStatement,
  line: CardCanonicalLine,
  dedupeKey: string | null,
  where: string
): StoredCardLine {
  const stored = storedLineColumns(statement, line);
  assertStoredCardLineDates(stored, where);
  return {
    statement_id: statementId,
    ...stored,
    orig_currency: ccLineOriginCurrency({
      amountOrig: stored.amount_orig,
      amount: stored.amount,
      currency: stored.currency,
      dateIso: line.transaction_date ?? line.posting_date,
    }),
    dedupe_key: dedupeKey,
    kind: line.kind,
  } as StoredCardLine;
}

/**
 * The amounts a line stores as coins of its currency (migration 436): a stored line states them in
 * the currency, the table keeps `<column>_minor` and reads the amount back through a generated column.
 */
type StoredColumn = (typeof STORED)[number];
const MINOR_STORED: ReadonlySet<StoredColumn> = new Set<StoredColumn>(["amount", "cuota_amount"]);
const storedColumn = (c: StoredColumn) => (MINOR_STORED.has(c) ? `${c}_minor` : c);
/** The stored columns as read: a money column from its whole coins, under its own name. */
const STORED_SELECT_SQL = STORED.map((c) => (MINOR_STORED.has(c) ? `${minorAmountSql(`${c}_minor`, "currency")} AS ${c}` : c)).join(", ");

/** The statement's bindings for `columns` of `row`: an amount as coins of the row's currency. */
function lineBindings(row: StoredCardLine, columns: readonly StoredColumn[]): Record<string, unknown> {
  return Object.fromEntries(
    columns.map((c) => {
      if (!MINOR_STORED.has(c)) return [c, row[c]];
      const v = row[c];
      return [c, v == null ? null : toMinorIn(v as number, row.currency as string)];
    })
  );
}

const insertSql = `INSERT INTO cc_statement_lines (${STORED.map(storedColumn).join(", ")}) VALUES (${STORED.map((c) => `@${c}`).join(", ")})`;

/** Inserts a stored document line; returns its id (its flow and evidence: the insert trigger's). */
export function insertStoredCardLine(row: StoredCardLine): number {
  return Number(db.prepare(insertSql).run(lineBindings(row, STORED)).lastInsertRowid);
}

/**
 * The lines a write just inserted as new arrivals (stamped), each taking back the flow retired with
 * its document on its card when exactly one is (`takeBackRetiredCardLineFlow`). Both line-insert
 * paths call it once their stamps are written: the listing merge and the card-line plan. Returns
 * what was taken back, and what could not be (several candidates, a refusal).
 */
export function takeBackRetiredCardLineFlows(lineIds: readonly number[]): RetiredCardLineAdoption[] {
  return lineIds.map((id) => takeBackRetiredCardLineFlow(id)).filter((r): r is RetiredCardLineAdoption => r != null);
}

/** A card line's evidence as the insert trigger states it (`flow_cc_statement_lines_ai`, migration 319). */
const DOCUMENT_EVIDENCE_SQL = `
  SELECT l.flow_id,
    CASE s.source_kind WHEN 'listing_open' THEN 'listing_open' WHEN 'statement_json' THEN 'statement_json'
      WHEN 'statement_pdf' THEN 'statement_pdf'
      WHEN 'statement_other' THEN CASE WHEN s.source_pdf LIKE 'import:estimate|%' OR l.parser_row_id LIKE 'estimate:%' THEN 'estimate' ELSE 'statement_other' END
      ELSE 'statement_other' END AS source_kind,
    COALESCE(l.parser_row_id, l.dedupe_key) AS document_key,
    COALESCE(
      CASE WHEN length(l.transaction_date) = 8 THEN '20' || substr(l.transaction_date, 7, 2) || '-' || substr(l.transaction_date, 4, 2) || '-' || substr(l.transaction_date, 1, 2)
           WHEN length(l.transaction_date) = 10 THEN substr(l.transaction_date, 7, 4) || '-' || substr(l.transaction_date, 4, 2) || '-' || substr(l.transaction_date, 1, 2) END,
      CASE WHEN length(l.posting_date) = 8 THEN '20' || substr(l.posting_date, 7, 2) || '-' || substr(l.posting_date, 4, 2) || '-' || substr(l.posting_date, 1, 2)
           WHEN length(l.posting_date) = 10 THEN substr(l.posting_date, 7, 4) || '-' || substr(l.posting_date, 4, 2) || '-' || substr(l.posting_date, 1, 2) END
    ) AS stated_on,
    CASE WHEN l.currency = s.currency THEN l.amount_minor ELSE 0 END AS stated_amount_minor,
    s.currency AS stated_currency, l.merchant AS stated_description,
    CASE s.source_kind WHEN 'listing_open' THEN 2 ELSE 3 END AS authority
  FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE l.id = ?`;

type LineBefore = {
  id: number;
  account_id: number;
  statement_id: number;
  flow_id: number | null;
  installment_flag: number;
  parser_row_id: string | null;
  transaction_date: string | null;
  posting_date: string | null;
  merchant: string | null;
  origin_card_last4: string | null;
};

/** A line on file as a restate or a fold reads it; throws when it is gone or on another card. */
export function cardLineOnAccount(lineId: number, accountId: number): LineBefore {
  const row = db
    .prepare(
      `SELECT l.id, s.account_id, l.statement_id, l.flow_id, l.installment_flag, l.parser_row_id, l.transaction_date, l.posting_date, l.merchant,
              l.origin_card_last4
       FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE l.id = ?`
    )
    .get(lineId) as LineBefore | undefined;
  if (!row) throw new Error(`card line ${lineId}: gone`);
  if (row.account_id !== accountId) throw new Error(`card line ${lineId}: on account ${row.account_id}, not ${accountId}`);
  return row;
}

const selPlanOnFlow = db.prepare(`SELECT 1 FROM cc_installment_purchases WHERE flow_id = ? LIMIT 1`);

/** Whether a cuota plan's flow is this one (its line is the plan's line). */
function flowIsAPlans(flowId: number): boolean {
  return selPlanOnFlow.get(flowId) != null;
}

function linePrKey(installment: boolean, parserRowId: string | null): string | null {
  const t = String(parserRowId ?? "").trim();
  return !installment && t && !t.startsWith("synthetic:") ? buildExpenseKey({ kind: "line_pr", parserRowId: t }) : null;
}

/** The columns whose change moves money or a day (a restate that changes one notes its days). */
const MONEY_OR_DAY = new Set<string>([
  "statement_id", "transaction_date", "posting_date", "amount", "currency", "installment_flag", "nro_cuota_current",
  "nro_cuota_total", "cuota_amount",
]);

const same = (a: unknown, b: unknown): boolean => (a ?? null) === (b ?? null) || (typeof a === "number" && typeof b === "number" && a === b);

/** Whether line `lineId` already states exactly the stored document line `row` (a restate would write nothing). */
export function cardLineStatesRow(lineId: number, row: StoredCardLine): boolean {
  const stored = db.prepare(`SELECT ${STORED_SELECT_SQL} FROM cc_statement_lines WHERE id = ?`).get(lineId) as StoredCardLine | undefined;
  if (!stored) throw new Error(`card line ${lineId}: gone`);
  return STORED.every((c) => same(stored[c], row[c]));
}

export type CardLineRestateOutcome = {
  before: LineBefore;
  /** Nothing differed: nothing was written. */
  changed: boolean;
  /** A column that moves money or a day differed (its old and new days are the write's evidence). */
  moneyOrDayChanged: boolean;
};

/**
 * Restates line `lineId` (on the card `accountId`) as the stored document line `row` (see the
 * module doc). A line that already states exactly what the document states writes nothing. Throws
 * when the line is gone, is on another card, or the statement it moves to is.
 */
export function restateCardLineRow(lineId: number, accountId: number, row: StoredCardLine): CardLineRestateOutcome {
  const before = cardLineOnAccount(lineId, accountId);
  const target = db.prepare(`SELECT account_id, source_kind FROM cc_statements WHERE id = ?`).get(row.statement_id) as
    | { account_id: number; source_kind: string }
    | undefined;
  if (!target) throw new Error(`card line ${lineId}: statement ${String(row.statement_id)} does not exist`);
  if (target.account_id !== accountId) throw new Error(`card line ${lineId}: statement ${String(row.statement_id)} is on account ${target.account_id}`);
  if (before.flow_id == null) throw new Error(`card line ${lineId}: has no flow`);
  const stored = db.prepare(`SELECT ${STORED_SELECT_SQL} FROM cc_statement_lines WHERE id = ?`).get(lineId) as StoredCardLine;
  const differing = STORED.filter((c) => !same(stored[c], row[c]));
  if (differing.length === 0) return { before, changed: false, moneyOrDayChanged: false };
  const was = db
    .prepare(`SELECT source_kind, document_key FROM flow_evidence WHERE source_table = 'cc_statement_lines' AND source_row_id = ?`)
    .get(lineId) as { source_kind: string; document_key: string | null } | undefined;
  if (!was) throw new Error(`card line ${lineId}: has no evidence`);
  const changed = differing.filter((c) => c !== "kind");
  // The coins are counted in the currency: a new currency writes the amounts again, and a new amount
  // writes the currency with it.
  const columns = changed.some((c) => MINOR_STORED.has(c) || c === "currency")
    ? [...new Set<StoredColumn>([...changed, "currency", ...MINOR_STORED])]
    : changed;
  if (columns.length > 0) {
    db.prepare(`UPDATE cc_statement_lines SET ${columns.map((c) => `${storedColumn(c)} = @${c}`).join(", ")} WHERE id = @id`).run({
      ...lineBindings(row, columns),
      id: lineId,
    });
  }
  // A cuota-purchase tag is a listing's (`ccFeedCuotaPurchases.ts`): a statement that bills the
  // line as it states it is what the bank billed, so the tag goes.
  if (!isListingSourceKind(target.source_kind)) {
    db.prepare(`UPDATE cc_statement_lines SET cuota_purchase_kind = NULL WHERE id = ? AND cuota_purchase_kind IS NOT NULL`).run(lineId);
  }
  // The kind trigger re-derives the kind from the amount and merchant; the line keeps the
  // document's, as an insert of it would.
  const kindNow = (db.prepare(`SELECT kind FROM cc_statement_lines WHERE id = ?`).get(lineId) as { kind: string | null }).kind;
  if (!same(kindNow, row.kind)) db.prepare(`UPDATE cc_statement_lines SET kind = ? WHERE id = ?`).run(row.kind, lineId);
  const doc = db.prepare(DOCUMENT_EVIDENCE_SQL).get(lineId) as {
    flow_id: number;
    source_kind: string;
    document_key: string | null;
    stated_on: string | null;
    stated_amount_minor: number | null;
    stated_currency: string;
    stated_description: string | null;
    authority: number;
  };
  const fromAnotherDocument = was.source_kind !== doc.source_kind || was.document_key !== doc.document_key;
  if (fromAnotherDocument) {
    keepEvidenceAsHistory(db, "cc_statement_lines", lineId);
    db.prepare(
      `INSERT INTO flow_evidence (flow_id, source_kind, source_table, source_row_id, document_key, stated_on, stated_amount_minor,
         stated_currency, stated_description, authority) VALUES (?, ?, 'cc_statement_lines', ?, ?, ?, ?, ?, ?, ?)`
    ).run(doc.flow_id, doc.source_kind, lineId, doc.document_key, doc.stated_on, doc.stated_amount_minor, doc.stated_currency, doc.stated_description, doc.authority);
  } else {
    db.prepare(
      `UPDATE flow_evidence SET stated_on = ?, stated_amount_minor = ?, stated_currency = ?, stated_description = ?, authority = ?
       WHERE source_table = 'cc_statement_lines' AND source_row_id = ?
         AND NOT (stated_on IS ? AND stated_amount_minor IS ? AND stated_currency IS ? AND stated_description IS ? AND authority IS ?)`
    ).run(
      doc.stated_on, doc.stated_amount_minor, doc.stated_currency, doc.stated_description, doc.authority, lineId,
      doc.stated_on, doc.stated_amount_minor, doc.stated_currency, doc.stated_description, doc.authority
    );
  }
  // An earlier incarnation of the line's document, retired with what the user put on it: it folds
  // into the kept line's flow (the kept flow's assignments win, the older arrival stays).
  foldRetiredFlowOfDocumentInto(doc.flow_id, "cc_statement_lines", accountId, doc.document_key);
  const installment = Number(row.installment_flag) === 1;
  // A line under a cuota plan (a conversion leaves it on its plan's flow) is the plan's line: the
  // flow answers to the plan's key (`installment:<id>`), which a re-key to the line's own would lose.
  if (!installment && before.installment_flag !== 1 && !flowIsAPlans(before.flow_id)) {
    adoptFlow(
      { survivor: before.flow_id, arriving: before.flow_id },
      {
        prefer: "survivor",
        key: linePrKey(false, row.parser_row_id as string | null),
        previousKey: linePrKey(false, before.parser_row_id),
      }
    );
  }
  return { before, changed: true, moneyOrDayChanged: differing.some((c) => MONEY_OR_DAY.has(c)) };
}

/**
 * Folds line `fromLineId`'s flow into line `intoLineId`'s (the earlier arrival's assignments win, a
 * tie the kept row's; the older arrival stays) and keeps its evidence on the flow as history. The
 * caller deletes the line.
 */
export function foldCardLineFlowInto(fromLineId: number, intoLineId: number, accountId: number): void {
  if (fromLineId === intoLineId) throw new Error(`card line ${fromLineId}: folds into itself`);
  const from = cardLineOnAccount(fromLineId, accountId);
  const into = cardLineOnAccount(intoLineId, accountId);
  if (from.flow_id == null || into.flow_id == null) throw new Error(`card lines ${fromLineId} / ${intoLineId}: no flow`);
  // The flows first: the fold's arrival rule reads the folded line's evidence as it stood. The
  // earlier arrival's assignments win (ties: the kept line's).
  if (from.flow_id !== into.flow_id) {
    const prefer = compareArrival(flowArrival(from.flow_id), flowArrival(into.flow_id)) < 0 ? "arriving" : "survivor";
    adoptFlow({ survivor: into.flow_id, arriving: from.flow_id }, { prefer });
  }
  keepEvidenceAsHistory(db, "cc_statement_lines", fromLineId);
  refreshFlowFromEvidence(into.flow_id);
}
