import type { CcFacturadoOtherStream } from "../ccBillingViews.js";

/** A facturación row's `facturado_other_streams` for a card that bills pesos and dollars (tests). */
export function usdOtherStream(
  amount: number | null,
  clp: number | null,
  rate_clp: number | null = null,
  rate_source: CcFacturadoOtherStream["rate_source"] = null
): CcFacturadoOtherStream[] {
  return [{ currency: "usd", amount, billing_amount: clp, rate: rate_clp, rate_source }];
}
