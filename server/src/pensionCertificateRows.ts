/**
 * Which rows of the movements certificates are the fund manager's own, and which of them moved money
 * between two funds. Pure: the caller reads the prices.
 *
 * A certificate asked for in full repeats the account's whole life, the years at earlier managers
 * included, in those managers' units and prices, and names no manager. The price says whose a row is: the
 * manager's own is in its series, an earlier one's is another manager's official value. What the earlier
 * ones left is the arrival (110710), so their rows are counted and dropped.
 *
 * A change of fund inside the manager is a debit in one fund and a credit of the same pesos in another, of
 * one período. It is paired only when one debit and one credit fit each other and nothing else.
 */
import type { PensionMovement } from "nw-tracker-contracts";
import {
  ARRIVAL_CODE,
  CUOTA_TOLERANCE,
  certificateRowPriceWindow,
  DEPARTURE_CODE,
  firstVisibleDayOfValue,
  SINGLE_FUND_CODES,
} from "./pensionLedgerShape.js";

export type FundCertificate = {
  fund: string;
  rows: readonly PensionMovement[];
  /** The fund's display series, whole. */
  series: readonly { day: string; unit_value: number }[];
  /** Whether another manager's official value of the fund was this, on a day of the window. */
  isAnotherManagersPrice: (valor: number, fromDay: string, beforeDay: string) => boolean;
};

export type DatedRow = PensionMovement & { day: string | null };
/** One side of a move, on the day its price shows. */
export type MoveSide = { fund: string; period: string; occurred_on: string; pesos: number; cuotas: number; valor_cuota: number };
export type FundSwitch = { out: MoveSide; in: MoveSide };

export type ReadCertificates = {
  /** The manager's own rows of each fund that stay in it, moves between funds and managers left out. */
  own: Map<string, PensionMovement[]>;
  earlier: Map<string, number>;
  switches: FundSwitch[];
  arrivals: MoveSide[];
  departures: MoveSide[];
  /** What earlier managers' certificates rows say left them: the evidence an arrival is matched by. */
  earlierDepartures: Omit<MoveSide, "occurred_on">[];
  /** Moves with a side whose price is not published yet. */
  pendingMoves: { fund: string; period: string; pesos: number; cuotas: number; valor_cuota: number }[];
  problems: string[];
};

function dayOf(c: FundCertificate, r: PensionMovement): string | null {
  const w = certificateRowPriceWindow(r.period);
  return firstVisibleDayOfValue(c.series, r.valor_cuota, w.fromDay, w.beforeDay);
}

const signed = (r: PensionMovement, n: number) => (r.direction === "credit" ? n : -n);

export function readCertificates(
  manager: string,
  certificates: readonly FundCertificate[],
  /** Whether anything of this manager before a day is on file: if not, only its last stay is read, what came before is the arrival. */
  onFileBefore: (day: string) => boolean
): ReadCertificates {
  const out: ReadCertificates = {
    own: new Map(),
    earlier: new Map(),
    switches: [],
    arrivals: [],
    departures: [],
    earlierDepartures: [],
    pendingMoves: [],
    problems: [],
  };
  const changedManager = certificates.some((c) => c.rows.some((r) => r.code === ARRIVAL_CODE || r.code === DEPARTURE_CODE));
  const isEarlier = (c: FundCertificate, r: PensionMovement) => {
    const w = certificateRowPriceWindow(r.period);
    return changedManager && c.isAnotherManagersPrice(r.valor_cuota, w.fromDay, w.beforeDay);
  };
  const dated = certificates.map((c) => ({ c, rows: c.rows.map((r) => ({ row: r, day: dayOf(c, r), earlier: isEarlier(c, r) })) }));
  const all = dated.flatMap((d) => d.rows);
  const ownDays = (code: string) => all.filter((x) => x.row.code === code && x.day !== null && !x.earlier).map((x) => x.day!).sort();
  const lastArrival = ownDays(ARRIVAL_CODE).at(-1);
  // A member who left and came back: the first stay is before what the last arrival brought.
  const leftBefore = lastArrival !== undefined && !onFileBefore(lastArrival) ? ownDays(DEPARTURE_CODE).filter((d) => d < lastArrival).at(-1) : undefined;

  const ownRows: DatedRow[] = [];
  for (const { c, rows } of dated) {
    out.own.set(c.fund, []);
    let earlier = 0;
    const seriesFrom = c.series[0]?.day;
    const seriesTo = c.series.at(-1)?.day;
    for (const { row, day, earlier: another } of rows) {
      const { beforeDay } = certificateRowPriceWindow(row.period);
      if (day !== null && !(another && lastArrival !== undefined && day < lastArrival) && !(leftBefore !== undefined && day <= leftBefore)) {
        ownRows.push({ ...row, day });
      } else if (another || day !== null || (seriesFrom !== undefined && beforeDay <= seriesFrom)) {
        // Another manager's, an earlier stay's, or older than the fund's first price: in what was held before.
        earlier += 1;
        if (another && row.code === DEPARTURE_CODE) {
          out.earlierDepartures.push({ fund: c.fund, period: row.period, pesos: row.pesos, cuotas: row.cuotas, valor_cuota: row.valor_cuota });
        }
      } else if (seriesTo === undefined || beforeDay > seriesTo) {
        ownRows.push({ ...row, day: null });
      } else if (row.cuotas > 0) {
        out.problems.push(
          `período ${row.period}: the valor cuota ${row.valor_cuota} of «${row.code} ${row.description}» is not one of AFP ${manager.toUpperCase()}'s fund ${c.fund}${changedManager ? " nor another manager's" : ""}`
        );
      }
    }
    out.earlier.set(c.fund, earlier);
  }

  const taken = new Set<DatedRow>();
  const moved = ownRows.filter((r) => r.cuotas > 0 && !SINGLE_FUND_CODES.has(r.code));
  const fits = (a: DatedRow, b: DatedRow) =>
    a.fund !== b.fund && a.direction !== b.direction && a.period === b.period && Math.abs(a.pesos - b.pesos) <= 1;
  const side = (r: DatedRow, day: string): MoveSide => ({
    fund: r.fund, period: r.period, occurred_on: day, pesos: r.pesos, cuotas: r.cuotas, valor_cuota: r.valor_cuota,
  });
  const pend = (r: DatedRow) =>
    out.pendingMoves.push({ fund: r.fund, period: r.period, pesos: signed(r, r.pesos), cuotas: signed(r, r.cuotas), valor_cuota: r.valor_cuota });
  for (const debit of moved.filter((r) => r.direction === "debit")) {
    const credits = moved.filter((r) => fits(debit, r));
    const credit = credits[0];
    if (!credit) continue;
    if (credits.length > 1 || moved.filter((r) => fits(credit, r)).length > 1) {
      out.problems.push(`período ${debit.period}: ${debit.pesos} pesos left fund ${debit.fund} and more than one row could be the other side (${debit.code} ${debit.description})`);
      continue;
    }
    taken.add(debit).add(credit);
    if (debit.day !== null && credit.day !== null) out.switches.push({ out: side(debit, debit.day), in: side(credit, credit.day) });
    else {
      pend(debit);
      pend(credit);
    }
  }
  for (const r of ownRows) {
    if (taken.has(r)) continue;
    if (r.code === ARRIVAL_CODE || r.code === DEPARTURE_CODE) {
      if (r.cuotas === 0) continue;
      if (r.day === null) pend(r);
      else {
        const sides = r.code === ARRIVAL_CODE ? out.arrivals : out.departures;
        // Two of one day are two when their cuotas differ (a balance in two funds); two alike cannot be told apart.
        if (sides.some((s) => s.fund === r.fund && s.occurred_on === r.day && Math.abs(s.cuotas - r.cuotas) < CUOTA_TOLERANCE)) {
          out.problems.push(`período ${r.period}: fund ${r.fund} has two rows of ${r.cuotas} cuotas that ${r.code === ARRIVAL_CODE ? "came from" : "went to"} another manager on ${r.day} (${r.code} ${r.description}), and nothing tells one from the other`);
        }
        sides.push(side(r, r.day));
      }
      continue;
    }
    if (certificates.length > 1 && r.direction === "debit" && r.cuotas > 0 && !SINGLE_FUND_CODES.has(r.code)) {
      out.problems.push(`período ${r.period}: fund ${r.fund} lost ${r.cuotas} cuotas to «${r.code} ${r.description}», a movement the app does not know, and no other fund received them`);
      continue;
    }
    const { day: _day, ...row } = r;
    out.own.get(r.fund)!.push(row);
  }
  return out;
}
