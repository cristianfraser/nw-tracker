import { minorAmountSql } from "./moneySql.js";
import { DEFAULT_LISTING_ORDER, listedOldestFirst, type ListingOrder } from "nw-tracker-contracts";
import { toMinorIn } from "./displayUnits.js";
import { db } from "./db.js";
import { recordCardLineFlowFirstSeen } from "./flows/flowFirstSeen.js";
import { ccStatementSourceKindOf, isListingSourceKind } from "./ccStatementSourceKind.js";
import { isPlantedChargeSource, recordPlantedChargeLine } from "./ccPlantedCharges.js";
import { applyAdditionalCardNoCuentaForLine } from "./ccAdditionalCardExpenseMatch.js";
import { isAdditionalCardExpenseLine, UNNAMED_ADDITIONAL_CARD } from "./ccAdditionalCardLine.js";
import { cardLineOnAccount, insertStoredCardLine, restateCardLineRow, storedDocumentLine, takeBackRetiredCardLineFlows } from "./cards/lineRowWrites.js";
import type { ListingRowOutcome } from "./cards/listingLinePlan.js";
import { normalizeTransactionDateIso } from "./ccInstallmentPayBy.js";
import type { RetiredCardLineAdoption } from "./flows/flowAdoption.js";
import {
  canonicalLineDedupeKeys,
  cardStatementFingerprint,
  storedLineColumns,
  storedStatementColumns,
  takeBatchDedupeKeys,
} from "./cards/statementStorage.js";
import {
  cardStatementKey,
  parseDdMmYyToIso,
  type CardCanonicalLine,
  type CardCanonicalStatement,
} from "nw-tracker-contracts";

function assertStatementHeader(statement: CardCanonicalStatement): void {
  if (isListingSourceKind(ccStatementSourceKindOf(statement.document))) return;
  const missing: string[] = [];
  if (!statement.close.trim()) missing.push("statement_date");
  if (!statement.period_from) missing.push("period_from");
  if (!statement.period_to) missing.push("period_to");
  if (missing.length === 0) return;
  throw new Error(
    `CC statement import missing ${missing.join(", ")} for ${statement.document}; ` +
      `re-run parse:cc-pdfs and import`
  );
}

/** Per-line import outcome, rendered by the account-page import panel (parity with checking imports). */
export type CcImportFlowItem = {
  /** ISO transaction (fallback posting) date; raw text when unparseable. */
  occurred_on: string;
  description: string;
  /** Null when the line carries no CLP amount (e.g. USD-pasted / non-frame lines). */
  amount_clp: number | null;
  amount_usd: number | null;
  installment: boolean;
  /** `NN/MM` tag when the line is an indexed cuota. */
  cuota: string | null;
  /** Statement the line belongs to (ISO close date + currency) — disambiguates multi-statement uploads. */
  statement: string;
};

export type CcImportSkipReason =
  | "duplicate"
  | "fuzzy_duplicate"
  | "installment_overlap"
  /** Dropped before the merge: bank's «CUOT: N OPER: M» re-listing of a cuota being billed. */
  | "cuota_billing"
  /** Dropped before the merge: the table's «SALDO INICIAL» row (the previous bill's total). */
  | "saldo_inicial"
  /** The bank's later-day listing of a purchase the app already planted (`ccPlantedCharges.ts`). */
  | "planted_same_purchase"
  /** A statement line that restates the row on file for it (kept in place, `statementLinePlanApply.ts`). */
  | "restated"
  /** A hand paste's row cut at 15 characters over a line on file holding the full name (`listingLinePlan.ts`). */
  | "paste_cut_of_fuller";

export type SkippedCcImportFlowItem = CcImportFlowItem & { reason: CcImportSkipReason };

export function ccImportFlowItemFromLine(line: CardCanonicalLine, statementLabel: string): CcImportFlowItem {
  const inst = line.installment;
  return {
    occurred_on:
      line.transaction_date ?? line.posting_date ?? (line.printed_transaction_date || line.printed_posting_date || ""),
    description: line.merchant || line.description || "—",
    amount_clp: line.currency === "clp" ? line.amount : null, // convention-ok: the parsed-PDF rows fill the peso or the dollar legacy column
    amount_usd: line.currency === "usd" ? line.amount : null, // convention-ok: the parsed-PDF rows fill the peso or the dollar legacy column
    installment: inst != null,
    cuota:
      inst?.number != null && inst.count != null
        ? `${String(inst.number).padStart(2, "0")}/${String(inst.count).padStart(2, "0")}`
        : null,
    statement: statementLabel,
  };
}

/** `2026-06-23 · CLP` — the per-line statement tag shown on multi-statement uploads. */
export function ccStatementLabel(statementDate: string, currency: string): string {
  const iso = parseDdMmYyToIso(statementDate) ?? statementDate;
  return `${iso} · ${currency.toUpperCase()}`;
}

export type CcStatementsMergeResult = {
  statementCount: number;
  lineCount: number;
  linesInserted: number;
  /** Rows on file the statement restated in place (the open bucket's, a re-imported statement's). */
  linesRestated: number;
  /** Rows on file folded into a restated row (several listings of one charge). */
  linesFolded: number;
  linesSkippedDuplicate: number;
  /** One-shot line skipped — same date+amount+fuzzy merchant already exists (different truncation). */
  linesSkippedFuzzyDuplicate: number;
  /** One-shot line skipped — same purchase already in installment ledger. */
  linesSkippedInstallmentOverlap: number;
  /** Existing lines whose origin_card_last4 was updated on dedupe skip. */
  linesOriginCardPatched: number;
  /** Adicional-card lines auto-tagged Único + additional_card during import. */
  additionalCardCategoriesApplied: number;
  categoriesRestored: number;
  /**
   * Earliest transaction date among lines this run actually INSERTED (null when everything
   * deduped). Feeds `upsertCreditCardValuationsFromLedger`'s stale-stamp purge: evidence
   * added for a past day invalidates the frozen stamps written after it.
   */
  earliestInsertedTxDate: string | null;
  /**
   * New lines that took back the flow a deleted line of their document left retired (its category,
   * note, big group, pieces, links and arrival), and the ones that could not (`takeBackRetiredCardLineFlow`).
   */
  retired_flows_taken_back: RetiredCardLineAdoption[];
  /** Per-line outcomes for the import panel — strip from `createImportBatch` payloads. */
  inserted_flows: CcImportFlowItem[];
  skipped_flows: SkippedCcImportFlowItem[];
  /**
   * A planned listing only (`listingPlan`): each row's line once written — the line it restated, or
   * the one it inserted — by the row's one-shot key; and the restated lines that moved to the row's
   * bucket (another facturación's: the feed close's move forward).
   */
  row_line_ids: Map<string, number>;
  lines_moved: number[];
};

export type CcStatementsMergeOpts = {
  /** The listing's batch kind: a planting source's new lines are registered as planted charges (`ccPlantedCharges.ts`). */
  listingBatchKind: string;
  /** The order the listing prints its lines in (`listingOrder.ts`; unset = the default). */
  listingOrder?: ListingOrder;
  /**
   * The listing line plan (`cards/listingLinePlan.ts`), by row key: each row is restated onto its
   * line, inserted or skipped as planned (the planner made every pairing call, claiming on both sides).
   */
  listingPlan: ReadonlyMap<string, ListingRowOutcome>;
};

const SKIP_REASON_OF_PLANNED: Record<Extract<ListingRowOutcome, { kind: "skip" }>["reason"], CcImportSkipReason> = {
  repeat: "duplicate",
  statement_line: "duplicate",
  plan_on_file: "installment_overlap",
  planted_charge: "planted_same_purchase",
  paste_cut_of_fuller: "paste_cut_of_fuller",
  held_by_line: "duplicate",
  recurring_pending: "duplicate",
  statement_header: "duplicate",
  listed_twice: "duplicate",
};

const findStmtId = db.prepare(
  `SELECT id FROM cc_statements
   WHERE account_id = ? AND card_group = ? AND source_pdf = ? AND statement_date = ?`
);

/**
 * Same billing close re-imported from a different PDF filename, or under another card group (the parser's reading of the
 * card's product, which may change for one PDF); CLP vs USD stay separate. Never a
 * listing bucket: an open bucket filed under the close day is the bucket the statement settles, not
 * the statement's own row.
 */
const findStmtByClose = db.prepare(
  `SELECT id FROM cc_statements
   WHERE account_id = ? AND statement_date = ?
     AND COALESCE(card_last4, '') = COALESCE(?, '')
     AND currency = ?
     AND source_kind != 'listing_open'
   ORDER BY card_group = ? DESC, id ASC`
);

/** Whether a restated listing line keeps the plastic it has: the row names none, or says «additional» of a line whose additional card is known. */
function keepsItsPlastic(onFile: string | null, listed: string | null, primary: string | null): boolean {
  return listed == null || (listed === UNNAMED_ADDITIONAL_CARD && isAdditionalCardExpenseLine(onFile, primary));
}

function maybeApplyAdditionalCardNoCuenta(
  accountId: number,
  statementLineId: number,
  originCardLast4: string | null,
  primaryCardLast4: string | null
): boolean {
  const result = applyAdditionalCardNoCuentaForLine({
    accountId,
    statementLineId,
    originCardLast4,
    primaryCardLast4,
  });
  return result.applied;
}

const insStmt = db.prepare(`
  INSERT INTO cc_statements (
    account_id, card_group, source_pdf, statement_date, period_from, period_to, pay_by,
    card_last4, card_product, layout, currency,
    saldo_anterior_minor, abono_minor, compras_cargos_minor, deuda_total_minor, monto_facturado_minor,
    monto_pagado_anterior_minor, monto_pagado_anterior_date, next_period_from, next_period_to,
    import_fingerprint
  ) VALUES (
    @account_id, @card_group, @source_pdf, @statement_date, @period_from, @period_to, @pay_by,
    @card_last4, @card_product, @layout, @currency,
    @saldo_anterior, @abono, @compras_cargos, @deuda_total, @monto_facturado,
    @monto_pagado_anterior, @monto_pagado_anterior_date, @next_period_from, @next_period_to,
    @import_fingerprint
  )
`);

const updStmt = db.prepare(`
  UPDATE cc_statements SET
    statement_date = @statement_date,
    period_from = @period_from, period_to = @period_to, pay_by = @pay_by,
    card_last4 = @card_last4, card_product = @card_product, layout = @layout, currency = @currency,
    saldo_anterior_minor = @saldo_anterior, abono_minor = @abono, compras_cargos_minor = @compras_cargos,
    deuda_total_minor = @deuda_total, monto_facturado_minor = @monto_facturado,
    monto_pagado_anterior_minor = @monto_pagado_anterior,
    monto_pagado_anterior_date = @monto_pagado_anterior_date,
    next_period_from = @next_period_from, next_period_to = @next_period_to,
    import_fingerprint = @import_fingerprint
  WHERE id = @id
`);


/** The header amounts stored as coins of the statement's currency (migration 436). */
const HEADER_MINOR = [
  "saldo_anterior", "abono", "compras_cargos", "deuda_total", "monto_facturado", "monto_pagado_anterior",
] as const;

/** The header's bindings: each amount as coins of the statement's currency. */
function headerBindings(params: Record<string, unknown>): Record<string, unknown> {
  const out = { ...params };
  for (const c of HEADER_MINOR) {
    const v = params[c];
    out[c] = v == null ? null : toMinorIn(v as number, params.currency as string);
  }
  return out;
}

/** The columns the header update writes (`updStmt`), compared to tell an unchanged header. */
const HEADER_COLUMNS = [
  "statement_date", "period_from", "period_to", "pay_by", "card_last4", "card_product", "layout", "currency",
  "saldo_anterior", "abono", "compras_cargos", "deuda_total", "monto_facturado", "monto_pagado_anterior",
  "monto_pagado_anterior_date", "next_period_from", "next_period_to", "import_fingerprint",
] as const;
const HEADER_MONEY_COLUMNS: ReadonlySet<string> = new Set([
  "saldo_anterior", "abono", "compras_cargos", "deuda_total", "monto_facturado", "monto_pagado_anterior",
]);
/** The header columns as stored, each money column read from its whole coins. */
const HEADER_SELECT_SQL = HEADER_COLUMNS.map((c) =>
  HEADER_MONEY_COLUMNS.has(c) ? `${minorAmountSql(`${c}_minor`, "currency")} AS ${c}` : c
).join(", ");

/**
 * The statement's `cc_statements` row as the header upsert resolves it, read only: the row on file
 * for its document and close (else for its close, card and currency: a re-downloaded statement
 * filed under another name), whether it states exactly what the import would write, and the values
 * it would write. `lines`: every line the import hands for it (the fingerprint).
 */
export function resolveCcStatementHeader(
  accountId: number,
  statement: CardCanonicalStatement,
  lines: readonly CardCanonicalLine[],
  opts?: { notStatementIds?: ReadonlySet<number> }
): { statementId: number | null; unchanged: boolean; params: Record<string, unknown> } {
  assertStatementHeader(statement);
  const stored = storedStatementColumns(statement);
  const { card_group: cardGroup, source_pdf: sourcePdf, statement_date: statementDate, currency } = stored;
  const params: Record<string, unknown> = {
    account_id: accountId,
    ...stored,
    // Written here rather than by the caller because only this step knows which row the
    // statement actually resolved to: the close-date fallback below can match a row filed
    // under a DIFFERENT source_pdf (a re-downloaded statement), and a fingerprint keyed by
    // the incoming statement's own identity would silently never land — leaving it
    // re-importing forever.
    import_fingerprint: cardStatementFingerprint({ ...statement, lines: [...lines] }),
  };
  let existing = findStmtId.get(accountId, cardGroup, sourcePdf, statementDate) as { id: number } | undefined;
  if (existing && opts?.notStatementIds?.has(existing.id)) existing = undefined;
  // A listing's bucket is found by its own name only: its day is a stand-in, and a statement may close on it.
  if (!existing && !isListingSourceKind(ccStatementSourceKindOf(sourcePdf))) {
    existing = (findStmtByClose.all(accountId, statementDate, stored.card_last4, currency, cardGroup) as { id: number }[]).find(
      (r) => !opts?.notStatementIds?.has(r.id)
    );
  }
  if (!existing) return { statementId: null, unchanged: false, params };
  const onFile = db.prepare(`SELECT ${HEADER_SELECT_SQL} FROM cc_statements WHERE id = ?`).get(existing.id) as Record<string, unknown>;
  const unchanged = HEADER_COLUMNS.every((c) => (onFile[c] ?? null) === (params[c] ?? null));
  return { statementId: existing.id, unchanged, params };
}

/**
 * The statement's `cc_statements` row (`resolveCcStatementHeader`): updated when it states anything
 * else, or a new one. Writes no line; a header that already states the import writes nothing
 * (`changed` false).
 */
export function upsertCcStatementHeader(
  accountId: number,
  statement: CardCanonicalStatement,
  lines: readonly CardCanonicalLine[],
  /** Statements the close fallback must not resolve to (JSON closes a PDF takes over, still on file). */
  opts?: { notStatementIds?: ReadonlySet<number> }
): { statementId: number; existed: boolean; changed: boolean } {
  const r = resolveCcStatementHeader(accountId, statement, lines, opts);
  if (r.statementId != null) {
    if (!r.unchanged) updStmt.run({ ...headerBindings(r.params), id: r.statementId });
    return { statementId: r.statementId, existed: true, changed: !r.unchanged };
  }
  return { statementId: Number(insStmt.run(headerBindings(r.params)).lastInsertRowid), existed: false, changed: true };
}

/**
 * The import's statements, one entry per ledger statement: a source never names one statement
 * twice, but a caller may hand several copies of a statement's lines (the parsed corpus re-sent),
 * which import in order. A statement with no lines writes nothing.
 */
export function statementsByLedgerKey(
  statements: readonly CardCanonicalStatement[]
): Map<string, { statement: CardCanonicalStatement; lines: CardCanonicalLine[] }> {
  const byStmt = new Map<string, { statement: CardCanonicalStatement; lines: CardCanonicalLine[] }>();
  for (const statement of statements) {
    if (statement.lines.length === 0) continue;
    const k = cardStatementKey(statement);
    const entry = byStmt.get(k);
    if (entry) entry.lines.push(...statement.lines);
    else byStmt.set(k, { statement, lines: [...statement.lines] });
  }
  return byStmt;
}

/**
 * A listing's lines (paste, feed, planted payment, a receipt's line) into its open buckets, as the
 * listing line plan says (`cards/listingLinePlan.ts`): each row restated onto its line on file,
 * written as a new line, or skipped for a named reason. Statements never come here: they import as
 * a plan applied (`importStatementDocuments`).
 */
export function importCcStatementsMerge(
  accountId: number,
  statements: readonly CardCanonicalStatement[],
  opts: CcStatementsMergeOpts
): CcStatementsMergeResult {
  const statementDocument = statements.find((st) => !isListingSourceKind(ccStatementSourceKindOf(st.document)));
  if (statementDocument) {
    throw new Error(`listing import: ${statementDocument.document} is a statement — statements import through importStatementDocuments`);
  }
  const byStmt = statementsByLedgerKey(statements);

  let statementCount = 0;
  let lineCount = 0;
  let linesInserted = 0;
  let linesSkippedDuplicate = 0;
  let linesSkippedInstallmentOverlap = 0;
  let linesOriginCardPatched = 0;
  let additionalCardCategoriesApplied = 0;
  let earliestInsertedTxDate: string | null = null;
  const inserted_flows: CcImportFlowItem[] = [];
  const skipped_flows: SkippedCcImportFlowItem[] = [];
  const retired_flows_taken_back: RetiredCardLineAdoption[] = [];
  const row_line_ids = new Map<string, number>();
  const lines_moved: number[] = [];
  let linesRestated = 0;
  const planned = opts.listingPlan;
  /** Evidence this import added or moved for a past day (an insert's day, a restate's old and new days). */
  const noteEvidenceDay = (iso: string | null | undefined): void => {
    if (iso && (earliestInsertedTxDate == null || iso < earliestInsertedTxDate)) earliestInsertedTxDate = iso;
  };
  // A planting source registers the charges it writes (a receipt's line).
  const plantedSource = isPlantedChargeSource(opts.listingBatchKind) ? opts.listingBatchKind : null;

  for (const { statement, lines } of byStmt.values()) {
    const stored = storedStatementColumns(statement);
    const { card_group: cardGroup, source_pdf: sourcePdf, statement_date: statementDate, currency } = stored;
    const cardLast4 = stored.card_last4;
    const statementId = upsertCcStatementHeader(accountId, statement, lines).statementId;
    statementCount += 1;

    const seenDedupeInBatch = new Set<string>();
    const statementLabel = ccStatementLabel(statementDate, currency);
    const stampOrder: number[] = [];

    for (const line of lines) {
      const inst = line.installment != null;
      const columns = storedLineColumns(statement, line);
      const flowItem = ccImportFlowItemFromLine(line, statementLabel);
      // All keys seen (parser key included) = a truly redundant repeat: skip. A colliding
      // computed key with a fresh parser key is a genuine same-listing twin (identical
      // merchant+amount+date twice): occurrence-suffixed so both twins import and re-imports stay
      // idempotent (`takeBatchDedupeKeys`).
      const taken = takeBatchDedupeKeys(seenDedupeInBatch, canonicalLineDedupeKeys(cardGroup, line));
      if (taken === "repeat") {
        linesSkippedDuplicate += 1;
        skipped_flows.push({ ...flowItem, reason: "duplicate" });
        continue;
      }
      const dedupeKeys = taken;
      const lineDateIso = line.transaction_date ?? line.posting_date;

      const rowKey = line.document.dedupe_key ?? "";
      const outcome = planned.get(rowKey);
      if (!outcome) throw new Error(`listing import: no planned outcome for row «${rowKey}»`);
      if (outcome.kind === "skip") {
        if (outcome.reason === "repeat" || outcome.reason === "statement_line" || outcome.reason === "statement_header" || outcome.reason === "held_by_line" || outcome.reason === "recurring_pending" || outcome.reason === "listed_twice") {
          linesSkippedDuplicate += 1;
        }
        if (outcome.reason === "plan_on_file") linesSkippedInstallmentOverlap += 1;
        skipped_flows.push({ ...flowItem, reason: SKIP_REASON_OF_PLANNED[outcome.reason] });
        continue;
      }
      // The row is stored under its own key (the listing's: pesos as listed, any other currency
      // in its smallest coin), one of the keys the import computes for it.
      if (!dedupeKeys.includes(rowKey)) {
        throw new Error(`listing import: row «${rowKey}» is none of its keys (${dedupeKeys.join(", ")})`);
      }
      if (outcome.kind === "restate") {
        const target = outcome.keep_statement_id ?? statementId;
        const restatedRow = storedDocumentLine(target, statement, line, rowKey, `CC listing restate (${sourcePdf})`);
        // The row's plastic patches the line's when the row names one; a row that names none (a
        // pending feed row, a hand paste) keeps the plastic the line has — an additional card's
        // charge never turns into the titular's because a later listing left the holder out.
        const restatedOrigin = keepsItsPlastic(cardLineOnAccount(outcome.line_id, accountId).origin_card_last4, line.origin_card_last4, cardLast4)
          ? cardLineOnAccount(outcome.line_id, accountId).origin_card_last4
          : columns.origin_card_last4;
        restatedRow.origin_card_last4 = restatedOrigin;
        const restated = restateCardLineRow(outcome.line_id, accountId, restatedRow);
        if (restatedRow.origin_card_last4 !== restated.before.origin_card_last4) linesOriginCardPatched += 1;
        if (restated.moneyOrDayChanged) {
          noteEvidenceDay(normalizeTransactionDateIso(restated.before.transaction_date));
          noteEvidenceDay(lineDateIso);
        }
        if (restated.before.statement_id !== target) lines_moved.push(outcome.line_id);
        if (outcome.rule === "exact_key") {
          linesSkippedDuplicate += 1;
          skipped_flows.push({ ...flowItem, reason: "duplicate" });
        } else {
          linesRestated += 1;
          skipped_flows.push({ ...flowItem, reason: "restated" });
        }
        if (maybeApplyAdditionalCardNoCuenta(accountId, outcome.line_id, restatedOrigin, cardLast4)) {
          additionalCardCategoriesApplied += 1;
        }
        row_line_ids.set(rowKey, outcome.line_id);
        continue;
      }

      const statementLineId = insertStoredCardLine(
        storedDocumentLine(statementId, statement, line, rowKey, `CC listing import (${sourcePdf})`)
      );
      if (plantedSource && !inst && columns.amount > 0) recordPlantedChargeLine(statementLineId, accountId, plantedSource);
      row_line_ids.set(rowKey, statementLineId);
      // Every listed line is an arrival (a cuota purchase listed at its price too).
      stampOrder.push(statementLineId);
      if (maybeApplyAdditionalCardNoCuenta(accountId, statementLineId, columns.origin_card_last4, cardLast4)) {
        additionalCardCategoriesApplied += 1;
      }
      // Earliest date this import actually ADDED evidence for — dedupe-skipped rows change
      // nothing, so re-sending the same listing contradicts no stamp.
      noteEvidenceDay(lineDateIso);
      lineCount += 1;
      linesInserted += 1;
      inserted_flows.push(flowItem);
    }
    // When each purchase reached the ledger, stamped in the listing's time order (`listingOrder.ts`).
    for (const lineId of listedOldestFirst(stampOrder, opts.listingOrder ?? DEFAULT_LISTING_ORDER)) recordCardLineFlowFirstSeen(lineId);
    retired_flows_taken_back.push(...takeBackRetiredCardLineFlows(stampOrder));
  }

  return {
    statementCount,
    lineCount,
    linesInserted,
    linesRestated,
    linesFolded: 0,
    linesSkippedDuplicate,
    linesSkippedFuzzyDuplicate: 0,
    linesSkippedInstallmentOverlap,
    linesOriginCardPatched,
    additionalCardCategoriesApplied,
    categoriesRestored: 0,
    earliestInsertedTxDate,
    retired_flows_taken_back,
    inserted_flows,
    skipped_flows,
    row_line_ids,
    lines_moved,
  };
}
