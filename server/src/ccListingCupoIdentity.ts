/**
 * A listing that states no close (the Lider BCI site's unbilled list) proves itself complete per
 * currency by the bank's cupo identity alone (docs/history/listing-restate-plan.md «Every listing proves
 * itself per currency»): the site's «cupo utilizado», captured with the listing, equals the last
 * close's facturado on record + the cuotas por facturar + the listed rows the app counts once the
 * listing is written, to the coin — the terms the bank cupo check computes for the app
 * (`ccOwedByCurrency`: `facturado`, `installment_remainder`, the open cycle's lines; `ccBankCupoCheck.ts`),
 * with the listing's rows in place of the app's later lines. Which rows those are is the listing
 * line plan's (`listingRowsCountedOnOpenCycle`): the Lider site re-lists each billed cuota of a plan
 * at its purchase day, a row the plan's remainder already carries, never counted twice. A currency whose identity holds is proved (the planner's cross-name pass and the
 * mirror run in it); one whose identity does not hold proves nothing.
 *
 * After the write the same identity is read against the app (`ccOwedTotalIn`, the cupo check's
 * figure): a proved listing that leaves the app's owed off the bank's is a planner fault, reported,
 * never thrown (the bank's figure can lag its list by minutes, and the import runs every hour).
 *
 * Its own module because it reads the app's owed figure (`ccOwedByCurrency`), which reaches the
 * statement reconcile that imports the card writers.
 */
import { ccOwedByCurrency, ccOwedTotalIn, owedStreamIn } from "./ccOwedByCurrency.js";
import { ymCompare } from "./calendarMonth.js";
import { roundToCurrency } from "./displayUnits.js";
import { sameCoin } from "./matching/money.js";
import type { FeedMirrorProof } from "./ccFeedMirror.js";

/** One currency's identity, before the write and (when it held) against the app after it. */
export type ListingCupoIdentity = {
  currency: string;
  bank_used: number;
  /** The latest closed facturación's billed figure in the currency, on record. */
  facturado: number;
  /** The currency's plan cuotas no close has billed yet. */
  cuotas_por_facturar: number;
  /** The listed rows the app counts once they are written, in the currency, each to its coin (`listingCupoIdentities`). */
  listed: number;
  /** facturado + cuotas por facturar + listed = bank, to the coin: the listing proves the currency complete. */
  holds: boolean;
  /** After the write, a proved currency only: what the app owes in it, and app − bank (0 when the write left them equal). */
  app_owed_after: number | null;
  diff_after: number | null;
  /** A proved listing that left the app's owed off the bank's: a planner fault, reported. */
  fault: boolean;
};

/** The app's side of the identity per currency the bank reported a cupo in, read before the write. */
export type ListingCupoIdentityTerms = {
  /** The app's latest close (statement or provisional): the listing's window start, whose facturado the identity reads. */
  windowStartIso: string;
  /** Its billing month: a row filed under it or earlier is the closed bill's, not counted (`ccOwedByCurrency`). */
  closedBillingMonth: string | null;
  terms: { currency: string; bank_used: number; facturado: number; cuotas_por_facturar: number }[];
};

/**
 * The terms of the listing's proof by the cupo identity (read before the write): the window start and,
 * per currency, the bank's cupo with the app's facturado and cuotas por facturar. No close on record,
 * or no bank cupo in the capture, proves nothing (null).
 */
export function listingCupoIdentityTerms(
  accountId: number,
  opts: {
    /** The listing's observation day (Chile): the app's owed is framed on it. */
    observedYmd: string;
    /** The bank's cupo utilizado per currency, from the same capture. */
    bankUsed: Readonly<Record<string, number>>;
  }
): ListingCupoIdentityTerms | null {
  // No cupo from the bank in this capture: nothing to prove against.
  if (Object.keys(opts.bankUsed).length === 0) return null;
  const owed = ccOwedByCurrency(accountId, opts.observedYmd);
  if (owed.close_iso == null) return null;
  return {
    windowStartIso: owed.close_iso,
    closedBillingMonth: owed.last_closed_billing_month,
    terms: Object.keys(opts.bankUsed)
      .sort()
      .map((currency) => {
        const stream = owedStreamIn(owed, currency);
        return { currency, bank_used: opts.bankUsed[currency]!, facturado: stream.facturado, cuotas_por_facturar: stream.installment_remainder };
      }),
  };
}

/**
 * The identity per currency over the rows the app will count once the listing is written
 * (`listingRowsCountedOnOpenCycle`: the listing line plan's outcomes — a re-listed cuota of a plan, a
 * statement line's row, a repeat or a pending listing beside its posted row are not counted, as the
 * app does not count them), each to its coin, leaving out a row filed under the closed bill: the
 * currencies it proves.
 */
export function listingCupoIdentities(
  t: ListingCupoIdentityTerms,
  counted: readonly { currency: string; amount: number; bucket_month: string }[]
): { proof: FeedMirrorProof; identities: ListingCupoIdentity[] } {
  const proof: Record<string, "cupo_identity"> = {};
  const identities = t.terms.map((term): ListingCupoIdentity => {
    const { currency } = term;
    const listed = roundToCurrency(
      counted
        .filter((r) => r.currency === currency && (t.closedBillingMonth == null || ymCompare(r.bucket_month, t.closedBillingMonth) > 0))
        .reduce((sum, r) => sum + roundToCurrency(r.amount, currency), 0),
      currency
    );
    const holds = sameCoin(roundToCurrency(term.facturado + term.cuotas_por_facturar + listed, currency), term.bank_used, currency);
    if (holds) proof[currency] = "cupo_identity";
    return { ...term, listed, holds, app_owed_after: null, diff_after: null, fault: false };
  });
  return { proof, identities };
}

/** The identities that held, read against the app after the write (see the module doc). */
export function checkListingCupoIdentityAfterWrite(
  accountId: number,
  observedYmd: string,
  identities: readonly ListingCupoIdentity[]
): ListingCupoIdentity[] {
  if (!identities.some((i) => i.holds)) return [...identities];
  const owed = ccOwedByCurrency(accountId, observedYmd);
  return identities.map((i) => {
    if (!i.holds) return i;
    const app = ccOwedTotalIn(owed, i.currency);
    const diff = roundToCurrency(app - i.bank_used, i.currency) || 0;
    return { ...i, app_owed_after: app, diff_after: diff, fault: diff !== 0 };
  });
}
