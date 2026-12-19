/**
 * The client's accounts at a US bank, read as data: a dollar account declared in
 * `bank_account_numbers` under an issuer listed in `US_BANK_ISSUERS` (`taxFacts/payers.ts`, beside
 * the brokers domiciled abroad). Their interest (`savings_earnings` rows) is US-source interest:
 * line 2b of the 1040 (`us1040/draft.ts`) and «otras rentas de fuente extranjera» on the F22
 * (`f22/foreignIncome.ts`). Never a name match.
 */
import { sumInCurrency } from "./displayUnits.js";
import { interestFacts } from "./taxFacts/interest.js";
import { isUsBankDollarPayer } from "./taxFacts/payers.js";

export type UsBankInterestLine = { date: string; movementId: number; accountId: number; usd: number };
export type UsBankInterest = { lines: UsBankInterestLine[]; usd: number };

/** The interest the US bank accounts paid in `year` (every `savings_earnings` row on them, in dollars; another currency throws). */
export function usBankInterestForYear(year: number): UsBankInterest {
  const lines = interestFacts({ fromYmd: `${year}-01-01`, throughYmd: `${year}-12-31` })
    .filter((f) => f.payers.some(isUsBankDollarPayer))
    .map((f): UsBankInterestLine => {
      if (f.currency !== "usd") throw new Error(`US bank interest: movement ${f.movementId} is in ${f.currency}, expected dollars`); // convention-ok: a US bank account pays dollar interest
      return { date: f.date, movementId: f.movementId, accountId: f.accountId, usd: f.amount };
    });
  return { lines, usd: sumInCurrency(lines.map((l) => l.usd), "usd") }; // convention-ok: checked dollars above
}
