/**
 * What banks paid for deposits and savings in a window, as the ledger knows it: the term-deposit
 * periods that ended in it (`termDepositPeriods.ts`) and the credits marked as interest on savings
 * accounts (`movement_interest_parts`), with what the ledger cannot say. Which accounts count is
 * their kind or their marks, never a bank's name. No factor and no code.
 */
import { accountKindSlugForAccountId } from "../accountBucket.js";
import type { DateWindow } from "../dateWindow.js";
import { isHomeCurrency } from "../displayUnits.js";
import { HOUSING_SAVINGS_KIND } from "../monthPrecisionAccountKinds.js";
import { termDepositPeriods, unknownTouches, type PaidDepositPeriod, type UnknownDepositInterest } from "../termDepositPeriods.js";
import { interestFacts, type InterestFact } from "./interest.js";

export type BankInterestUnknown =
  | UnknownDepositInterest
  /** A savings credit not marked as either part, or interest in another currency than pesos. */
  | { reason: "unmarked" | "currency"; deposit_number: null; from: string; to: string };

export type BankInterestFacts = { deposits: PaidDepositPeriod[]; savings: InterestFact[]; unknown: BankInterestUnknown[] };

export function bankInterestFacts(window: DateWindow, today: string): BankInterestFacts {
  const through = window.throughYmd < today ? window.throughYmd : today;
  const periods = termDepositPeriods(today);
  const credits = interestFacts({ fromYmd: window.fromYmd, throughYmd: through });
  const on = (reason: "unmarked" | "currency", f: InterestFact): BankInterestUnknown => ({ reason, deposit_number: null, from: f.date, to: f.date });
  const marked = credits.filter((f) => f.part === "interest");
  return {
    deposits: periods.paid.filter((p) => p.end_on >= window.fromYmd && p.end_on <= through),
    savings: marked.filter((f) => isHomeCurrency(f.currency)),
    unknown: [
      ...periods.unknown.filter((u) => unknownTouches(u, window, today)),
      ...marked.filter((f) => !isHomeCurrency(f.currency)).map((f) => on("currency", f)),
      ...credits.filter((f) => f.part == null && accountKindSlugForAccountId(f.accountId) === HOUSING_SAVINGS_KIND).map((f) => on("unmarked", f)),
    ],
  };
}
