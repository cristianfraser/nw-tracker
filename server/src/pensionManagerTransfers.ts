/**
 * Money that moves between two pension accounts: a change of fund (`pensionCertificateRows.ts` pairs its two
 * sides) and a change of fund manager, both one `afp_fund_switch` transfer, no income and no expense.
 *
 * A change of manager reaches the app one side at a time, or never. Units of two managers never compare. A
 * departure and an arrival fit when the arrival is no earlier than the departure, at most
 * `MATCH_WINDOWS.pension_manager_transfer` after it, and either:
 *  - the new manager's certificate states what left the old one: those units, at that manager's price of that
 *    day. The arrival's pesos may differ by what the market moved meanwhile (real ones differed by up to 2 %);
 *  - or, when no certificate states what the arrival came from, both have the same pesos, to the peso each
 *    document rounds to. A certificate that states another departure than the one on file contradicts it, and
 *    both wait.
 * They are one transfer only when each fits nothing else, whichever way the other would fit: two candidates
 * are a person's to tell apart, and being the only two open proves nothing. An arrival that fits nothing is
 * an opening balance (`pension_arrival_openings`) when no account on file could have sent it: no other manager's
 * held units before it, or its certificate says it left a manager with no account here. It waits all the same
 * while an account still counts units from before it ({@link olderUnits}): the same money may have gone through
 * the manager that is not here, and would be counted twice. The read after that account is emptied opens it.
 *
 * Every read writes its sides to `pension_open_transfers`, and {@link settlePensionManagerTransfers} judges all
 * of them at once, the transfers it made before (`pension_manager_transfer_matches`) as the two sides they
 * were and the openings as the arrivals they are: a second side that fits, read later, withdraws the transfer,
 * and an earlier manager's documents, read later, turn the opening into the transfer's arrival or into one that
 * waits. What the certificates stated is kept (`pension_arrival_statements`), so the result is the same whichever
 * document came first. A transfer a person entered is no side any more: it is never withdrawn and competes with
 * nothing. One the matcher made and a person filed something on stays too, but is judged: while what is on file
 * would not make it, `pension-pair-contradicted:<movement>` says so.
 *
 * A side with no match writes no movement: the balance checks count it, the old account keeps its units at the
 * day's price they were sold at, and `pension-transfer:<account>` tells the person, who enters the transfer by
 * hand. The next read finds it by its units and closes it.
 */
import { daysBetweenIso } from "nw-tracker-contracts";
import { listAfpFundAccounts, type AfpFundAccount } from "./afpAccounts.js";
import { afpDisplayDayForOfficialDay } from "./afpDisplayFrame.js";
import { AFP_UNO_DISPLAY_LAG_BUSINESS_DAYS, endAfpDisplay } from "./afpUnoOfficialSync.js";
import { afpCuotasCumulativeThroughDate } from "./afpUnoValuation.js";
import { chileCalendarAddDays } from "./chileDate.js";
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { db } from "./db.js";
import { HOME_CURRENCY, toMinorIn } from "./displayUnits.js";
import { movementArrival, movementArrivesAs, type FlowArrival } from "./flows/flowFirstSeen.js";
import { minorAmountSql } from "./moneySql.js";
import { isChileBusinessDay } from "./marketHolidays.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { FLOW_KIND_AFP_FUND_SWITCH, FLOW_KIND_OPENING_BALANCE } from "./movementFlowType.js";
import { nothingFiled } from "./interchangeableRows.js";
import { deleteMovements, insertMovement, promoteSingleLegToTransfer } from "./movementWrites.js";
import type { MoveSide, ReadCertificates } from "./pensionCertificateRows.js";
import { CUOTA_TOLERANCE, certificateRowPriceWindow, firstVisibleDayOfValue } from "./pensionLedgerShape.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const KEY_PREFIX = "pension-transfer:";
/** Keyed by the transfer's movement. */
const CONTRADICTED_KEY_PREFIX = "pension-pair-contradicted:";

const { daysAfter: MAX_TRANSIT_DAYS, toleranceFraction: MAX_MARKET_MOVE } = MATCH_WINDOWS.pension_manager_transfer;
/** A certificate prints whole pesos. */
const PESOS_ROUNDING = 1;

const inTransit = (outDay: string, inDay: string) => inDay >= outDay && Math.abs(daysBetweenIso(outDay, inDay)) <= MAX_TRANSIT_DAYS;

/** One side of a transfer in the plan of one fund's account. */
export type PlannedMove = {
  kind: "fund_switch" | "manager_transfer";
  side: MoveSide;
  /** Signed as it moves the account. */
  cuotas: number;
  pesos: number;
} & (
  | { state: "present"; movement_id: number }
  | { state: "new"; transfer: NewTransfer }
  | { state: "open"; direction: "in" | "out" }
);

export type NewTransfer = {
  from: { accountId: number; afp: string; fund: string; soldOn: string; cuotas: number };
  to: { accountId: number; cuotas: number };
  occurredOn: string;
  pesos: number;
  note: string;
};

type Leg = { id: number; occurred_on: string; from_account_id: number; to_account_id: number; out_units: number; in_units: number };

const stmtLegs = db.prepare(
  `SELECT id, occurred_on, from_account_id, to_account_id, ABS(COALESCE(units_delta, 0)) AS out_units,
          ABS(COALESCE(counter_units_delta, units_delta, 0)) AS in_units
     FROM movements WHERE account_id IS NULL AND (from_account_id = @id OR to_account_id = @id) ORDER BY occurred_on, id`
);

/** The transfer on file that is this side, by its units, within the days a transfer takes; the one dated nearest when two moved the same. */
function legOnFile(accountId: number, direction: "in" | "out", side: SideOfDay, used: ReadonlySet<number>): number | null {
  const gap = (l: Leg) => Math.abs(daysBetweenIso(l.occurred_on, side.occurred_on));
  const legs = (stmtLegs.all({ id: accountId }) as Leg[])
    .filter((l) => !used.has(l.id) && gap(l) <= MAX_TRANSIT_DAYS)
    .filter((l) =>
      direction === "in"
        ? l.to_account_id === accountId && Math.abs(l.in_units - side.cuotas) < CUOTA_TOLERANCE
        : l.from_account_id === accountId && Math.abs(l.out_units - side.cuotas) < CUOTA_TOLERANCE
    )
    .sort((a, b) => gap(a) - gap(b));
  return legs[0]?.id ?? null;
}

type OpenRow = { account_id: number; direction: "in" | "out"; occurred_on: string; pesos: number; cuotas: number };

function openTransfers(): OpenRow[] {
  return db
    .prepare(
      `SELECT account_id, direction, occurred_on, ${minorAmountSql("amount_minor", "currency")} AS pesos, cuotas
         FROM pension_open_transfers ORDER BY occurred_on, account_id`
    )
    .all() as OpenRow[];
}

export function isOpenPensionSide(accountId: number, direction: "in" | "out", side: SideOfDay): boolean {
  return openTransfers().some((o) => o.direction === direction && isSide(o, accountId, side));
}

/** The units an account's open sides move, signed: what its manager counts and its ledger does not. */
export function openTransferCuotas(accountId: number): number {
  return openTransfers()
    .filter((o) => o.account_id === accountId)
    .reduce((t, o) => t + (o.direction === "in" ? o.cuotas : -o.cuotas), 0);
}

/** The day a manager's price of the fund showed, or null: the evidence of whose units a departure counts. */
function soldOn(account: AfpFundAccount, d: Omit<MoveSide, "occurred_on">): string | null {
  const series = db.prepare(`SELECT day, unit_value FROM fund_unit_daily WHERE series_key = ? ORDER BY day`).all(account.seriesKey) as {
    day: string;
    unit_value: number;
  }[];
  const w = certificateRowPriceWindow(d.period);
  return firstVisibleDayOfValue(series, d.valor_cuota, w.fromDay, w.beforeDay);
}

/** The arrivals counted by an opening balance (`pension_arrival_openings`), each with its movement. */
function arrivalOpenings(): (OpenRow & { movement_id: number })[] {
  return db
    .prepare(
      `SELECT m.id AS movement_id, m.account_id, 'in' AS direction, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS pesos, m.units_delta AS cuotas
         FROM pension_arrival_openings o JOIN movements m ON m.id = o.movement_id ORDER BY m.occurred_on, m.id`
    )
    .all() as (OpenRow & { movement_id: number })[];
}

/** The openings that count an account's arrivals. */
export const arrivalOpeningIds = (accountId: number): number[] => arrivalOpenings().filter((o) => o.account_id === accountId).map((o) => o.movement_id);

type SideOfDay = Pick<MoveSide, "occurred_on" | "cuotas">;

/** Two sides of one account and day are told apart by their cuotas; a read that lists two alike is refused (`pensionCertificateRows.ts`). */
export const isSide = (o: SideOfDay & { account_id: number }, accountId: number, side: SideOfDay): boolean =>
  o.account_id === accountId && o.occurred_on === side.occurred_on && Math.abs(o.cuotas - side.cuotas) < CUOTA_TOLERANCE;

/** An opening row written before arrivals had a table of their own (migration 565) that a certificate now lists as an arrival is one. */
export function claimArrivalOpenings(arrivals: readonly MoveSide[], accountOf: (fund: string) => number): void {
  const opening = db.prepare(
    `SELECT m.id, m.account_id, m.occurred_on, m.units_delta AS cuotas FROM pension_opening_movements o JOIN movements m ON m.id = o.movement_id WHERE o.account_id = ?`
  );
  for (const a of arrivals) {
    const id = accountOf(a.fund);
    const row = opening.get(id) as { id: number; account_id: number; occurred_on: string; cuotas: number } | undefined;
    if (!row || !isSide(row, id, a)) continue;
    db.prepare(`DELETE FROM pension_opening_movements WHERE movement_id = ?`).run(row.id);
    db.prepare(`INSERT INTO pension_arrival_openings (movement_id) VALUES (?)`).run(row.id);
  }
}

/** What each switch, arrival and departure of a read is, per fund. `accountOf` gives the fund's account. */
export function planPensionMoves(
  manager: string,
  read: ReadCertificates,
  accountOf: (fund: string) => number
): Map<string, PlannedMove[]> {
  const out = new Map<string, PlannedMove[]>();
  const used = new Set<number>();
  const add = (side: MoveSide, sign: 1 | -1, kind: PlannedMove["kind"], state: DistributiveOmit<PlannedMove, "kind" | "side" | "cuotas" | "pesos">) => {
    const list = out.get(side.fund) ?? [];
    list.push({ kind, side, cuotas: sign * side.cuotas, pesos: sign * side.pesos, ...state } as PlannedMove);
    out.set(side.fund, list);
  };
  const name = manager.toUpperCase();

  for (const s of read.switches) {
    const from = accountOf(s.out.fund);
    const to = accountOf(s.in.fund);
    const onFile = legOnFile(from, "out", s.out, used);
    if (onFile !== null) {
      used.add(onFile);
      add(s.out, -1, "fund_switch", { state: "present", movement_id: onFile });
      add(s.in, 1, "fund_switch", { state: "present", movement_id: onFile });
      continue;
    }
    const transfer: NewTransfer = {
      from: { accountId: from, afp: manager, fund: s.out.fund, soldOn: s.out.occurred_on, cuotas: s.out.cuotas },
      to: { accountId: to, cuotas: s.in.cuotas },
      occurredOn: s.in.occurred_on,
      pesos: s.out.pesos,
      note: `Cambio de fondo AFP ${name} ${s.out.fund} → ${s.in.fund}`,
    };
    add(s.out, -1, "fund_switch", { state: "new", transfer });
    add(s.in, 1, "fund_switch", { state: "new", transfer });
  }

  const openings = arrivalOpenings();
  for (const a of read.arrivals) {
    const id = accountOf(a.fund);
    const opening = openings.find((o) => isSide(o, id, a));
    const onFile = legOnFile(id, "in", a, used);
    if (onFile !== null) {
      used.add(onFile);
      add(a, 1, "manager_transfer", { state: "present", movement_id: onFile });
    } else if (opening) add(a, 1, "manager_transfer", { state: "present", movement_id: opening.movement_id });
    else add(a, 1, "manager_transfer", { state: "open", direction: "in" });
  }
  for (const d of read.departures) {
    const onFile = legOnFile(accountOf(d.fund), "out", d, used);
    if (onFile !== null) {
      used.add(onFile);
      add(d, -1, "manager_transfer", { state: "present", movement_id: onFile });
    } else add(d, -1, "manager_transfer", { state: "open", direction: "out" });
  }
  return out;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** The business days whose official value shows on a day an arrival's money can have left on. */
function departureDays(arrival: OpenRow): string[] {
  const days: string[] = [];
  // The value of a day shows days after it, further back over a run of holidays.
  for (let day = chileCalendarAddDays(arrival.occurred_on, -MAX_TRANSIT_DAYS - 15); day <= arrival.occurred_on; day = chileCalendarAddDays(day, 1)) {
    if (isChileBusinessDay(day) && inTransit(afpDisplayDayForOfficialDay(day, AFP_UNO_DISPLAY_LAG_BUSINESS_DAYS), arrival.occurred_on)) days.push(day);
  }
  return days;
}

/** Whether every manager of a fund has its official value of each of those days on file, from its first one on. */
function everyPriceOnFile(fund: string, days: readonly string[]): boolean {
  const [from, to] = [days[0]!, days.at(-1)!];
  const managers = db
    .prepare(`SELECT afp, MIN(day) AS first FROM pension_fund_unit_official WHERE fund = ? GROUP BY afp HAVING MAX(day) >= ? AND MIN(day) <= ?`)
    .all(fund, from, to) as { afp: string; first: string }[];
  const daysOf = db.prepare(`SELECT day FROM pension_fund_unit_official WHERE afp = ? AND fund = ? AND day BETWEEN ? AND ?`).pluck();
  return (
    managers.some((m) => m.first <= from) &&
    managers.every((m) => {
      const stored = new Set(daysOf.all(m.afp, fund, from, to) as string[]);
      return days.every((day) => day < m.first || stored.has(day));
    })
  );
}

/**
 * The manager an arrival's certificate says it left, or null when it does not tell. The certificate prints no
 * name, so the price does: the departures it states carry, to the cent, the official value of one manager and of
 * no other, the arrival's own included, on the days the arrival can have come from. A value missing on one of
 * those days could be the same one, so nothing is told until all are on file.
 */
function statedSource(arrival: OpenRow): string | null {
  const days = departureDays(arrival);
  const pricesOf = db.prepare(
    `SELECT afp, day FROM pension_fund_unit_official WHERE fund = ? AND day >= ? AND day < ? AND ROUND(unit_value * 100) = ROUND(? * 100)`
  );
  const managers = new Set<string>();
  for (const d of statementsBeside(arrival)) {
    if (!everyPriceOnFile(d.fund, days)) return null;
    const w = certificateRowPriceWindow(d.period);
    for (const p of pricesOf.all(d.fund, w.fromDay, w.beforeDay, d.valor_cuota) as { afp: string; day: string }[]) {
      if (days.includes(p.day)) managers.add(p.afp);
    }
  }
  const [source] = managers;
  return source !== undefined && managers.size === 1 ? source : null;
}

/** The manager an arrival left when the app has no account of it, in any fund; else null. */
function sourceNotHere(arrival: OpenRow): string | null {
  const source = statedSource(arrival);
  return source === null || listAfpFundAccounts().some((a) => a.afp === source) ? null : source;
}

/**
 * Whether another manager's account held units before an arrival: where it may come from. Every arrival counts as
 * units held and no departure the matcher judges as units gone, so the answer does not move with what it decides.
 */
function heldByAnotherManager(arrival: OpenRow): boolean {
  const { afp } = accountById(arrival.account_id);
  const dayBefore = chileCalendarAddDays(arrival.occurred_on, -1);
  const judged = [
    ...openTransfers().filter((o) => o.direction === "in").map((o) => ({ ...o, day: o.occurred_on })),
    ...madeByTheMatcher().map((m) => ({ ...m.out, day: m.in.occurred_on })),
  ];
  return listAfpFundAccounts().some((s) => {
    if (s.afp === afp) return false;
    const uncounted = judged.filter((j) => j.account_id === s.accountId && j.day <= dayBefore).reduce((t, j) => t + j.cuotas, 0);
    return afpCuotasCumulativeThroughDate(s.accountId, dayBefore) + uncounted >= CUOTA_TOLERANCE;
  });
}

/**
 * Keeps what the certificates say left earlier managers beside each arrival it may explain. Of two arrivals close in time (a
 * balance in two funds), each takes what left a fund of its own code; with none, all it may be, for a person to tell apart.
 */
export function recordArrivalStatements(read: Pick<ReadCertificates, "arrivals" | "earlierDepartures">, accountOf: (fund: string) => number): void {
  const put = db.prepare(
    `INSERT INTO pension_arrival_statements (account_id, arrived_on, arrived_cuotas, fund, period, cuotas, valor_cuota, amount_minor, currency) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`
  );
  for (const a of read.arrivals) {
    const several = read.arrivals.some((b) => b !== a && Math.abs(daysBetweenIso(a.occurred_on, b.occurred_on)) <= MAX_TRANSIT_DAYS);
    const mayBe = read.earlierDepartures.filter((d) => d.cuotas > 0 && Math.abs(a.pesos - d.pesos) <= d.pesos * MAX_MARKET_MOVE + PESOS_ROUNDING);
    const ofItsFund = mayBe.filter((d) => d.fund === a.fund);
    for (const d of several && ofItsFund.length > 0 ? ofItsFund : mayBe) {
      put.run(accountOf(a.fund), a.occurred_on, a.cuotas, d.fund, d.period, d.cuotas, d.valor_cuota, toMinorIn(d.pesos, HOME_CURRENCY), HOME_CURRENCY);
    }
  }
}

/** Writes the changes of fund and the open sides of a plan; returns the movement id of each change of fund. */
export function writePensionMoves(moves: ReadonlyMap<string, readonly PlannedMove[]>, accountOf: (fund: string) => number): Map<NewTransfer, number> {
  const ids = new Map<NewTransfer, number>();
  for (const [fund, list] of moves) {
    for (const m of list) {
      if (m.state === "open") {
        openSide({ account_id: accountOf(fund), direction: m.direction, occurred_on: m.side.occurred_on, pesos: m.side.pesos, cuotas: m.side.cuotas });
      }
      if (m.state !== "new" || ids.has(m.transfer)) continue;
      const { from, to, occurredOn, pesos, note } = m.transfer;
      ids.set(
        m.transfer,
        insertMovement({
          fromAccountId: from.accountId,
          toAccountId: to.accountId,
          amount: pesos,
          currency: HOME_CURRENCY,
          occurredOn,
          note,
          unitsDelta: from.cuotas,
          counterUnitsDelta: to.cuotas,
          flowKind: FLOW_KIND_AFP_FUND_SWITCH,
          evidence: APP_EVIDENCE,
        })
      );
    }
  }
  closeSettledTransfers();
  for (const [fund, list] of moves) {
    for (const m of list) {
      if (m.state === "new") endIfEmptied(m.transfer.from.accountId, m.transfer.from.soldOn);
      else if (m.state === "open" && m.direction === "out") endIfEmptied(accountOf(fund), m.side.occurred_on);
    }
  }
  return ids;
}

/** The display series of a fund a move emptied ends the day it was sold, whether its other side is known or not. */
function endIfEmptied(accountId: number, day: string): void {
  if (Math.abs(unitsNotLeft(accountId)) < CUOTA_TOLERANCE) endAfpDisplay(accountById(accountId), day);
}

/** The units an account holds that no side on file says left. Pairing two sides or opening them again does not change it. */
export const unitsNotLeft = (accountId: number) => afpCuotasCumulativeThroughDate(accountId, "9999-12-31") + openTransferCuotas(accountId);

function accountById(accountId: number): AfpFundAccount {
  const found = listAfpFundAccounts().find((a) => a.accountId === accountId);
  if (!found) throw new Error(`pension: account ${accountId} of a change of manager is no AFP fund's`);
  return found;
}

function openSide(o: OpenRow): void {
  if (isOpenPensionSide(o.account_id, o.direction, o)) return;
  db.prepare(`INSERT INTO pension_open_transfers (account_id, direction, occurred_on, amount_minor, currency, cuotas) VALUES (?, ?, ?, ?, ?, ?)`).run(o.account_id, o.direction, o.occurred_on, toMinorIn(o.pesos, HOME_CURRENCY), HOME_CURRENCY, o.cuotas);
}

function closeSide(o: OpenRow): void {
  db.prepare(`DELETE FROM pension_open_transfers WHERE account_id = ? AND direction = ? AND occurred_on = ? AND cuotas = ?`).run(o.account_id, o.direction, o.occurred_on, o.cuotas);
}

/** The transfers the matcher made, as the two sides they were. */
function madeByTheMatcher(): { transfer: number; out: OpenRow; in: OpenRow }[] {
  const rows = db
    .prepare(
      `SELECT m.id, m.from_account_id, m.to_account_id, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS out_pesos,
              m.units_delta, m.counter_units_delta, x.out_occurred_on, ${minorAmountSql("x.in_amount_minor", "x.in_currency")} AS in_pesos
         FROM pension_manager_transfer_matches x JOIN movements m ON m.id = x.transfer_movement_id ORDER BY m.id`
    )
    .all() as {
    id: number; from_account_id: number; to_account_id: number; occurred_on: string; out_pesos: number;
    units_delta: number; counter_units_delta: number; out_occurred_on: string; in_pesos: number;
  }[];
  return rows.map((r) => ({
    transfer: r.id,
    out: { account_id: r.from_account_id, direction: "out", occurred_on: r.out_occurred_on, pesos: r.out_pesos, cuotas: r.units_delta },
    in: { account_id: r.to_account_id, direction: "in", occurred_on: r.occurred_on, pesos: r.in_pesos, cuotas: r.counter_units_delta },
  }));
}

/** A side being judged: `transfer` when it is in one the matcher made, `opening` when an opening balance counts it. */
type Side = OpenRow & { transfer: number | null; opening: number | null };

export type SettledTransfers = {
  /** The transfers and openings made now. */
  transfers: { movement_id: number; out: OpenRow; in: OpenRow }[];
  openings: { movement_id: number; in: OpenRow }[];
  /** Openings that count money another account may count too, and stay because a person filed something on them. */
  heldBack: (OpenRow & { movement_id: number })[];
  /** Transfers the matcher made and would not make now, which stay because a person filed something on them, with the other sides that fit theirs. */
  contradicted: { movement_id: number; out: OpenRow; in: OpenRow; otherOuts: OpenRow[]; otherIns: OpenRow[] }[];
};

/**
 * Makes one transfer of each departure and arrival that fit each other and nothing else, withdraws the ones it
 * made that no longer do, and makes each arrival left an opening balance or one that waits. A row a person filed
 * something on is not withdrawn.
 */
export function settlePensionManagerTransfers(): SettledTransfers {
  return db.transaction(() => {
    const heldBack = closeSettledTransfers();
    const made = madeByTheMatcher();
    const none = { transfer: null, opening: null };
    const open = openTransfers().map((o): Side => ({ ...o, ...none }));
    const outs = [...open.filter((o) => o.direction === "out"), ...made.map((m): Side => ({ ...m.out, ...none, transfer: m.transfer }))];
    const ins = [
      ...open.filter((o) => o.direction === "in"),
      ...made.map((m): Side => ({ ...m.in, ...none, transfer: m.transfer })),
      ...arrivalOpenings()
        .filter((o) => !heldBack.some((h) => h.movement_id === o.movement_id))
        .map(({ movement_id, ...o }): Side => ({ ...o, ...none, opening: movement_id })),
    ];

    const insOf = new Map<Side, Set<Side>>();
    const outsOf = new Map<Side, Set<Side>>();
    const fit = (out: Side, inn: Side) => {
      (insOf.get(out) ?? insOf.set(out, new Set()).get(out)!).add(inn);
      (outsOf.get(inn) ?? outsOf.set(inn, new Set()).get(inn)!).add(out);
    };
    const between = (out: Side, inn: Side) => accountById(out.account_id).afp !== accountById(inn.account_id).afp && inTransit(out.occurred_on, inn.occurred_on);

    // A departure a certificate states is one on file, or that of the account that still holds exactly those units.
    const recordable = new Set<Side>();
    for (const inn of ins) {
      for (const d of statementsBeside(inn)) {
        const said: { side: Side; onFile: boolean }[] = [];
        for (const s of listAfpFundAccounts()) {
          const day = s.fund === d.fund ? soldOn(s, d) : null;
          if (day === null) continue;
          const known = outs.find((o) => isSide(o, s.accountId, { occurred_on: day, cuotas: d.cuotas }));
          const side: Side = known ?? { account_id: s.accountId, direction: "out", occurred_on: day, pesos: d.pesos, cuotas: d.cuotas, ...none };
          if (!known && Math.abs(unitsNotLeft(s.accountId) - d.cuotas) >= CUOTA_TOLERANCE) continue;
          if (between(side, inn)) said.push({ side, onFile: known !== undefined });
        }
        for (const { side, onFile } of said) {
          if (!onFile) {
            outs.push(side);
            if (said.length === 1) recordable.add(side);
          }
          fit(side, inn);
        }
      }
    }
    // By the pesos last, over the departures known from a certificate alone too, and only for an arrival whose
    // certificate states none: one it states that is on file fits already, and any other contradicts it.
    const unstated = ins.filter((inn) => statementsBeside(inn).length === 0);
    for (const out of outs) {
      for (const inn of unstated) if (between(out, inn) && Math.abs(out.pesos - inn.pesos) <= PESOS_ROUNDING) fit(out, inn);
    }

    const pairs: [Side, Side][] = [];
    for (const [out, fitting] of insOf) {
      const [inn] = fitting;
      if (inn && fitting.size === 1 && outsOf.get(inn)?.size === 1) pairs.push([out, inn]);
    }
    const standing = new Set(pairs.flatMap(([out, inn]) => (out.transfer !== null && out.transfer === inn.transfer ? [out.transfer] : [])));
    const contradicted: SettledTransfers["contradicted"] = [];
    /** The arrival of each one withdrawn: a side of it paired again now is no new money. */
    const withdrawn = new Map<number, FlowArrival>();
    for (const m of made) {
      if (standing.has(m.transfer)) continue;
      if (!nothingFiled(m.transfer)) {
        standing.add(m.transfer);
        const others = (sides: readonly Side[], fitting: ReadonlyMap<Side, ReadonlySet<Side>>) =>
          sides.filter((s) => s.transfer === m.transfer).flatMap((s) => [...(fitting.get(s) ?? [])]).filter((s) => s.transfer !== m.transfer);
        contradicted.push({ movement_id: m.transfer, out: m.out, in: m.in, otherOuts: others(ins, outsOf), otherIns: others(outs, insOf) });
        continue;
      }
      withdrawn.set(m.transfer, movementArrival(m.transfer));
      deleteMovements([m.transfer]);
      openSide(m.out);
      openSide(m.in);
      console.log(`pension transfer ${m.transfer}, matched by itself, withdrawn: another side that fits it is on file`);
    }

    const settled: SettledTransfers = { transfers: [], openings: [], heldBack, contradicted };
    const inStanding = (s: Side) => s.transfer !== null && standing.has(s.transfer);
    const paired = new Set<Side>();
    const arrived = new Set<Side>();
    for (const [out, inn] of pairs) {
      paired.add(out);
      if (inStanding(out) || inStanding(inn)) continue;
      arrived.add(inn);
      const [from, to] = [accountById(out.account_id), accountById(inn.account_id)];
      closeSide(out);
      // Dated the arrival, for the pesos that left.
      const transfer = {
        fromAccountId: from.accountId,
        toAccountId: to.accountId,
        amount: out.pesos,
        occurredOn: inn.occurred_on,
        note: `Traspaso AFP ${from.afp.toUpperCase()} → ${to.afp.toUpperCase()}`,
        unitsDelta: out.cuotas,
        counterUnitsDelta: inn.cuotas,
        flowKind: FLOW_KIND_AFP_FUND_SWITCH,
      };
      let id = inn.opening;
      if (id === null) {
        closeSide(inn);
        id = insertMovement({ ...transfer, currency: HOME_CURRENCY, evidence: APP_EVIDENCE });
      } else {
        // In place: what a person filed on the opening stays on it.
        if (!promoteSingleLegToTransfer(id, { ...transfer, evidence: APP_EVIDENCE })) throw new Error(`pension: the opening ${id} of account ${to.accountId} is no single-leg movement`);
        db.prepare(`DELETE FROM pension_arrival_openings WHERE movement_id = ?`).run(id);
      }
      for (const { transfer } of [out, inn]) if (transfer !== null) movementArrivesAs(id, withdrawn.get(transfer));
      db.prepare(`INSERT INTO pension_manager_transfer_matches (transfer_movement_id, out_occurred_on, in_amount_minor, in_currency) VALUES (?, ?, ?, ?)`).run(
        id, out.occurred_on, toMinorIn(inn.pesos, HOME_CURRENCY), HOME_CURRENCY
      );
      endIfEmptied(from.accountId, out.occurred_on);
      settled.transfers.push({ movement_id: id, out, in: inn });
    }
    // One that fits several arrivals waits like any other departure.
    for (const side of recordable) {
      if (paired.has(side)) continue;
      openSide(side);
      endIfEmptied(side.account_id, side.occurred_on);
    }
    // Last, over the transfers and open sides as they now stand, and by day: an opening counts for the arrivals after it.
    for (const inn of [...ins].sort((x, y) => x.occurred_on.localeCompare(y.occurred_on))) {
      if (arrived.has(inn) || inStanding(inn)) continue;
      if ((sourceNotHere(inn) !== null || !heldByAnotherManager(inn)) && olderUnits(inn).length === 0) {
        if (inn.opening === null) settled.openings.push({ movement_id: openWith(inn), in: inn });
      } else if (inn.opening !== null) {
        if (!withdrawOpening(inn.opening)) heldBack.push({ ...inn, movement_id: inn.opening });
        else openSide(inn);
      }
    }
    return settled;
  })();
}

/** Counts an arrival that no account on file could have sent; returns its opening balance. */
function openWith(arrival: OpenRow): number {
  closeSide(arrival);
  const id = insertMovement({
    accountId: arrival.account_id,
    amount: arrival.pesos,
    currency: HOME_CURRENCY,
    occurredOn: arrival.occurred_on,
    note: "Saldo traspasado desde una AFP anterior, sin cuenta registrada",
    unitsDelta: arrival.cuotas,
    flowKind: FLOW_KIND_OPENING_BALANCE,
    evidence: APP_EVIDENCE,
  });
  db.prepare(`INSERT INTO pension_arrival_openings (movement_id) VALUES (?)`).run(id);
  return id;
}

/** Takes an arrival's opening balance back, unless a person filed something on it. */
function withdrawOpening(movementId: number): boolean {
  if (!nothingFiled(movementId)) return false;
  deleteMovements([movementId]);
  return true;
}

/** What the certificates that brought an arrival say left earlier managers and may be it. */
function statementsBeside(arrival: OpenRow): Omit<MoveSide, "occurred_on">[] {
  return db
    .prepare(
      `SELECT fund, period, cuotas, valor_cuota, ${minorAmountSql("amount_minor", "currency")} AS pesos
         FROM pension_arrival_statements WHERE account_id = ? AND arrived_on = ? AND ABS(arrived_cuotas - ?) < ? ORDER BY fund, period, cuotas, valor_cuota`
    )
    .all(arrival.account_id, arrival.occurred_on, arrival.cuotas, CUOTA_TOLERANCE) as Omit<MoveSide, "occurred_on">[];
}

/**
 * Drops the open sides and the openings a transfer a person entered now answers, one side for each; returns the
 * openings it could not. One the matcher made answers the two sides it was made of, and no other.
 */
function closeSettledTransfers(): SettledTransfers["heldBack"] {
  const made = madeByTheMatcher().map((m) => m.transfer);
  const used = { in: new Set(made), out: new Set(made) };
  const answered = (o: OpenRow) => {
    const leg = legOnFile(o.account_id, o.direction, o, used[o.direction]);
    if (leg !== null) used[o.direction].add(leg);
    return leg !== null;
  };
  for (const o of openTransfers()) if (answered(o)) closeSide(o);
  return arrivalOpenings().filter((o) => answered(o) && !withdrawOpening(o.movement_id));
}

/**
 * The accounts that still count units from before an arrival: other managers' that held some, followed through the
 * transfers between them, and its own manager's that some left with no other side on file. What came in later is
 * not older, so the answer does not move with the openings of later arrivals.
 */
function olderUnits(arrival: OpenRow): { accountId: number; cuotas: number }[] {
  const { afp } = accountById(arrival.account_id);
  const dayBefore = chileCalendarAddDays(arrival.occurred_on, -1);
  const accounts = listAfpFundAccounts();
  const older = new Map(accounts.filter((a) => a.afp !== afp).map((a) => [a.accountId, afpCuotasCumulativeThroughDate(a.accountId, dayBefore)]));
  const newer = new Map([...older.keys()].map((id) => [id, 0]));
  const later = db
    .prepare(
      `SELECT CASE WHEN account_id IS NULL THEN from_account_id WHEN units_delta < 0 THEN account_id END AS source,
              CASE WHEN account_id IS NULL THEN to_account_id WHEN units_delta > 0 THEN account_id END AS target,
              ABS(units_delta) AS sold, ABS(COALESCE(counter_units_delta, units_delta)) AS bought
         FROM movements WHERE occurred_on > ? AND units_delta <> 0 AND id NOT IN (SELECT movement_id FROM pension_arrival_openings) ORDER BY occurred_on, id`
    )
    .all(dayBefore) as { source: number | null; target: number | null; sold: number; bought: number }[];
  for (const m of later) {
    // What is sold is the newer units first: the older ones are gone when the account is emptied, not before.
    let olderPart = 0;
    if (m.source !== null && older.has(m.source)) {
      const [held, since] = [older.get(m.source)!, newer.get(m.source)!];
      const moved = Math.min(held, Math.max(0, m.sold - since));
      older.set(m.source, held - moved);
      newer.set(m.source, Math.max(0, since - m.sold));
      olderPart = moved / m.sold;
    }
    if (m.target !== null && older.has(m.target)) {
      older.set(m.target, older.get(m.target)! + olderPart * m.bought);
      newer.set(m.target, newer.get(m.target)! + (1 - olderPart) * m.bought);
    }
  }
  const left = openTransfers().filter((o) => o.direction === "out" && o.occurred_on <= arrival.occurred_on);
  for (const { accountId } of accounts.filter((a) => a.afp === afp)) {
    older.set(accountId, left.filter((o) => o.account_id === accountId).reduce((t, o) => t + o.cuotas, 0));
  }
  return [...older].filter(([, cuotas]) => cuotas >= CUOTA_TOLERANCE).map(([accountId, cuotas]) => ({ accountId, cuotas: Math.round(cuotas * 10000) / 10000 }));
}

/** What the certificate says an arrival came from, for the person to compare. */
function statedOf(o: OpenRow): string {
  const said = o.direction === "in" ? statementsBeside(o).map((d) => `${d.cuotas} cuotas of a fund ${d.fund} at ${d.valor_cuota} ($${d.pesos})`) : [];
  return said.length === 0 ? "" : `; its certificate says they left an earlier manager as ${said.join(", or ")}`;
}

/** Why an arrival no account on file sent is not counted yet, and the entries that settle it; null when it waits for another reason. */
function waitsForOlder(o: OpenRow, names: ReadonlyMap<number, string>): string | null {
  const source = sourceNotHere(o);
  if (source === null && heldByAnotherManager(o)) return null;
  const older = olderUnits(o);
  if (older.length === 0) return null;
  const from = source === null ? "the manager in between" : `AFP ${source.toUpperCase()}`;
  const came = source === null ? "No account on file could have sent them" : `They came from ${from}, which has no account here`;
  const counts = older.map((a) => `account ${a.accountId} «${names.get(a.accountId) ?? "?"}» still counts ${a.cuotas} cuotas from before that day`).join(" and ");
  const direct = older.some((a) => a.accountId !== o.account_id)
    ? `if the money left the older account at most ${MAX_TRANSIT_DAYS} days before, enter one transfer from it to this account, on ${o.occurred_on}, with the pesos and cuotas that left and the ${o.cuotas} cuotas that arrived. If it was at ${from} longer, `
    : "";
  return `${came}, and ${counts}. It may be the same money, so this arrival is not counted, and is once the older cuotas are gone${statedOf(o)}. To settle it: ${direct}add a peso account for ${from} and enter two transfers, in this order: from it to this account, on ${o.occurred_on}, with $${o.pesos} and ${o.cuotas} cuotas; and from the older account to it, on the day the money left, with the pesos and cuotas that left. What the money earned or lost at ${from} is left in the peso account: enter it there too, as «other», so that it ends at zero`;
}

const TITLE = "Pension money changed fund manager and only one side is on file";
const CONTRADICTED_TITLE = "A pension transfer you filed no longer matches the documents";

/** Judges the sides again, a transfer entered by hand having settled its own, then raises or ends each account's condition. */
export function reportOpenPensionTransfers(): void {
  const { heldBack, contradicted } = settlePensionManagerTransfers();
  const names = new Map((db.prepare(`SELECT id, name FROM accounts`).all() as { id: number; name: string }[]).map((a) => [a.id, a.name]));
  const byAccount = new Map<string, string[]>();
  const say = (o: OpenRow, how: string) => {
    const what = `${o.cuotas} cuotas ($${o.pesos}) ${o.direction === "out" ? "left" : "reached"} account ${o.account_id} «${names.get(o.account_id) ?? "?"}» on ${o.occurred_on}`;
    const key = `${KEY_PREFIX}${o.account_id}`;
    byAccount.set(key, [...(byAccount.get(key) ?? []), `${what}. ${how}.`]);
  };
  for (const o of heldBack) {
    say(o, `They are counted as the opening balance (movement ${o.movement_id}), and the account they came from may count them too. A note, category or link is filed on that movement, so it was not taken back: remove what is filed on it and the next read settles it`);
  }
  for (const o of openTransfers()) {
    const how =
      o.direction === "out"
        ? `No document says for certain where they went, so the account keeps them at the price they were sold at. The new manager's certificates write the transfer when they arrive; if the app does not read that manager, enter it on this account's page as an outflow to the new account, dated the day they arrived there (at most ${MAX_TRANSIT_DAYS} days after they left), with those pesos and cuotas and the cuotas that arrived there`
        : waitsForOlder(o, names) ??
          `The app cannot tell which pension account they came from, so they are not counted in this one${statedOf(o)}. Enter it on this account's page as an inflow from the account they left, with that day, those pesos and cuotas and the cuotas that left there`;
    say(o, how);
  }
  for (const key of openAppMessageKeys(KEY_PREFIX)) if (!byAccount.has(key)) resolveAppMessages(key);
  for (const [key, lines] of byAccount) raiseConditionOnce(key, TITLE, lines.join(" "));
  reportContradicted(contradicted, names);
}

/** The person's filing is never changed: raised while it is contradicted, ended when it is not or the transfer is gone. */
function reportContradicted(contradicted: SettledTransfers["contradicted"], names: ReadonlyMap<number, string>): void {
  const keyOf = (c: { movement_id: number }) => `${CONTRADICTED_KEY_PREFIX}${c.movement_id}`;
  const standing = new Set(contradicted.map(keyOf));
  for (const key of openAppMessageKeys(CONTRADICTED_KEY_PREFIX)) if (!standing.has(key)) resolveAppMessages(key);
  const side = (o: OpenRow) =>
    `${o.cuotas} cuotas ($${o.pesos}) that ${o.direction === "out" ? "left" : "reached"} account ${o.account_id} «${names.get(o.account_id) ?? "?"}» on ${o.occurred_on}`;
  for (const c of contradicted) {
    const fits = [...c.otherOuts.map((o) => `the arrival fits ${side(o)}`), ...c.otherIns.map((o) => `the departure fits ${side(o)}`)];
    const stated = statedOf(c.in);
    const why = fits.length > 0 ? fits.join("; ") : stated ? `the arrival's certificate states another departure${stated}` : "their pesos or days no longer fit each other";
    raiseConditionOnce(
      keyOf(c),
      CONTRADICTED_TITLE,
      `Movement ${c.movement_id} joins ${side(c.out)} with ${side(c.in)}. The app matched them and would not now: ${why}. A note, category or link is filed on that movement, so it was left as it is. If it is wrong, remove what is filed on it and the next read judges both sides again. If it is right, delete it and enter the same transfer by hand: one entered by hand is never judged again.`
    );
  }
}
