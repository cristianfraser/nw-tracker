import type { CcInstallmentPurchaseComputed } from "./cards/planTypes.js";

type CcMoneyBar = NonNullable<CcInstallmentPurchaseComputed["money_bar"]>;

/**
 * The «Compras activas» bars, a display shape the server owns (the client only draws):
 * - each plan's money bar: its printed total over the largest active plan's (that plan fills the
 *   bar), the share of its own total already paid and the share billed (facturado) but unpaid;
 * - the list's largest cuota count, which sets the one segment width every cuota bar shares.
 * A plan with no schedule (`cuota_progress` null) has no money bar and takes no part in the scale.
 *
 * Plans in different currencies (docs/history/card-statement-streams-plan.md §C) are compared in one money:
 * `frameTotal` gives a plan's total in the card's billing frame (its own total when absent, every
 * plan then being in the frame); the paid and billed shares stay within the plan's own money.
 */
export function withActivePurchaseBars(
  purchases: readonly CcInstallmentPurchaseComputed[],
  frameTotal?: (p: CcInstallmentPurchaseComputed) => number
): {
  purchases: CcInstallmentPurchaseComputed[];
  max_installments: number;
} {
  const scaleTotal = (p: CcInstallmentPurchaseComputed): number | null =>
    p.cuota_progress == null ? null : frameTotal ? frameTotal(p) : p.cuota_progress.total;
  let largest = 0;
  for (const p of purchases) {
    const total = scaleTotal(p);
    if (total != null && total > largest) largest = total;
  }
  const max_installments = purchases.reduce((m, p) => Math.max(m, p.installment_count), 0);
  return {
    purchases: purchases.map((p) => ({ ...p, money_bar: moneyBar(p, scaleTotal(p), largest) })),
    max_installments,
  };
}

function moneyBar(p: CcInstallmentPurchaseComputed, scaleTotal: number | null, largest: number): CcMoneyBar | null {
  const progress = p.cuota_progress;
  if (progress == null || scaleTotal == null) return null;
  if (!(progress.total > 0) || !(scaleTotal > 0) || !(largest > 0)) {
    throw new Error(`Active plan ${p.purchase_id} has a cuota schedule totalling ${progress.total}`);
  }
  return {
    share_of_largest: scaleTotal / largest,
    paid_share: progress.paid / progress.total,
    billed_share: progress.billed / progress.total,
  };
}
