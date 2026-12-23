import { minorAmountSql } from "./moneySql.js";
import { InputError } from "./inputError.js";
import { cardBillingCurrency, requireCardCurrency } from "./cards/cardCurrencies.js";
import { roundToCurrency, toMinorIn } from "./displayUnits.js";
import { ccIssuerSlugForMasterAccount } from "./ccIssuerForAccount.js";
import { ccCardGroupOrDefault } from "./ccIssuers.js";
import { db } from "./db.js";
import { cardPurchaseMayPairWithDeposit } from "./expenseDepositLinks.js";
import { recordPlanFlowFirstSeen } from "./flows/flowFirstSeen.js";
import { flowIdForKey } from "./flows/flowIdentity.js";
import { expenseKeyParts } from "./flows/flowKeyResolve.js";
import { resolveCcExpensePurchaseKey } from "./ccExpenseCategories.js";
import {
  applyCardLinePlanDetailed,
  cardLineHasPieces,
  type CardLinePiecesDropped,
  foldLineFlowOntoPlan,
  planOneShotLinesForInstallmentPurchase,
  sourceLinesOfPlans,
} from "./ccCrossImportDedupe.js";
import { backfillMissingInstallmentPaymentsForPlans } from "./ccInstallmentPaymentBackfill.js";
import { feedCreatedPlanIds, planOfConvertedLine } from "./cards/purchases.js";
import {
  noteCardLineEvidence,
  noteCardLineFinancingLinks,
  withCardLineSession,
} from "./cards/lineWriteSession.js";
import { firstCuotaBillingMonth, untypedFirstCuotaBillingMonth, type CcCuotaPurchaseKind } from "./ccCuotaPurchaseKinds.js";
import { billingMonthContainingPurchase } from "./cards/facturacion.js";
import { parseDdMmYyToIso } from "nw-tracker-contracts";

export type ManualCcPurchaseInput = {
  purchase_date: string;
  /** In `currency`, at most to its coin. */
  total_amount: number;
  /**
   * The plan's currency: one the card's issuer bills in (docs/history/card-statement-streams-plan.md §C — a
   * plan's currency is its statement's). A line converted to cuotas names its own; a plan typed by
   * hand on the card page is entered in the card's billing frame (`cardBillingCurrency`), the
   * currency the form shows.
   */
  currency?: string;
  cuotas_totales: number;
  merchant?: string;
  description?: string;
  card_group?: string;
};

/**
 * A plan total typed or taken from a line, in the card's plan currency: positive and stated to the
 * currency's coin at most (a peso total in whole pesos, a dollar total in cents) — anything finer is
 * an input error, never rounded away.
 */
function planTotalInCurrency(amount: number, currency: string): number {
  if (!Number.isFinite(amount) || amount <= 0) throw new InputError("principal and cuotas must be positive");
  if (roundToCurrency(amount, currency) !== amount) {
    throw new InputError(`the total has more decimals than ${currency.toUpperCase()} is counted in`);
  }
  return amount;
}

function parsePurchaseDateIso(raw: string): string | null {
  const t = String(raw ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  return parseDdMmYyToIso(t);
}

export function createManualCcInstallmentPurchase(
  accountId: number,
  input: ManualCcPurchaseInput,
  opts?: {
    removeSupersededOneShotLines?: boolean;
    sourceLineId?: number;
    /**
     * A one-shot line the plan supersedes that carries pieces: `refuse` (the user entering the plan
     * is told, nothing is written) or `drop` (an import: the pieces go and are reported).
     */
    piecesOnSupersededLines?: "refuse" | "drop";
  }
): { id: number; canonical_row_id: string; pieces_dropped: CardLinePiecesDropped[] } {
  const purchaseDate = parsePurchaseDateIso(input.purchase_date);
  if (!purchaseDate) throw new InputError("invalid purchase_date");
  // A plan is a contract in its statement's currency, one the card bills in.
  const currency = requireCardCurrency(input.currency ?? cardBillingCurrency(accountId), accountId, "cuota plan");
  const principal = planTotalInCurrency(input.total_amount, currency);
  const cuotas = Math.trunc(input.cuotas_totales);
  if (cuotas <= 0) throw new InputError("principal and cuotas must be positive");
  const canonical = `manual-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const cardGroup = ccCardGroupOrDefault(input.card_group);
  const merchant = String(input.merchant ?? input.description ?? "Compra manual").trim() || "Compra manual";

  return withCardLineSession(accountId, "manual installment plan", () => {
    const r = db
      .prepare(
        `INSERT INTO cc_installment_purchases (
           account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency,
           cuotas_totales, merchant, description_merged, source
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual')`
      )
      .run(
        accountId,
        cardGroup,
        canonical,
        purchaseDate,
        toMinorIn(principal, currency),
        currency,
        cuotas,
        merchant,
        input.description?.trim() || null
      );

    const purchaseId = Number(r.lastInsertRowid);
    // Pieces the plan's own line carried (a feed plan made over a split line): dropped, reported.
    const sourceLinePiecesDropped: CardLinePiecesDropped[] = [];
    // A plan written by hand or from a feed is a new movement: stamped now; the line a conversion
    // names, or the one-shot lines it supersedes below, fold theirs in (`olderArrival`).
    recordPlanFlowFirstSeen(purchaseId);
    if (opts?.sourceLineId != null) {
      // A conversion is the purchase its line already was: the line's flow folds into the plan's
      // (the one fold a superseded line takes, `foldLineFlowOntoPlan`), the line staying on file
      // under it — its arrival (none when the line had none), category, note, big group and links.
      // The caller refused a line with pieces.
      const dropped = foldLineFlowOntoPlan(accountId, opts.sourceLineId, purchaseId, { lineStays: true });
      if (dropped) sourceLinePiecesDropped.push(dropped);
    }
    // A hand-entered plan over a purchase already listed: the earliest listed line stays on file
    // as the plan's line (as a conversion leaves it), any other rendering of it folds and goes
    // (`planOneShotLinesForInstallmentPurchase`). A conversion names its line (`sourceLineId`), so
    // a second same-merchant/same-day line is never taken.
    let pieces_dropped: CardLinePiecesDropped[] = sourceLinePiecesDropped;
    if (opts?.removeSupersededOneShotLines !== false && opts?.sourceLineId == null) {
      const superseded = planOneShotLinesForInstallmentPurchase(accountId, purchaseId);
      if ((opts?.piecesOnSupersededLines ?? "refuse") === "refuse" && (superseded.foldOntoPlans ?? []).some((f) => cardLineHasPieces(f.fromLineId))) {
        throw new InputError("a card line this plan replaces has pieces: remove them first (a cuota plan takes no pieces)");
      }
      pieces_dropped = applyCardLinePlanDetailed(accountId, superseded).pieces_dropped;
    }
    // The contract consumes cupo on its purchase date, so stamps written after it are stale. A
    // hand-entered plan, or a tagged feed purchase given its count, may be the one that paid
    // another card's facturado.
    noteCardLineEvidence(accountId, purchaseDate);
    noteCardLineFinancingLinks(accountId);
    return { id: purchaseId, canonical_row_id: canonical, pieces_dropped };
  });
}

export function updateManualCcInstallmentPurchase(
  accountId: number,
  purchaseId: number,
  /** A plan's currency is not editable: the patch carries none (a plan is in its statement's currency for life). */
  patch: Partial<Omit<ManualCcPurchaseInput, "currency">>
): void {
  const row = db
    .prepare(
      `SELECT id, source, purchase_date, currency FROM cc_installment_purchases WHERE id = ? AND account_id = ?`
    )
    .get(purchaseId, accountId) as { id: number; source: string; purchase_date: string | null; currency: string } | undefined;
  if (!row) throw new InputError("purchase not found");
  if (row.source !== "manual") throw new InputError("only manual purchases can be edited");
  if (feedCreatedPlanIds().has(purchaseId)) throw new InputError("the bank's listing states this purchase's cuotas: it cannot be edited");
  // A plan converted from a line (its line on its flow) takes its day, principal and merchant from
  // the line: only the count is the plan's own.
  if (
    sourceLinesOfPlans(accountId).has(purchaseId) &&
    (patch.purchase_date != null || patch.total_amount != null || patch.merchant != null)
  ) {
    throw new InputError("a plan converted from a card line takes its date, amount and merchant from the line");
  }

  // A moved contract invalidates stamps after BOTH its old and new dates.
  let affectedFrom: string | null = row.purchase_date ?? null;
  const fields: string[] = [];
  const params: unknown[] = [];
  if (patch.purchase_date != null) {
    const iso = parsePurchaseDateIso(patch.purchase_date);
    if (!iso) throw new InputError("invalid purchase_date");
    if (affectedFrom == null || iso < affectedFrom) affectedFrom = iso;
    fields.push("purchase_date = ?");
    params.push(iso);
  }
  if (patch.total_amount != null) {
    fields.push("total_amount_minor = ?");
    // In the plan's own currency, as its coins.
    params.push(toMinorIn(planTotalInCurrency(patch.total_amount, row.currency), row.currency));
  }
  if (patch.cuotas_totales != null) {
    fields.push("cuotas_totales = ?");
    params.push(Math.trunc(patch.cuotas_totales));
  }
  if (patch.merchant != null) {
    fields.push("merchant = ?");
    params.push(patch.merchant.trim() || null);
  }
  if (patch.description != null) {
    fields.push("description_merged = ?");
    params.push(patch.description.trim() || null);
  }
  if (fields.length === 0) return;
  params.push(purchaseId, accountId);
  // A new count alone keeps the purchase's day, amount and merchant.
  const countOnly = patch.cuotas_totales != null && fields.length === 1;
  const depositLinksStand = countOnly && !planMayPairWithDeposit(purchaseId);
  withCardLineSession(accountId, "manual installment plan edit", () => {
    db.prepare(
      `UPDATE cc_installment_purchases SET ${fields.join(", ")} WHERE id = ? AND account_id = ?`
    ).run(...params);
    // A new count moves which cuotas a statement's printed ones fill.
    if (patch.cuotas_totales != null) backfillMissingInstallmentPaymentsForPlans([purchaseId]);
    noteCardLineEvidence(accountId, affectedFrom);
  }, { depositLinksStand });
}

const selStatementLineForConvert = db.prepare(`
  SELECT l.id, l.merchant, l.transaction_date, l.posting_date, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.currency,
         l.flow_id, l.installment_flag, l.cuota_purchase_kind, s.account_id, s.card_group, s.currency AS statement_currency
  FROM cc_statement_lines l
  JOIN cc_statements s ON s.id = l.statement_id
  WHERE l.id = ?
`);

export function convertStatementLineToInstallmentPurchase(
  accountId: number,
  lineId: number,
  cuotasTotales: number
): { id: number; canonical_row_id: string } {
  const cuotas = Math.trunc(cuotasTotales);
  if (cuotas <= 0) throw new InputError("cuotas_totales must be positive");

  const line = selStatementLineForConvert.get(lineId) as
    | {
        id: number;
        merchant: string | null;
        transaction_date: string | null;
        posting_date: string | null;
        amount: number | null;
        currency: string;
        flow_id: number;
        installment_flag: number;
        cuota_purchase_kind: CcCuotaPurchaseKind | null;
        account_id: number;
        card_group: string | null;
        statement_currency: string;
      }
    | undefined;

  if (!line) throw new InputError("statement line not found");
  if (line.currency !== line.statement_currency) {
    throw new Error(
      `card line ${lineId} is in ${line.currency.toUpperCase()}, its statement in ${line.statement_currency.toUpperCase()}: a line is in its statement's currency`
    );
  }
  if (line.account_id !== accountId) throw new InputError("line does not belong to this account");
  if (line.installment_flag !== 0) throw new InputError("line is already an installment line");
  // A plan is a contract in its statement's currency: a charge converts in the line's own currency
  // (its statement's, one the card bills in).
  const amount = line.amount;
  if (amount == null || amount <= 0) throw new InputError("only a charge can be paid in cuotas");
  requireCardCurrency(line.currency, accountId, "convert a line to cuotas");

  const purchaseDateIso =
    parseDdMmYyToIso(line.transaction_date ?? "") ??
    parseDdMmYyToIso(line.posting_date ?? "");
  if (!purchaseDateIso) throw new InputError("line has no parseable purchase date");

  // A converted line stays on file on its plan's flow.
  if (
    db
      .prepare(
        `SELECT 1 FROM cc_installment_purchases p JOIN cc_statement_lines l ON l.flow_id = p.flow_id WHERE l.id = ?`
      )
      .get(lineId) != null
  ) {
    throw new InputError("line is already converted to a plan");
  }

  // Pieces split one charge by day and category; a plan bills by cuota and takes none.
  if (cardLineHasPieces(lineId)) throw new InputError("line has pieces: remove them before converting it to cuotas");

  const depositLinksStand = !cardPurchaseMayPairWithDeposit({ flowId: line.flow_id, amounts: [amount], currency: line.currency });
  return withCardLineSession(accountId, "convert a line to cuotas", () => {

    // The plan overlays the line: the line stays on file on the plan's flow (how the plan knows it), the
    // purchases module counts the purchase once, as the plan.
    const created = createManualCcInstallmentPurchase(
      accountId,
      {
        purchase_date: purchaseDateIso,
        total_amount: amount,
        currency: line.currency,
        cuotas_totales: cuotas,
        merchant: line.merchant ?? undefined,
        card_group: line.card_group ?? undefined,
      },
      { sourceLineId: lineId }
    );
    // Cuota 1 bills when the issuer declares (`CC_ISSUERS[…].first_cuota`): a line the card feed
    // typed as a cuota purchase (count unknown until now) by its kind — the rule the feed import
    // applies to the plans it creates itself —, an untyped line by the issuer's timing when every
    // kind shares it. Otherwise the plan keeps the manual guess (the purchase's own cycle).
    const issuerSlug = ccIssuerSlugForMasterAccount(accountId);
    const purchaseCycle = billingMonthContainingPurchase(accountId, purchaseDateIso);
    const firstDue = line.cuota_purchase_kind
      ? firstCuotaBillingMonth(issuerSlug, line.cuota_purchase_kind, purchaseCycle)
      : untypedFirstCuotaBillingMonth(issuerSlug, purchaseCycle);
    if (firstDue != null && (line.cuota_purchase_kind || firstDue !== purchaseCycle)) {
      db.prepare(`UPDATE cc_installment_purchases SET first_due_month = ? WHERE id = ?`).run(firstDue, created.id);
    }
    return created;
  }, { depositLinksStand });
}

/**
 * A card line's cuota count, the one control a converted purchase's row has: a count converts a
 * plain line or changes the count of the plan it was converted into; null turns it back into one
 * charge (the plan goes, the line keeps what was filed on it). Returns the plan, null when none.
 */
export function setStatementLineCuotas(accountId: number, lineId: number, cuotasTotales: number | null): number | null {
  const plan = planOfConvertedLine(lineId);
  if (cuotasTotales == null) {
    if (plan == null) throw new InputError("line is not in cuotas");
    deleteManualCcInstallmentPurchase(accountId, plan);
    return null;
  }
  if (plan == null) return convertStatementLineToInstallmentPurchase(accountId, lineId, cuotasTotales).id;
  updateManualCcInstallmentPurchase(accountId, plan, { cuotas_totales: cuotasTotales });
  return plan;
}

export function deleteManualCcInstallmentPurchase(
  accountId: number,
  purchaseId: number,
  /** `bankVoided`: the bank annulled the purchase itself, so a plan its feed stated goes with it. */
  opts?: { bankVoided?: true }
): void {
  const row = db
    .prepare(
      `SELECT id, source, purchase_date FROM cc_installment_purchases WHERE id = ? AND account_id = ?`
    )
    .get(purchaseId, accountId) as { id: number; source: string; purchase_date: string } | undefined;
  if (!row) throw new InputError("purchase not found");
  if (row.source !== "manual") throw new InputError("only manual purchases can be deleted");
  // The next listing would create it again: a purchase the bank lists in cuotas stays in cuotas.
  if (!opts?.bankVoided && feedCreatedPlanIds().has(purchaseId)) {
    throw new InputError("the bank's listing states this purchase is in cuotas: it cannot be turned back into one charge");
  }
  const depositLinksStand = !planMayPairWithDeposit(purchaseId);
  // Undo of a conversion too: the line the plan overlaid is live again, on the purchase's flow with
  // what was filed on it.
  withCardLineSession(accountId, "manual installment plan delete", () => {
    const convertedLine = sourceLinesOfPlans(accountId).get(purchaseId) ?? null;
    db.prepare(`DELETE FROM cc_installment_purchases WHERE id = ? AND account_id = ?`).run(purchaseId, accountId);
    if (convertedLine != null) handConvertedLineItsKey(convertedLine);
    noteCardLineEvidence(accountId, row.purchase_date ?? null);
  }, { depositLinksStand });
}

/** {@link cardPurchaseMayPairWithDeposit} of a plan: its total and the cuotas recorded on it. */
function planMayPairWithDeposit(purchaseId: number): boolean {
  const plan = db
    .prepare(
      `SELECT p.flow_id, p.currency, ${minorAmountSql("p.total_amount_minor", "p.currency")} AS total,
              (SELECT MAX(${minorAmountSql("c.amount_minor", "c.currency")}) FROM cc_installment_payments c WHERE c.purchase_id = p.id) AS largest_cuota
       FROM cc_installment_purchases p WHERE p.id = ?`
    )
    .get(purchaseId) as { flow_id: number; currency: string; total: number; largest_cuota: number | null };
  return cardPurchaseMayPairWithDeposit({ flowId: plan.flow_id, amounts: [plan.total, plan.largest_cuota ?? 0], currency: plan.currency });
}

/**
 * The line a deleted conversion overlaid is the only row left on its plan's flow (the conversion
 * folded it there). The plan's key named the plan by its id (`installment:<id>`), detached with the
 * plan (the delete trigger), so the flow answers to the line's own key again, with what was filed on
 * it — otherwise the next write by the line's key would start an empty flow beside it.
 */
function handConvertedLineItsKey(lineId: number): void {
  const lineFlow = (db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).get(lineId) as { flow_id: number | null } | undefined)
    ?.flow_id;
  if (lineFlow == null) throw new Error(`card line ${lineId}: no flow`);
  const lineKey = expenseKeyParts(resolveCcExpensePurchaseKey(lineId))!.flowKey;
  const answering = flowIdForKey(lineKey);
  if (answering === lineFlow) return;
  if (answering != null) throw new Error(`card line ${lineId}: another flow already answers to ${lineKey}`);
  const flowKey = (db.prepare(`SELECT legacy_key FROM flows WHERE id = ?`).get(lineFlow) as { legacy_key: string | null }).legacy_key;
  if (flowKey != null) throw new Error(`card line ${lineId}: its flow still answers to ${flowKey} with its plan gone`);
  db.prepare(`UPDATE flows SET legacy_key = ? WHERE id = ?`).run(lineKey, lineFlow);
}
