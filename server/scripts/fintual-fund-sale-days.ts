/**
 * The withdrawals of Fintual's goals booked on the day they were paid, which the certificado or the published prices prove
 * were sold earlier (`src/fintualUndatedFundSales.ts`): lists each, and with --apply gives the sale its own day, its
 * money in Fintual's peso balance until the payment. New withdrawals are dated by themselves. The certificado's own days are
 * on file once a run has sent one.
 *
 *   npm run fintual:fund-sale-days -w nw-tracker-server
 *   npm run fintual:fund-sale-days -w nw-tracker-server -- --apply [--only=<movement id>,<movement id>]
 *   npm run fintual:fund-sale-days -w nw-tracker-server -- --undo=<movement id>,<movement id>
 *
 * The undo takes the movement ids the list printed (a payment keeps its id) and gives each sale its one row back.
 */
import "../src/expenseAssignmentWrites.js";
import { settleCashOpeningsOfBroker } from "../src/cashOpeningBalances.js";
import { db } from "../src/db.js";
import { fromMinorIn, HOME_CURRENCY } from "../src/displayUnits.js";
import { dateFundSales, provenUndatedFundSales, undateFundSales, undatedFundSales } from "../src/fintualUndatedFundSales.js";

const idsOf = (flag: string) => process.argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1).split(",").map(Number);
const undo = idsOf("--undo");
if (undo != null) {
  const taken = db.transaction(() => {
    const n = undateFundSales(undo);
    settleCashOpeningsOfBroker("fintual");
    return n;
  })();
  console.log(`${taken} back on the day of their payment`);
  process.exit(0);
}
const only = idsOf("--only");
const proven = provenUndatedFundSales();
const chosen = only == null ? proven : proven.filter((s) => s.movement_ids.some((id) => only.includes(id)));
const unknown = (only ?? []).filter((id) => !chosen.some((s) => s.movement_ids.includes(id)));
if (unknown.length > 0) throw new Error(`not a withdrawal with a proven earlier sale: movement ${unknown.join(", ")}`);
for (const s of chosen) {
  const year = s.sold_on.slice(0, 4) === s.booked_on.slice(0, 4) ? "" : "  ANOTHER TAX YEAR";
  console.log(`movement ${s.movement_ids.join("+")}  ${s.goal}  ${fromMinorIn(s.amount_minor, HOME_CURRENCY)} ${HOME_CURRENCY}  ${s.units} cuotas: booked ${s.booked_on}, sold ${s.sold_on} (${s.basis})${year}`);
}
const unproven = undatedFundSales().filter((s) => s.basis === "payment").length;
console.log(`${chosen.length} withdrawal(s) with a proven earlier sale; ${unproven} whose day nothing on file proves, left as they are`);
if (!process.argv.includes("--apply")) console.log("report only: nothing was written (pass --apply)");
else {
  db.transaction(() => {
    dateFundSales(chosen);
    settleCashOpeningsOfBroker("fintual");
  })();
  console.log(`${chosen.length} dated`);
}
