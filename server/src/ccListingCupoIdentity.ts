/**
 * A listing that states no close (the Lider BCI site's unbilled list) proves itself complete per
 * currency by the bank's cupo identity alone (docs/listing-restate-plan.md «Every listing proves
 * itself per currency»): the site's «cupo utilizado», captured with the listing, equals the last
 * close's facturado on record + the cuotas por facturar + every listed unbilled row, to the coin —
 * the terms the bank cupo check computes for the app (`ccOwedByCurrency`: `facturado`,
 * `installment_remainder`; `ccBankCupoCheck.ts`), with the listing's rows in place of the app's
 * later lines. A currency whose identity holds is proved (the planner's cross-name pass and the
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
  /** Every listed row in the currency, debt-positive, each to its coin. */
  listed: number;
  /** facturado + cuotas por facturar + listed = bank, to the coin: the listing proves the currency complete. */
  holds: boolean;
  /** After the write, a proved currency only: what the app owes in it, and app − bank (0 when the write left them equal). */
  app_owed_after: number | null;
  diff_after: number | null;
  /** A proved listing that left the app's owed off the bank's: a planner fault, reported. */
  fault: boolean;
};

/**
 * The listing's proof by the cupo identity (read before the write): the window start (the app's
 * latest close, statement or provisional — the facturado the identity reads is that close's) and the
 * currencies it proves. No close on record, or no bank cupo in the capture, proves nothing.
 */
export function listingCupoIdentityProof(
  accountId: number,
  opts: {
    /** The listing's observation day (Chile): the app's owed is framed on it. */
    observedYmd: string;
    lines: readonly { currency: string; amount: number }[];
    /** The bank's cupo utilizado per currency, from the same capture. */
    bankUsed: Readonly<Record<string, number>>;
  }
): { windowStartIso: string | null; proof: FeedMirrorProof; identities: ListingCupoIdentity[] } {
  // No cupo from the bank in this capture: nothing to prove against.
  if (Object.keys(opts.bankUsed).length === 0) return { windowStartIso: null, proof: {}, identities: [] };
  const owed = ccOwedByCurrency(accountId, opts.observedYmd);
  if (owed.close_iso == null) return { windowStartIso: null, proof: {}, identities: [] };
  const proof: Record<string, "cupo_identity"> = {};
  const identities: ListingCupoIdentity[] = [];
  for (const currency of Object.keys(opts.bankUsed).sort()) {
    const bank = opts.bankUsed[currency]!;
    const stream = owedStreamIn(owed, currency);
    const listed = roundToCurrency(
      opts.lines.filter((l) => l.currency === currency).reduce((sum, l) => sum + roundToCurrency(l.amount, currency), 0),
      currency
    );
    const holds = sameCoin(roundToCurrency(stream.facturado + stream.installment_remainder + listed, currency), bank, currency);
    if (holds) proof[currency] = "cupo_identity";
    identities.push({
      currency,
      bank_used: bank,
      facturado: stream.facturado,
      cuotas_por_facturar: stream.installment_remainder,
      listed,
      holds,
      app_owed_after: null,
      diff_after: null,
      fault: false,
    });
  }
  return { windowStartIso: owed.close_iso, proof, identities };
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
