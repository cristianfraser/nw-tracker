/**
 * The AFC's commission, booked ahead of its cartola (`unemployment_fund_provisional_fees`, migration
 * 469). The AFC deducts its commission in cuotas during the year and states it only in the cartola,
 * months later; its stated balance shows it at once, as cuotas the ledger still counts. A balance
 * read books that difference as a `cash_fee` movement marked provisional, one row per step, so the
 * ledger's cuotas are the AFC's. The import of a cartola deletes the provisional rows dated through
 * its closing before it measures its own true-up; later rows stay.
 *
 * What keeps a provisional row from hiding something else (`provisionalFeeStep`):
 * - two reads priced on different days state the same cuotas, so the difference is not the pricing
 *   day or a read taken while the AFC was updating;
 * - both name the ledger's last contribution month as credited;
 * - the ledger is above the AFC. A missing contribution leaves it below;
 * - the `cuotas` check agrees, and that check leaves the provisional rows out of the ledger
 *   (`unemploymentFundBalanceApply.ts`): together they never exceed its band, and past it the check
 *   notifies as if none had been booked.
 */
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { afpCuotasCumulativeThroughDate } from "./afpUnoValuation.js";
import { db } from "./db.js";
import { movementArrival, type FlowArrival } from "./flows/flowFirstSeen.js";
import { deleteMovements, insertMovement } from "./movementWrites.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const round4 = (x: number): number => Math.round(x * 10_000) / 10_000;

/** A stated balance in cuotas, at the valor cuota of the day the AFC priced it. */
export type StatedCuotas = { price_day: string; pesos: number; unit_value: number; contribution_month: string | null };

/**
 * The commission in cuotas (4 decimals) two reads show beyond the ledger, or null. The stated
 * balance is whole pesos, so each read is known to a peso's worth of cuotas: differences within
 * that are none.
 */
export function provisionalFeeStep(input: {
  read: StatedCuotas;
  earlier: StatedCuotas;
  /** The ledger's cuotas with the provisional rows already booked. */
  ledger_cuotas: number;
  ledger_month: string | null;
}): number | null {
  const { read, earlier, ledger_cuotas, ledger_month } = input;
  if (earlier.price_day >= read.price_day) throw new Error(`unemployment fund: reads priced on ${earlier.price_day} and ${read.price_day} are not two days in order`);
  if (ledger_month == null || read.contribution_month !== ledger_month || earlier.contribution_month !== ledger_month) return null;
  const tolerance = 1 / read.unit_value + 1 / earlier.unit_value;
  const stated = read.pesos / read.unit_value;
  if (Math.abs(stated - earlier.pesos / earlier.unit_value) > tolerance) return null;
  const step = round4(ledger_cuotas - stated);
  return step > tolerance ? step : null;
}

type ProvisionalRow = { id: number; occurred_on: string; units_delta: number };

function provisionalRowsThrough(accountId: number, ymd: string): ProvisionalRow[] {
  return db
    .prepare(
      `SELECT m.id, m.occurred_on, m.units_delta FROM unemployment_fund_provisional_fees p
         JOIN movements m ON m.id = p.movement_id WHERE m.account_id = ? AND m.occurred_on <= ? ORDER BY m.id`
    )
    .all(accountId, ymd) as ProvisionalRow[];
}

const cuotasOf = (rows: readonly ProvisionalRow[]): number => round4(rows.reduce((sum, r) => sum - r.units_delta, 0));

/** The newest day through `ymd` a withdrawal left the account with no cuotas; null when none did. */
function lastEmptiedDay(accountId: number, ymd: string): string | null {
  const days = db
    .prepare(`SELECT DISTINCT occurred_on FROM movements WHERE (from_account_id = ? OR (account_id = ? AND units_delta < 0)) AND occurred_on <= ? ORDER BY occurred_on DESC`)
    .pluck()
    .all(accountId, accountId, ymd) as string[];
  return days.find((day) => round4(afpCuotasCumulativeThroughDate(accountId, day)) <= 0) ?? null;
}

/**
 * The provisional commission the ledger's cuotas at `ymd` are short of, in cuotas (positive). A
 * withdrawal that emptied the account took whatever was left, so the rows before it count no more.
 */
export function provisionalFeeCuotasAt(accountId: number, ymd: string): number {
  const rows = provisionalRowsThrough(accountId, ymd);
  if (rows.length === 0) return 0;
  const emptied = lastEmptiedDay(accountId, ymd);
  return cuotasOf(emptied == null ? rows : rows.filter((r) => r.occurred_on > emptied));
}

/**
 * Books one step, dated on the earlier read's price day: the first day the difference is known to
 * have stood, so that a cartola closing after it replaces it.
 */
export function insertProvisionalFee(accountId: number, readId: number, step: number, earlier: StatedCuotas, read: StatedCuotas): { movement_id: number; cuotas: number; amount_clp: number } {
  const amount = Math.round(step * earlier.unit_value);
  const movementId = insertMovement({
    accountId,
    amount: -amount,
    currency: HOME_CURRENCY,
    occurredOn: earlier.price_day,
    note: `AFC comisión provisional · saldo informado $${read.pesos} ÷ ${read.unit_value} (${read.price_day}); la reemplaza la próxima cartola`,
    unitsDelta: -step,
    flowKind: "cash_fee",
    evidence: APP_EVIDENCE,
  });
  db.prepare(`INSERT INTO unemployment_fund_provisional_fees (movement_id, read_id) VALUES (?, ?)`).run(movementId, readId);
  return { movement_id: movementId, cuotas: step, amount_clp: amount };
}

/** Deletes the provisional rows a cartola closing on `closingYmd` states itself; returns what they had arrived as, for its true-ups. */
export function deleteProvisionalFeesThrough(accountId: number, closingYmd: string): { rows: number; cuotas: number; arrivals: { on: string; arrival: FlowArrival }[] } {
  const rows = provisionalRowsThrough(accountId, closingYmd);
  const arrivals = rows.map((r) => ({ on: r.occurred_on, arrival: movementArrival(r.id) }));
  return { arrivals, rows: deleteMovements(rows.map((r) => r.id)), cuotas: cuotasOf(rows) };
}

/** Every provisional commission row, for the flows lists. */
export function provisionalFeeMovementIds(): ReadonlySet<number> {
  return new Set(db.prepare(`SELECT movement_id FROM unemployment_fund_provisional_fees`).pluck().all() as number[]);
}
