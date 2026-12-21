/**
 * The mortgage carrying (interés + seguros) of every dividendo linked to the property's deposit
 * (a `funded_deposit` flow link with a depto cuota). The property deposit records the FULL dividendo
 * and the property's P/L counts the carrying as a loss, while gastos already counts it as an
 * expense; so the flows readers that sit beside gastos — the flows overview, the /flows/deposits
 * page, the /flows P/L page — take it out of the deposit and put it back into the P/L. One list,
 * so the three cannot drift.
 *
 * Read from the line that IS the payment, once per (purchase_key, deposit): a financing projection
 * (`split_only`) re-presents a card-financed dividendo over later months and is skipped, so the
 * carrying lands on the depto payment day in both installment modes.
 */
import { cacheKeyFlowsInputs } from "./cacheFamilies.js";
import { dropFamiliesWhenInputChanged, getAggregationCached, WARM_IN_PIECES_ATTEMPTS, warmAggregationInPieces } from "./cacheRegistry.js";
import { billingDetailBaseForAccount, billingDetailCacheForAccount } from "./ccBillingDetailCache.js";
import { supersededOneShotLineIds } from "./cards/purchases.js";
import { facturacionMonthByStatementDate } from "./cards/facturacionByStatementDate.js";
import {
  buildFlowsExpenseLines,
  buildFlowsExpenseLinesInPieces,
  listCreditCardMasterAccountIds,
  type FlowCcExpenseLineRow,
} from "./flowsExpenses.js";
import {
  mortgageLinkCarryingAmount,
  splittableMortgageLinkOf,
  type GastosUnit,
} from "./flowsExpensesGastos.js";

export type MortgageCarryingEvent = {
  /** The property deposit movement the dividendo is linked to. */
  deposit_movement_id: number;
  /** The depto payment day (the deposit's day). */
  occurred_on: string;
  /** Carrying in the unit (USD: the line's dollars by the carrying share of the payment). */
  amount: number;
};

export function mortgageCarryingEvents(
  lines: readonly FlowCcExpenseLineRow[],
  unit: GastosUnit
): MortgageCarryingEvent[] {
  const seen = new Set<string>();
  const out: MortgageCarryingEvent[] = [];
  for (const ln of lines) {
    const scope = ln.gastos_scope ?? "both";
    if (scope === "split_only" || scope === "excluded") continue;
    const link = splittableMortgageLinkOf(ln);
    if (!link) continue;
    const key = `${ln.purchase_key}|${link.deposit_movement_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!link.depto_occurred_on) {
      throw new Error(`mortgage expense deposit link without depto_occurred_on: ${ln.purchase_key}`);
    }
    out.push({
      deposit_movement_id: link.deposit_movement_id,
      occurred_on: link.depto_occurred_on.slice(0, 10),
      amount: mortgageLinkCarryingAmount(ln, link, unit),
    });
  }
  return out;
}

/** Σ carrying per `keyOf(occurred_on)` (a month or a day). */
export function sumMortgageCarryingBy(
  events: readonly MortgageCarryingEvent[],
  keyOf: (occurredOn: string) => string
): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of events) out.set(keyOf(e.occurred_on), (out.get(keyOf(e.occurred_on)) ?? 0) + e.amount);
  return out;
}

/**
 * The live rates the expense lines priced dollars at: an unpaid facturación whose pay-by is still
 * ahead shows its dollars at today's rate (`usd_rate_source: live`, `ccFacturacionStreamRate.ts`), read
 * from the cards' billing-detail bundles — which a live-quote tick rebuilds.
 */
function liveUsdRatesFingerprint(): string {
  const parts: string[] = [];
  for (const accountId of listCreditCardMasterAccountIds()) {
    for (const row of billingDetailCacheForAccount(accountId).facturaciones) {
      for (const f of row.facturado_other_streams) {
        if (f.rate_source === "live") parts.push(`${accountId}:${row.billing_month}:${f.currency}:${f.rate}`);
      }
    }
  }
  return parts.join("|");
}

/**
 * The flows-overview inputs survive a live-quote tick (they read no quote) except through the
 * live dollar rate, a declared input of the family: when the rate the cached lines used is no
 * longer the cards' current one, they (and the overview payloads built on them) are dropped and
 * rebuild. A tick that leaves the rate alone (a stock or coin quote, the fx day closed) keeps them.
 */
export function syncFlowsInputsWithLiveUsdRates(): void {
  dropFamiliesWhenInputChanged(["flows_inputs", "flows_overview"], "live_usd_rates", liveUsdRatesFingerprint());
}

/** The finalized expense lines (the Expenses page's), in the flows overview's inputs family. */
export function cachedFlowsExpenseLines(): FlowCcExpenseLineRow[] {
  syncFlowsInputsWithLiveUsdRates();
  return getAggregationCached(cacheKeyFlowsInputs("lines"), () => buildFlowsExpenseLines(listCreditCardMasterAccountIds()));
}

/**
 * Warm {@link cachedFlowsExpenseLines} in pieces, `between()` awaited after each source and step
 * (`warmAggregationInPieces`: kept only when nothing was dropped meanwhile). After
 * {@link WARM_IN_PIECES_ATTEMPTS} builds thrown away (writes keep landing), the ordinary lookup
 * builds the lines in one go.
 */
export async function warmFlowsExpenseLines(between: () => Promise<void>): Promise<void> {
  // Each card's inputs first, one card at a time: the live-rate check before the build reads
  // every card's billing detail, and the card lines read it, the card's statements and its
  // superseded lines for every card at once — cold, together, one long hold of the loop.
  for (const cardId of listCreditCardMasterAccountIds()) {
    billingDetailBaseForAccount(cardId);
    await between();
    billingDetailCacheForAccount(cardId);
    facturacionMonthByStatementDate(cardId);
    await between();
    supersededOneShotLineIds(cardId);
    await between();
  }
  for (let attempt = 0; attempt < WARM_IN_PIECES_ATTEMPTS; attempt += 1) {
    const kept = await warmAggregationInPieces(
      cacheKeyFlowsInputs("lines"),
      () => buildFlowsExpenseLinesInPieces(listCreditCardMasterAccountIds(), between),
      syncFlowsInputsWithLiveUsdRates
    );
    if (kept) return;
  }
  cachedFlowsExpenseLines();
}

/** {@link mortgageCarryingEvents} over the cached expense lines, per unit. */
export function cachedMortgageCarryingEvents(unit: GastosUnit): MortgageCarryingEvent[] {
  syncFlowsInputsWithLiveUsdRates();
  return getAggregationCached(cacheKeyFlowsInputs(`carrying|${unit}`), () =>
    mortgageCarryingEvents(cachedFlowsExpenseLines(), unit)
  );
}
