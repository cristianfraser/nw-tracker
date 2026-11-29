import type { CcInstallmentPurchaseComputed } from "./cards/planTypes.js";

type CcMoneyBar = NonNullable<CcInstallmentPurchaseComputed["money_bar"]>;

/**
 * The «Compras activas» bars, a display shape the server owns (the client only draws):
 * - each plan's money bar: its printed total over the largest active plan's (that plan fills the
 *   bar), the share of its own total already paid and the share billed (facturado) but unpaid;
 * - the list's largest cuota count, which sets the one segment width every cuota bar shares.
 * A plan with no schedule (`cuota_progress` null) has no money bar and takes no part in the scale.
 */
export function withActivePurchaseBars(purchases: readonly CcInstallmentPurchaseComputed[]): {
  purchases: CcInstallmentPurchaseComputed[];
  max_installments: number;
} {
  let largest = 0;
  for (const p of purchases) {
    const total = p.cuota_progress?.total;
    if (total != null && total > largest) largest = total;
  }
  const max_installments = purchases.reduce((m, p) => Math.max(m, p.installment_count), 0);
  return {
    purchases: purchases.map((p) => ({ ...p, money_bar: moneyBar(p, largest) })),
    max_installments,
  };
}

function moneyBar(p: CcInstallmentPurchaseComputed, largest: number): CcMoneyBar | null {
  const progress = p.cuota_progress;
  if (progress == null) return null;
  if (!(progress.total > 0) || !(largest > 0)) {
    throw new Error(`Active plan ${p.purchase_id} has a cuota schedule totalling ${progress.total}`);
  }
  return {
    share_of_largest: progress.total / largest,
    paid_share: progress.paid / progress.total,
    billed_share: progress.billed / progress.total,
  };
}
