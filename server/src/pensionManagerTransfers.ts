/**
 * Money that moves between two pension accounts: a change of fund (`pensionCertificateRows.ts` pairs its two
 * sides) and a change of fund manager, both one `afp_fund_switch` transfer, no income and no expense.
 *
 * A change of manager reaches the app one side at a time, or never. Units of two managers never compare. A
 * departure and an arrival fit when the arrival is no earlier than the departure, at most
 * `MATCH_WINDOWS.pension_manager_transfer` after it, and either:
 *  - the new manager's certificate states what left the old one: those units, at that manager's price of that
 *    day. The arrival's pesos may differ by what the market moved meanwhile (real ones differed by up to 2 %);
 *  - or both have the same pesos, to the peso each document rounds to.
 * They are one transfer only when each fits nothing else, whichever way the other would fit: two candidates
 * are a person's to tell apart, and being the only two open proves nothing. With no other pension account on
 * file holding anything, an arrival is the account's opening balance.
 *
 * Every read writes its sides to `pension_open_transfers`, and {@link settlePensionManagerTransfers} judges all
 * of them at once, the transfers it made before (`pension_manager_transfer_matches`) as the two sides they
 * were: a second side that fits, read later, withdraws the transfer. What the certificates stated is kept
 * (`pension_arrival_statements`), so the result is the same whichever document came first. A transfer a person
 * entered is no side any more: it is never withdrawn and competes with nothing.
 *
 * A side with no match writes no movement: the balance checks count it, the old account keeps its units at the
 * day's price they were sold at, and `pension-transfer:<account>` tells the person, who enters the transfer by
 * hand. The next read finds it by its units and closes it.
 */
import { daysBetweenIso } from "nw-tracker-contracts";
import { listAfpFundAccounts, type AfpFundAccount } from "./afpAccounts.js";
import { endAfpDisplay } from "./afpUnoOfficialSync.js";
import { afpCuotasCumulativeThroughDate } from "./afpUnoValuation.js";
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { db } from "./db.js";
import { HOME_CURRENCY, toMinorIn } from "./displayUnits.js";
import { minorAmountSql } from "./moneySql.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { FLOW_KIND_AFP_FUND_SWITCH } from "./movementFlowType.js";
import { nothingFiled } from "./interchangeableRows.js";
import { deleteMovements, insertMovement } from "./movementWrites.js";
import type { MoveSide, ReadCertificates } from "./pensionCertificateRows.js";
import { CUOTA_TOLERANCE, certificateRowPriceWindow, firstVisibleDayOfValue } from "./pensionLedgerShape.js";

const KEY_PREFIX = "pension-transfer:";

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
  /** An arrival with no account to come from: the account's opening row. */
  | { state: "opening" }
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
function legOnFile(accountId: number, direction: "in" | "out", side: MoveSide, used: ReadonlySet<number>): number | null {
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

export function isOpenPensionSide(accountId: number, direction: "in" | "out", day: string): boolean {
  return openTransfers().some((o) => o.account_id === accountId && o.direction === direction && o.occurred_on === day);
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

/**
 * What each switch, arrival and departure of a read is, per fund. `accountOf` gives the fund's account;
 * `openingOf` its opening row, if any: an arrival that is that row is already on file.
 */
export function planPensionMoves(
  manager: string,
  read: ReadCertificates,
  accountOf: (fund: string) => number,
  openingOf: (accountId: number) => { id: number; occurred_on: string; cuotas: number } | null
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

  const anotherHeldUnits = heldByAnotherManager(manager);
  for (const a of read.arrivals) {
    const id = accountOf(a.fund);
    const opening = openingOf(id);
    const onFile = legOnFile(id, "in", a, used);
    if (onFile !== null) {
      used.add(onFile);
      add(a, 1, "manager_transfer", { state: "present", movement_id: onFile });
    } else if (opening && opening.occurred_on === a.occurred_on && Math.abs(opening.cuotas - a.cuotas) < CUOTA_TOLERANCE) {
      add(a, 1, "manager_transfer", { state: "present", movement_id: opening.id });
    } else if (!anotherHeldUnits && opening === null) add(a, 1, "manager_transfer", { state: "opening" });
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

/** Whether another manager's account holds units, or held the ones a transfer of ours moved out: where an arrival may come from. */
function heldByAnotherManager(manager: string): boolean {
  const emptied = new Set(madeByTheMatcher().map((m) => m.out.account_id));
  return listAfpFundAccounts().some((s) => s.afp !== manager && (emptied.has(s.accountId) || afpCuotasCumulativeThroughDate(s.accountId, "9999-12-31") >= CUOTA_TOLERANCE));
}

/**
 * Keeps what the certificates say left earlier managers beside each arrival it may explain. Two arrivals close in time (a
 * balance in two funds) are told apart by the fund the units left and reached.
 */
export function recordArrivalStatements(read: Pick<ReadCertificates, "arrivals" | "earlierDepartures">, accountOf: (fund: string) => number): void {
  const put = db.prepare(
    `INSERT INTO pension_arrival_statements (account_id, arrived_on, fund, period, cuotas, valor_cuota, amount_minor, currency) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`
  );
  for (const a of read.arrivals) {
    const several = read.arrivals.some((b) => b !== a && Math.abs(daysBetweenIso(a.occurred_on, b.occurred_on)) <= MAX_TRANSIT_DAYS);
    for (const d of read.earlierDepartures) {
      if (several && d.fund !== a.fund) continue;
      if (d.cuotas <= 0 || Math.abs(a.pesos - d.pesos) > d.pesos * MAX_MARKET_MOVE + PESOS_ROUNDING) continue;
      put.run(accountOf(a.fund), a.occurred_on, d.fund, d.period, d.cuotas, d.valor_cuota, toMinorIn(d.pesos, HOME_CURRENCY), HOME_CURRENCY);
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
const unitsNotLeft = (accountId: number) => afpCuotasCumulativeThroughDate(accountId, "9999-12-31") + openTransferCuotas(accountId);

function accountById(accountId: number): AfpFundAccount {
  const found = listAfpFundAccounts().find((a) => a.accountId === accountId);
  if (!found) throw new Error(`pension: account ${accountId} of a change of manager is no AFP fund's`);
  return found;
}

function openSide(o: OpenRow): void {
  db.prepare(
    `INSERT INTO pension_open_transfers (account_id, direction, occurred_on, amount_minor, currency, cuotas) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id, direction, occurred_on) DO NOTHING`
  ).run(o.account_id, o.direction, o.occurred_on, toMinorIn(o.pesos, HOME_CURRENCY), HOME_CURRENCY, o.cuotas);
}

function closeSide(o: OpenRow): void {
  db.prepare(`DELETE FROM pension_open_transfers WHERE account_id = ? AND direction = ? AND occurred_on = ?`).run(o.account_id, o.direction, o.occurred_on);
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

/** A side being judged: `transfer` when it is in one the matcher made. */
type Side = OpenRow & { transfer: number | null };

export type MadeManagerTransfer = { movement_id: number; out: OpenRow; in: OpenRow };

/**
 * Makes one transfer of each departure and arrival that fit each other and nothing else, and withdraws the ones
 * it made that no longer do; one a person filed something on stands. Returns the transfers made now.
 */
export function settlePensionManagerTransfers(): MadeManagerTransfer[] {
  return db.transaction(() => {
    closeSettledTransfers();
    const made = madeByTheMatcher();
    const open = openTransfers().map((o): Side => ({ ...o, transfer: null }));
    const outs = [...open.filter((o) => o.direction === "out"), ...made.map((m): Side => ({ ...m.out, transfer: m.transfer }))];
    const ins = [...open.filter((o) => o.direction === "in"), ...made.map((m): Side => ({ ...m.in, transfer: m.transfer }))];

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
          const known = outs.find((o) => o.account_id === s.accountId && o.occurred_on === day && Math.abs(o.cuotas - d.cuotas) < CUOTA_TOLERANCE);
          const side: Side = known ?? { account_id: s.accountId, direction: "out", occurred_on: day, pesos: d.pesos, cuotas: d.cuotas, transfer: null };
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
    // By the pesos last, over the departures known from a certificate alone too.
    for (const out of outs) {
      for (const inn of ins) if (between(out, inn) && Math.abs(out.pesos - inn.pesos) <= PESOS_ROUNDING) fit(out, inn);
    }

    const pairs: [Side, Side][] = [];
    for (const [out, fitting] of insOf) {
      const [inn] = fitting;
      if (inn && fitting.size === 1 && outsOf.get(inn)?.size === 1) pairs.push([out, inn]);
    }
    const standing = new Set(pairs.flatMap(([out, inn]) => (out.transfer !== null && out.transfer === inn.transfer ? [out.transfer] : [])));
    for (const m of made) {
      if (standing.has(m.transfer)) continue;
      if (!nothingFiled(m.transfer)) {
        standing.add(m.transfer);
        continue;
      }
      deleteMovements([m.transfer]);
      openSide(m.out);
      openSide(m.in);
      console.log(`pension transfer ${m.transfer}, matched by itself, withdrawn: another side that fits it is on file`);
    }

    const written: MadeManagerTransfer[] = [];
    const paired = new Set<Side>();
    for (const [out, inn] of pairs) {
      paired.add(out);
      if ([out, inn].some((s) => s.transfer !== null && standing.has(s.transfer))) continue;
      const [from, to] = [accountById(out.account_id), accountById(inn.account_id)];
      closeSide(out);
      closeSide(inn);
      // Dated the arrival, for the pesos that left.
      const id = insertMovement({
        fromAccountId: from.accountId,
        toAccountId: to.accountId,
        amount: out.pesos,
        currency: HOME_CURRENCY,
        occurredOn: inn.occurred_on,
        note: `Traspaso AFP ${from.afp.toUpperCase()} → ${to.afp.toUpperCase()}`,
        unitsDelta: out.cuotas,
        counterUnitsDelta: inn.cuotas,
        flowKind: FLOW_KIND_AFP_FUND_SWITCH,
      });
      db.prepare(`INSERT INTO pension_manager_transfer_matches (transfer_movement_id, out_occurred_on, in_amount_minor, in_currency) VALUES (?, ?, ?, ?)`).run(
        id, out.occurred_on, toMinorIn(inn.pesos, HOME_CURRENCY), HOME_CURRENCY
      );
      endIfEmptied(from.accountId, out.occurred_on);
      written.push({ movement_id: id, out, in: inn });
    }
    // One that fits several arrivals waits like any other departure.
    for (const side of recordable) {
      if (paired.has(side)) continue;
      openSide(side);
      endIfEmptied(side.account_id, side.occurred_on);
    }
    return written;
  })();
}

/** What the certificates that brought an arrival say left earlier managers and may be it. */
function statementsBeside(arrival: OpenRow): Omit<MoveSide, "occurred_on">[] {
  return db
    .prepare(
      `SELECT fund, period, cuotas, valor_cuota, ${minorAmountSql("amount_minor", "currency")} AS pesos
         FROM pension_arrival_statements WHERE account_id = ? AND arrived_on = ? ORDER BY fund, period, cuotas, valor_cuota`
    )
    .all(arrival.account_id, arrival.occurred_on) as Omit<MoveSide, "occurred_on">[];
}

/** Drops the open sides a transfer on file now answers, whoever wrote it. */
function closeSettledTransfers(): void {
  for (const o of openTransfers()) {
    const side = { fund: "", period: "", occurred_on: o.occurred_on, pesos: o.pesos, cuotas: o.cuotas, valor_cuota: 0 };
    if (legOnFile(o.account_id, o.direction, side, new Set()) === null) continue;
    closeSide(o);
  }
}

const TITLE = "Pension money changed fund manager and only one side is on file";

/** Judges the sides again, a transfer entered by hand having settled its own, then raises or ends each account's condition. */
export function reportOpenPensionTransfers(): void {
  settlePensionManagerTransfers();
  const names = new Map((db.prepare(`SELECT id, name FROM accounts`).all() as { id: number; name: string }[]).map((a) => [a.id, a.name]));
  const byAccount = new Map<string, string[]>();
  for (const o of openTransfers()) {
    const what = `${o.cuotas} cuotas ($${o.pesos}) ${o.direction === "out" ? "left" : "reached"} account ${o.account_id} «${names.get(o.account_id) ?? "?"}» on ${o.occurred_on}`;
    const how =
      o.direction === "out"
        ? `No document says for certain where they went, so the account keeps them at the price they were sold at. The new manager's certificates write the transfer when they arrive; if the app does not read that manager, enter it on this account's page as an outflow to the new account, dated the day they arrived there (at most ${MAX_TRANSIT_DAYS} days after they left), with those pesos and cuotas and the cuotas that arrived there`
        : "The app cannot tell which pension account they came from, so they are not counted in this one. Enter it on this account's page as an inflow from the account they left, with that day, those pesos and cuotas and the cuotas that left there";
    const key = `${KEY_PREFIX}${o.account_id}`;
    byAccount.set(key, [...(byAccount.get(key) ?? []), `${what}. ${how}.`]);
  }
  for (const key of openAppMessageKeys(KEY_PREFIX)) if (!byAccount.has(key)) resolveAppMessages(key);
  for (const [key, lines] of byAccount) raiseConditionOnce(key, TITLE, lines.join(" "));
}
