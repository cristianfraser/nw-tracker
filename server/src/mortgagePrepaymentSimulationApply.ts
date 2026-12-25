/**
 * `mortgage.prepayment_simulation` v1: a lender's simulation of a prepayment, stored once whatever
 * mail repeats it. It writes no payment and needs no loan on file: which loan it is of and which
 * bank debit may have paid it are decided when the expense links sync (`loanCapitalPayments.ts`).
 */
import { PREPAYMENT_SIMULATION_ROUNDING_COINS, type MortgagePrepaymentSimulationApplyDetails, type MortgagePrepaymentSimulationPayload } from "nw-tracker-contracts";
import { db } from "./db.js";
import { isLoadedCurrency, toMinorIn } from "./displayUnits.js";
import { IngestRefusal } from "./ingestReceiver.js";
import { loanOfSimulation } from "./loanCapitalPayments.js";

export function applyMortgagePrepaymentSimulation(p: MortgagePrepaymentSimulationPayload, messageId: string): MortgagePrepaymentSimulationApplyDetails {
  for (const code of [p.loan_currency, p.payment_currency]) {
    if (!isLoadedCurrency(code)) throw new IngestRefusal("unknown_currency", `mortgage.prepayment_simulation: no currency ${code} is on file`);
  }
  const loan = (v: number) => toMinorIn(v, p.loan_currency);
  const pay = (v: number) => toMinorIn(v, p.payment_currency);
  const parts = pay(p.capital) + pay(p.commission) + pay(p.interest) + pay(p.other) + pay(p.unpaid);
  if (Math.abs(parts - pay(p.total)) > PREPAYMENT_SIMULATION_ROUNDING_COINS) {
    throw new IngestRefusal("invalid_payload", `mortgage.prepayment_simulation of ${p.quoted_on}: its rows add up to ${parts}, not to its total of ${pay(p.total)}`);
  }
  const identity = [p.lender, p.credit_number, p.quoted_on, p.kind, loan(p.capital_loan), pay(p.total)] as const;
  const inserted = db
    .prepare(
      `INSERT INTO mortgage_prepayment_simulations (lender, credit_number, quoted_on, kind, capital_loan_minor, total_minor,
         loan_currency, original_loan_minor, payment_currency, capital_minor, commission_minor, interest_minor, other_minor, unpaid_minor, message_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (lender, credit_number, quoted_on, kind, capital_loan_minor, total_minor) DO NOTHING`
    )
    .run(...identity, p.loan_currency, loan(p.original_loan), p.payment_currency, pay(p.capital), pay(p.commission), pay(p.interest), pay(p.other), pay(p.unpaid), messageId);
  const { id } = db
    .prepare(
      `SELECT id FROM mortgage_prepayment_simulations
       WHERE lender = ? AND credit_number = ? AND quoted_on = ? AND kind = ? AND capital_loan_minor = ? AND total_minor = ?`
    )
    .get(...identity) as { id: number };
  return { simulation_id: id, outcome: inserted.changes > 0 ? "stored" : "on_file", loan_account_id: loanOfSimulation(p) };
}
