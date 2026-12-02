/**
 * Card charge lines the app planted before the bank listed the purchase (migration 328,
 * `cc_planted_charge_lines`), and the bank's later listing of the same purchase.
 *
 * A grocery receipt paid with the Lider card writes its line the day of the purchase
 * (`storeReceiptApply.ts`, batch kind `cc_lider_boleta`), a lender's receipt its cuota charge
 * (`mortgagePaymentReceiptsApply.ts`, `cc_lender_receipt`). Both are written under the merchant the
 * bank prints, so when the bank lists the purchase the same day its line dedupes on the one-shot key
 * (or as a fuzzy twin: the lender's name cut by the site). But the bank sometimes lists a purchase on
 * a later posting day: a boleta of Saturday 07/11 (printed 17:06) came back as «EXPRESS LYON,
 * SANTIAGO» 1x.xxx dated Monday 09/11, and imported as a second charge (the bank's cupo was off by
 * exactly that). Other boletas, a Sunday 20:30 one included, were listed on their own day.
 *
 * So a listing row is that purchase when a planted line on the same card has the same currency and
 * amount, a matching merchant (`merchantsMatchForCrossDedupe`) and is dated from
 * `MATCH_WINDOWS.planted_charge` days before the row to the same day: the listing line planner's
 * pass 4a (`cards/listingLinePlan.ts`), one to one, nearest day first, after the rows a line holds by
 * key or wording took theirs. The planted line stays as planted (its receipt names it) and the row is
 * a `planted_charge` skip; the statement settles the line like any bucket line. A row that names the
 * purchase under another name the merchant test does not link (the acquirer's legal name) pairs only
 * in a currency the listing proves complete (pass 5, restated with the bank's wording).
 */
import { db } from "./db.js";

/** Import batch kinds that plant a charge line (never absorbed against themselves). */
export const PLANTED_CHARGE_SOURCES = ["cc_lider_boleta", "cc_lender_receipt"] as const;
export type PlantedChargeSource = (typeof PLANTED_CHARGE_SOURCES)[number];

export function isPlantedChargeSource(kind: string | null | undefined): kind is PlantedChargeSource {
  return kind != null && (PLANTED_CHARGE_SOURCES as readonly string[]).includes(kind);
}

export function recordPlantedChargeLine(lineId: number, accountId: number, source: PlantedChargeSource): void {
  db.prepare(`INSERT OR IGNORE INTO cc_planted_charge_lines (line_id, account_id, source) VALUES (?, ?, ?)`).run(
    lineId,
    accountId,
    source
  );
}

export type PlantedSamePurchase = {
  planted_line_id: number;
  merchant: string | null;
  listing_date: string;
  planted_date: string;
  currency: string;
  amount: number;
};

