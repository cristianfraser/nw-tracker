/**
 * A retiro written from its mail before the bank listed it, whose credit the bank then lists as several
 * of one day (it caps a transfer). No single row matches the transfer leg, so the credits were imported
 * beside it and the money counted twice. Run after every import of a bank document: the
 * credits that add up to an unconfirmed retiro (`findSplitBankCredits`, the rule of the other arrival
 * order) become its transfers and the mail-written one goes, which leaves the rows an install that had
 * the credits first has. It reads what is stored, so it also repairs a ledger that holds both.
 *
 * Only once the bank's documents cover the retiro's posting days: until then its one whole credit may
 * still arrive, and two unrelated credits may add up to it. Whatever else could be the money leaves it
 * to a person, through the overdue check.
 */
import { chileCalendarTodayYmd } from "./chileDate.js";
import { transferDayOfLine } from "./bankLineDay.js";
import { listedRowFoldConflict } from "./checkingCartolaRestate.js";
import { db } from "./db.js";
import { joinFundSale, recordFundSale, soldFromAccountSql } from "./fintualFundSaleRows.js";
import { settleFundSales } from "./fintualFundSales.js";
import { listUnconfirmedSyntheticRetiros, type OverdueSyntheticRetiro } from "./fintualSyntheticRetiros.js";
import { findSplitBankCredits, matchRetiroCredits, promoteSplitCredits, type SplitCredit } from "./fintualWithdrawalPairing.js";
import { keepEvidenceAsHistory } from "./flows/flowEvidence.js";
import { movementArrival, movementArrivesAs } from "./flows/flowFirstSeen.js";
import { mergeFlowInto } from "./flows/flowIdentity.js";
import { deleteMovements, movementWrite, repointMovementReferences } from "./movementWrites.js";

type WrittenRetiro = { from_account_id: number; to_account_id: number; note: string | null; units: string | null; flow_id: number };

export type SplitRetiro = OverdueSyntheticRetiro & { parts: SplitCredit[] };
export type UnlistedRetiro = OverdueSyntheticRetiro & { why: string };

function writtenRetiro(movementId: number): WrittenRetiro {
  const row = db
    .prepare(`SELECT ${soldFromAccountSql("m")} AS from_account_id, to_account_id, note, CAST(units_delta AS TEXT) AS units, flow_id FROM movements m WHERE id = ?`)
    .get(movementId) as { [K in keyof WrittenRetiro]: WrittenRetiro[K] | null } | undefined;
  if (row?.from_account_id == null || row.to_account_id == null || row.flow_id == null) {
    throw new Error(`mail-written retiro ${movementId}: not a transfer with its flow`);
  }
  return { ...row, from_account_id: row.from_account_id, to_account_id: row.to_account_id, flow_id: row.flow_id };
}

const flowOf = (movementId: number): number => (db.prepare(`SELECT flow_id FROM movements WHERE id = ?`).get(movementId) as { flow_id: number }).flow_id;

/** Whether a tax settlement holds the row: it moves only to a row of the same pesos, which no part is. */
const settlementNames = (movementId: number): boolean =>
  db.prepare(`SELECT 1 FROM f22_settlements WHERE movement_id = @id UNION ALL SELECT 1 FROM us_f1040_settlements WHERE movement_id = @id`).get({ id: movementId }) !== undefined;

/** The overdue retiros: the ones the bank received in parts, and the ones no document lists, each with why. */
export function judgeOverdueRetiros(today = chileCalendarTodayYmd()): { split: SplitRetiro[]; unlisted: UnlistedRetiro[] } {
  // One not due yet may be the owner of the same credits: it counts among the claims.
  const open = listUnconfirmedSyntheticRetiros(today).map(({ overdue, ...o }) => ({ o, overdue, ends: writtenRetiro(o.movement_id) }));
  const wholes = matchRetiroCredits(open.map(({ o, ends }) => ({ account_id: ends.to_account_id, amount: o.amount_clp, paid_on: o.paid_on, from: ends.from_account_id, message_id: o.message_id })));
  const found = open.map(({ o, overdue, ends }, i) => ({ o, overdue, parts: findSplitBankCredits(ends.to_account_id, o.amount_clp, o.paid_on), whole: wholes[i] }));
  const claims = new Map<number, number>();
  for (const { parts } of found) if (Array.isArray(parts)) for (const c of parts) claims.set(c.id, (claims.get(c.id) ?? 0) + 1);
  const split: SplitRetiro[] = [];
  const unlisted: UnlistedRetiro[] = [];
  for (const { o, overdue, parts, whole } of found) {
    if (!overdue) continue;
    const ids = Array.isArray(parts) ? parts.map((c) => c.id).join(", ") : "";
    if (whole === "ambiguous") unlisted.push({ ...o, why: "several credits of its pesos may be it, or it and another retiro share one" });
    else if (whole != null) unlisted.push({ ...o, why: `credit ${whole.id} of its pesos is on file beside it` });
    else if (parts === "ambiguous") unlisted.push({ ...o, why: "several groups of credits add up to it" });
    else if (parts == null) unlisted.push({ ...o, why: "no credit or group of credits of one day is its pesos" });
    else if (parts.some((c) => claims.get(c.id) !== 1)) unlisted.push({ ...o, why: `credits ${ids} add up to it and to another retiro` });
    else {
      const conflict = settlementNames(o.movement_id)
        ? "a tax settlement names the retiro's movement"
        : listedRowFoldConflict(writtenRetiro(o.movement_id).flow_id, flowOf(parts[0]!.id), false, db);
      if (conflict != null) unlisted.push({ ...o, why: `credits ${ids} add up to it, but ${conflict}` });
      else split.push({ ...o, parts });
    }
  }
  return { split, unlisted };
}

/** Puts the bank's credits in the place of each retiro {@link judgeOverdueRetiros} finds in parts; returns those. */
export function settleSplitRetiros(today = chileCalendarTodayYmd()): SplitRetiro[] {
  const { split } = judgeOverdueRetiros(today);
  if (split.length === 0) return [];
  return movementWrite(() =>
    db.transaction(() => {
      for (const r of split) {
        const sale = joinFundSale(r.movement_id);
        const written = writtenRetiro(r.movement_id);
        const kept = promoteSplitCredits(r.parts, {
          fromAccountId: written.from_account_id,
          toAccountId: written.to_account_id,
          note: written.note,
          units: written.units,
          occurredOn: transferDayOfLine(r.parts[0]!.occurred_on, r.paid_on),
        });
        // The mail had told of all of it, whichever credit brought it.
        for (const c of r.parts) movementArrivesAs(c.id, movementArrival(r.movement_id));
        // What hangs off the mail-written row (its send time, a landed arrival, the user's marks) follows the first credit.
        mergeFlowInto(written.flow_id, flowOf(kept), "from");
        keepEvidenceAsHistory(db, "movements", r.movement_id);
        db.prepare(`UPDATE movement_event_times SET movement_id = ? WHERE movement_id = ? AND NOT EXISTS (SELECT 1 FROM movement_event_times WHERE movement_id = ?)`).run(kept, r.movement_id, kept);
        repointMovementReferences(r.movement_id, kept);
        deleteMovements([r.movement_id]);
        if (sale != null) recordFundSale(sale, r.parts.map((c) => c.id));
        console.log(`retiro of ${r.paid_on} (movement ${r.movement_id}) reached the bank as ${describeParts(r)}: they are its transfers now`);
      }
      settleFundSales();
      return split;
    })()
  );
}

export function describeParts(r: SplitRetiro): string {
  return `credits ${r.parts.map((c) => c.id).join(", ")} of ${r.parts[0]!.occurred_on}`;
}
