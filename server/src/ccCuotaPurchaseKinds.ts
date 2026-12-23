/**
 * Cuota purchases as the Santander card feed types them (2026-09-26, migration 186).
 *
 * The unbilled-movements feed lists a purchase made in cuotas at its full principal and types it
 * in `Descripcion`. The type decides when cuota 1 bills — evidence from every Santander plan on
 * the 2026 statements:
 *   - «CUOTA COMERCIO» (merchant-financed): the purchase cycle's statement prints it as cuota 00/N
 *     and cuota 1 bills at the NEXT close (10 of 10).
 *   - «N/CUOTAS PRECIO CONTADO» / «TRES CUOTAS … CONTADO»: cuota 1 bills at the purchase cycle's
 *     own close (9 of 9).
 * BCI Lider bills «cuota comercio» in the purchase cycle (4 of 4); each issuer's timing is data
 * (`CC_ISSUERS[…].first_cuota`). The BCI listing types no cuotas, so the feed rules only ever see Santander rows.
 *
 * Reading the type and the count out of the feed is ingest's job
 * (`ingest/src/santander/cuotaPurchases.ts`); a listing names the timing canonically
 * (`first_cuota_bills`), mapped back to these kinds by `cardListingLines.ts`.
 */

import { ccIssuerBySlug, type CcFirstCuotaTiming, type CcIssuerSlug } from "./ccIssuers.js";

export type CcCuotaPurchaseKind = "cuota_comercio" | "precio_contado";

/**
 * Billing month of cuota 1 for a purchase of `kind` made in `purchaseCycleMonth` (YYYY-MM) on a
 * card of `issuer`: the issuer's timing for the kind (`CC_ISSUERS[…].first_cuota`).
 */
export function firstCuotaBillingMonth(
  issuer: CcIssuerSlug,
  kind: CcCuotaPurchaseKind,
  purchaseCycleMonth: string
): string {
  return billingMonthForTiming(ccIssuerBySlug(issuer)!.first_cuota[kind], purchaseCycleMonth);
}

/**
 * Billing month of cuota 1 for a purchase converted to cuotas by hand from a line the bank did not
 * type (`cuota_purchase_kind` null): the issuer's timing when it is the same for every kind (a
 * card whose cuota 1 always bills at the next close, `lonestar`), else null — the kind decides and
 * the plan keeps the manual guess (the purchase's own cycle, `purchaseFirstDueYm`).
 */
export function untypedFirstCuotaBillingMonth(issuer: CcIssuerSlug, purchaseCycleMonth: string): string | null {
  const { cuota_comercio, precio_contado } = ccIssuerBySlug(issuer)!.first_cuota;
  return cuota_comercio === precio_contado ? billingMonthForTiming(cuota_comercio, purchaseCycleMonth) : null;
}

function billingMonthForTiming(timing: CcFirstCuotaTiming, purchaseCycleMonth: string): string {
  if (timing === "purchase_cycle") return purchaseCycleMonth;
  const [y, m] = purchaseCycleMonth.split("-").map(Number) as [number, number];
  const next = m === 12 ? { y: y + 1, m: 1 } : { y, m: m + 1 };
  return `${next.y}-${String(next.m).padStart(2, "0")}`;
}
