/**
 * A pension account that holds its member's whole life (`pension_account_stays`): the stays its certificates proved
 * (`pensionWholeHistory.ts`), on an install where nothing else is on file, as one account of the present manager.
 *
 * Each stay keeps the units and the price its certificate rows print. A change of manager is one row of no money
 * (`pension_manager_change`) on the day the units arrived: those bought less those sold. The value moves by what the
 * two managers' prices did in between, as it did for the member, and no reader sees income, a deposit or a transfer.
 */
import type { PensionAccountCertificatesPayload } from "nw-tracker-contracts";
import { afpDisplayThroughDay, afpDisplayNote, AFP_UNO_DISPLAY_LAG_BUSINESS_DAYS } from "./afpUnoOfficialSync.js";
import { buildAfpDisplaySeries } from "./afpDisplayFrame.js";
import { afpDisplaySeriesKey, afpWholeHistorySeriesKey } from "./afpUnoSeries.js";
import { copyToWholeHistory, pensionStays, type PensionStay } from "./afpWholeHistorySeries.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";
import { HOME_CURRENCY } from "./displayUnits.js";
import { assertFundSeriesClp } from "./fundUnitDaily.js";
import { FLOW_KIND_PENSION_MANAGER_CHANGE } from "./movementFlowType.js";
import { insertMovement } from "./movementWrites.js";
import type { MoveSide } from "./pensionCertificateRows.js";
import { CUOTA_TOLERANCE } from "./pensionLedgerShape.js";
import { readWholeHistory, type WholeHistory, type WholeHistoryStay } from "./pensionWholeHistory.js";
import { officialPensionFundUnits } from "./spAfpFundUnits.js";

type PriceRow = { day: string; unit_value: number; note: string };

/** A manager's price as the account shows it: a day already on file as it is, any other from the official value. */
function displayRows(afp: string, fund: string): PriceRow[] {
  const seriesKey = afpDisplaySeriesKey(afp, fund);
  const official = officialPensionFundUnits(afp, fund);
  const byDay = new Map<string, PriceRow>();
  if (official.length > 0) {
    for (const r of buildAfpDisplaySeries(official, AFP_UNO_DISPLAY_LAG_BUSINESS_DAYS, afpDisplayThroughDay(official, chileCalendarTodayYmd()))) {
      byDay.set(r.day, { day: r.day, unit_value: r.unit_value, note: afpDisplayNote(afp, r) });
    }
  }
  assertFundSeriesClp(seriesKey, "pensionAccountStays");
  const stored = db.prepare(`SELECT day, unit_value, COALESCE(note, '') AS note FROM fund_unit_daily WHERE series_key = ?`).all(seriesKey) as PriceRow[];
  for (const r of stored) byDay.set(r.day, r);
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/** The whole life the certificates state, null when it was all at one manager; throws `NotWhole` when they do not prove it. */
export function wholeHistoryOf(payload: PensionAccountCertificatesPayload, joinedOn: string): WholeHistory | null {
  const official = db.prepare(
    `SELECT DISTINCT afp FROM pension_fund_unit_official WHERE fund = ? AND day >= ? AND day < ? AND ROUND(unit_value * 100) = ROUND(? * 100) ORDER BY afp`
  );
  const asked = new Map<string, string[]>();
  const shown = new Map<string, PriceRow[]>();
  return readWholeHistory({
    manager: payload.manager,
    fromPeriod: payload.movements.map((m) => m.from_period).sort().at(-1)!,
    joinedOn,
    rows: payload.movements.flatMap((m) => m.rows),
    contributions: payload.contributions.rows,
    managersAt: (fund, valor, from, before) => {
      const key = `${fund}|${valor}|${from}`;
      return asked.get(key) ?? asked.set(key, official.pluck().all(fund, from, before, valor) as string[]).get(key)!;
    },
    displayOf: (afp, fund) => shown.get(`${afp}|${fund}`) ?? shown.set(`${afp}|${fund}`, displayRows(afp, fund)).get(`${afp}|${fund}`)!,
  });
}

export type ManagerChange = { from: string; to: string; occurred_on: string; cuotas: number };

const round4 = (n: number) => Math.round(n * 10000) / 10000;

/** The rows that swap one manager's units for the next one's. */
export function managerChanges(stays: readonly WholeHistoryStay[]): ManagerChange[] {
  return stays.slice(1).map((s, i) => {
    const before = stays[i]!;
    if (before.sold_cuotas === null || s.arrived_cuotas === null) throw new Error(`pension: the stay at AFP ${s.afp} has no change of manager before it`);
    return { from: before.afp, to: s.afp, occurred_on: s.from_day, cuotas: round4(s.arrived_cuotas - before.sold_cuotas) };
  });
}

/** Writes the row; a stay on file whose row was deleted names the new one. */
export function insertManagerChange(accountId: number, change: ManagerChange): number {
  const id = insertMovement({
    accountId,
    amount: 0,
    currency: HOME_CURRENCY,
    occurredOn: change.occurred_on,
    note: `Cambio de AFP ${change.from.toUpperCase()} → ${change.to.toUpperCase()}`,
    unitsDelta: change.cuotas,
    flowKind: FLOW_KIND_PENSION_MANAGER_CHANGE,
    evidence: APP_EVIDENCE,
  });
  db.prepare(`UPDATE pension_account_stays SET movement_id = ? WHERE account_id = ? AND afp = ? AND from_day = ? AND movement_id IS NULL`).run(id, accountId, change.to, change.occurred_on);
  return id;
}

/** Records the stays and prices the account by its own series. `changeIds` are the rows of the changes, in order. */
export function writeStays(accountId: number, stays: WholeHistory["stays"], changeIds: readonly number[]): void {
  const present = stays.at(-1)!;
  const seriesKey = afpWholeHistorySeriesKey(present.afp, present.fund);
  const put = db.prepare(
    `INSERT INTO pension_account_stays (account_id, seq, afp, fund, from_day, arrived_cuotas, sold_on, sold_cuotas, movement_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  stays.forEach((s, seq) => put.run(accountId, seq, s.afp, s.fund, s.from_day, s.arrived_cuotas, s.sold_on, s.sold_cuotas, seq === 0 ? null : changeIds[seq - 1]!));
  const price = db.prepare(`INSERT INTO fund_unit_daily (series_key, day, unit_value, note) VALUES (?, ?, ?, ?)`);
  for (const s of stays.slice(0, -1)) {
    for (const r of displayRows(s.afp, s.fund)) {
      if (r.day >= s.from_day && r.day <= s.sold_on!) price.run(seriesKey, r.day, r.unit_value, r.note);
    }
  }
  copyToWholeHistory(present);
  db.prepare(`UPDATE accounts SET fund_series_key = ? WHERE id = ?`).run(seriesKey, accountId);
}

const near = (a: number | null, b: number | null) => (a === null || b === null ? a === b : Math.abs(a - b) < CUOTA_TOLERANCE);

/** Whether the certificates tell the stays on file. */
export function sameStays(onFile: readonly PensionStay[], read: readonly WholeHistoryStay[]): boolean {
  return (
    onFile.length === read.length &&
    onFile.every((s, i) => {
      const r = read[i]!;
      return s.afp === r.afp && s.fund === r.fund && s.from_day === r.from_day && near(s.arrived_cuotas, r.arrived_cuotas) && near(s.sold_cuotas, r.sold_cuotas);
    })
  );
}

/** Whether a side a certificate lists is a change of manager this account already holds inside it. */
export function isInsideAccount(accountId: number, direction: "in" | "out", side: Pick<MoveSide, "occurred_on" | "cuotas">): boolean {
  return pensionStays(accountId).some((s) =>
    direction === "in" ? s.from_day === side.occurred_on && near(s.arrived_cuotas, side.cuotas) : s.sold_on === side.occurred_on && near(s.sold_cuotas, side.cuotas)
  );
}
