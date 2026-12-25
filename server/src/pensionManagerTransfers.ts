/**
 * Money that moves between two pension accounts: a change of fund (`pensionCertificateRows.ts` pairs its two
 * sides) and a change of fund manager, both one `afp_fund_switch` transfer, no income and no expense.
 *
 * A change of manager reaches the app one side at a time, or never. Units of two managers never compare. What
 * proves the two sides are one, the arrival no earlier than the departure and at most
 * `MATCH_WINDOWS.pension_manager_transfer` after it, is either:
 *  - the new manager's certificate, when it states what left the old one: the one account that holds exactly those
 *    units and whose manager had that price. The arrival's pesos may differ by what the market moved meanwhile
 *    (real ones differed by up to 2 %);
 *  - without that, the same pesos on both, to the peso each document rounds to, with one departure and one
 *    arrival that fit. Being the only two open proves nothing.
 * With no other pension account on file holding anything, an arrival is the account's opening balance.
 *
 * A side with no match writes no movement: it is kept in `pension_open_transfers`, the balance checks count
 * it, the old account keeps its units at the day's price they were sold at, and `pension-transfer:<account>`
 * tells the person, who enters the transfer by hand. The next read finds it by its units and closes it.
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
import { insertMovement } from "./movementWrites.js";
import type { MoveSide, ReadCertificates } from "./pensionCertificateRows.js";
import { CUOTA_TOLERANCE, certificateRowPriceWindow, firstVisibleDayOfValue } from "./pensionLedgerShape.js";

const KEY_PREFIX = "pension-transfer:";

const { daysAfter: MAX_TRANSIT_DAYS, toleranceFraction: MAX_MARKET_MOVE } = MATCH_WINDOWS.pension_manager_transfer;
/** A certificate prints whole pesos. */
const PESOS_ROUNDING = 1;

type DatedPesos = { occurred_on: string; pesos: number };

const inTransit = (outDay: string, inDay: string) => inDay >= outDay && Math.abs(daysBetweenIso(outDay, inDay)) <= MAX_TRANSIT_DAYS;
const samePesosInTransit = (out: DatedPesos, inn: DatedPesos) =>
  inTransit(out.occurred_on, inn.occurred_on) && Math.abs(out.pesos - inn.pesos) <= PESOS_ROUNDING;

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
  const accounts = listAfpFundAccounts();
  const open = openTransfers();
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

  // Arrivals: every other manager's account that still holds units is where one may come from.
  const waiting: MoveSide[] = [];
  for (const a of read.arrivals) {
    const id = accountOf(a.fund);
    const opening = openingOf(id);
    const onFile = legOnFile(id, "in", a, used);
    if (onFile !== null) {
      used.add(onFile);
      add(a, 1, "manager_transfer", { state: "present", movement_id: onFile });
    } else if (opening && opening.occurred_on === a.occurred_on && Math.abs(opening.cuotas - a.cuotas) < CUOTA_TOLERANCE) {
      add(a, 1, "manager_transfer", { state: "present", movement_id: opening.id });
    } else waiting.push(a);
  }
  const senders = accounts.filter((s) => s.afp !== manager && afpCuotasCumulativeThroughDate(s.accountId, "9999-12-31") >= CUOTA_TOLERANCE);
  const fitting = (a: MoveSide) =>
    senders.flatMap((s) => {
      const held = afpCuotasCumulativeThroughDate(s.accountId, "9999-12-31");
      return read.earlierDepartures
        .filter((d) => Math.abs(d.cuotas - held) < CUOTA_TOLERANCE)
        .flatMap((d) => {
          const day = soldOn(s, d);
          const pesosFit = Math.abs(a.pesos - d.pesos) <= d.pesos * MAX_MARKET_MOVE + PESOS_ROUNDING;
          return day !== null && inTransit(day, a.occurred_on) && pesosFit ? [{ s, d, day }] : [];
        });
    });
  const ownIds = new Set(accounts.filter((a) => a.afp === manager).map((a) => a.accountId));
  const openElsewhere = (direction: "in" | "out") => open.filter((o) => o.direction === direction && !ownIds.has(o.account_id));
  const accountById = (accountId: number): AfpFundAccount => {
    const found = accounts.find((a) => a.accountId === accountId);
    if (!found) throw new Error(`pension: account ${accountId} of a change of manager is no AFP fund's`);
    return found;
  };
  /** Dated the arrival, for the pesos that left. */
  const managerTransfer = (from: AfpFundAccount, left: DatedPesos & { cuotas: number }, to: AfpFundAccount, arrived: DatedPesos & { cuotas: number }): NewTransfer => ({
    from: { accountId: from.accountId, afp: from.afp, fund: from.fund, soldOn: left.occurred_on, cuotas: left.cuotas },
    to: { accountId: to.accountId, cuotas: arrived.cuotas },
    occurredOn: arrived.occurred_on,
    pesos: left.pesos,
    note: `Traspaso AFP ${from.afp.toUpperCase()} → ${to.afp.toUpperCase()}`,
  });
  /** Accounts whose departure a certificate has already matched in this read. */
  const emptied = new Set<number>();
  const unstated: MoveSide[] = [];
  for (const a of waiting) {
    const id = accountOf(a.fund);
    if (senders.length === 0 && openingOf(id) === null) {
      add(a, 1, "manager_transfer", { state: "opening" });
      continue;
    }
    // Two arrivals (a balance in two funds) are told apart by the fund the units left and reached.
    const found = fitting(a).filter((f) => waiting.length === 1 || f.d.fund === a.fund);
    const only = found.length === 1 ? found[0] : undefined;
    if (!only || (waiting.length > 1 && waiting.filter((w) => w.fund === a.fund).length > 1)) {
      if (found.length === 0) unstated.push(a);
      else add(a, 1, "manager_transfer", { state: "open", direction: "in" });
      continue;
    }
    emptied.add(only.s.accountId);
    add(a, 1, "manager_transfer", { state: "new", transfer: managerTransfer(only.s, { ...only.d, occurred_on: only.day }, accountById(id), a) });
  }

  // Arrivals no certificate says the origin of: the departure on file of the same pesos, one to one.
  for (const a of unstated) {
    const departed = openElsewhere("out").filter((o) => !emptied.has(o.account_id) && samePesosInTransit(o, a));
    const only = departed.length === 1 ? departed[0] : undefined;
    if (!only || [...waiting, ...openElsewhere("in")].filter((i) => samePesosInTransit(only, i)).length !== 1) {
      add(a, 1, "manager_transfer", { state: "open", direction: "in" });
      continue;
    }
    add(a, 1, "manager_transfer", { state: "new", transfer: managerTransfer(accountById(only.account_id), only, accountById(accountOf(a.fund)), a) });
  }

  const leaving = read.departures.filter((d) => {
    const id = accountOf(d.fund);
    const onFile = legOnFile(id, "out", d, used);
    if (onFile === null) return true;
    used.add(onFile);
    add(d, -1, "manager_transfer", { state: "present", movement_id: onFile });
    return false;
  });
  for (const d of leaving) {
    const arrived = openElsewhere("in").filter((o) => samePesosInTransit(d, o));
    const only = arrived.length === 1 ? arrived[0] : undefined;
    if (!only || [...leaving, ...openElsewhere("out")].filter((o) => samePesosInTransit(o, only)).length !== 1) {
      add(d, -1, "manager_transfer", { state: "open", direction: "out" });
      continue;
    }
    add(d, -1, "manager_transfer", { state: "new", transfer: managerTransfer(accountById(accountOf(d.fund)), d, accountById(only.account_id), only) });
  }
  return out;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Writes the new transfers and the open sides of a plan; returns each transfer's movement id. */
export function writePensionMoves(moves: ReadonlyMap<string, readonly PlannedMove[]>, accountOf: (fund: string) => number): Map<NewTransfer, number> {
  const ids = new Map<NewTransfer, number>();
  for (const [fund, list] of moves) {
    for (const m of list) {
      if (m.state === "open") {
        db.prepare(
          `INSERT INTO pension_open_transfers (account_id, direction, occurred_on, amount_minor, currency, cuotas) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(account_id, direction, occurred_on) DO NOTHING`
        ).run(accountOf(fund), m.direction, m.side.occurred_on, toMinorIn(m.side.pesos, HOME_CURRENCY), HOME_CURRENCY, m.side.cuotas);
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
  endEmptiedSeries(moves, accountOf);
  return ids;
}

/** The display series of a fund a move emptied ends the day it was sold, whether its other side is known or not. */
function endEmptiedSeries(moves: ReadonlyMap<string, readonly PlannedMove[]>, accountOf: (fund: string) => number): void {
  const accounts = new Map(listAfpFundAccounts().map((a) => [a.accountId, a]));
  const emptied = (id: number) => Math.abs(afpCuotasCumulativeThroughDate(id, "9999-12-31") + openTransferCuotas(id)) < CUOTA_TOLERANCE;
  const end = (id: number, day: string) => {
    const a = accounts.get(id);
    if (!a) throw new Error(`pension: account ${id} is no AFP fund's`);
    if (emptied(id)) endAfpDisplay(a, day);
  };
  for (const [fund, list] of moves) {
    for (const m of list) {
      if (m.state === "new") end(m.transfer.from.accountId, m.transfer.from.soldOn);
      else if (m.state === "open" && m.direction === "out") end(accountOf(fund), m.side.occurred_on);
    }
  }
}

/** Drops the open sides a transfer on file now answers, whoever wrote it. */
function closeSettledTransfers(): void {
  for (const o of openTransfers()) {
    const side = { fund: "", period: "", occurred_on: o.occurred_on, pesos: o.pesos, cuotas: o.cuotas, valor_cuota: 0 };
    if (legOnFile(o.account_id, o.direction, side, new Set()) === null) continue;
    db.prepare(`DELETE FROM pension_open_transfers WHERE account_id = ? AND direction = ? AND occurred_on = ?`).run(o.account_id, o.direction, o.occurred_on);
  }
}

const TITLE = "Pension money changed fund manager and only one side is on file";

/** Closes what a transfer entered by hand settled, then raises or ends each account's condition. */
export function reportOpenPensionTransfers(): void {
  closeSettledTransfers();
  const names = new Map((db.prepare(`SELECT id, name FROM accounts`).all() as { id: number; name: string }[]).map((a) => [a.id, a.name]));
  const byAccount = new Map<string, string[]>();
  for (const o of openTransfers()) {
    const what = `${o.cuotas} cuotas ($${o.pesos}) ${o.direction === "out" ? "left" : "reached"} account ${o.account_id} «${names.get(o.account_id) ?? "?"}» on ${o.occurred_on}`;
    const how =
      o.direction === "out"
        ? `No document says where they went yet, so the account keeps them at the price they were sold at. The new manager's certificates write the transfer when they arrive; if the app does not read that manager, enter it on this account's page as an outflow to the new account, dated the day they arrived there (at most ${MAX_TRANSIT_DAYS} days after they left), with those pesos and cuotas and the cuotas that arrived there`
        : "The app cannot tell which pension account they came from, so they are not counted in this one. Enter it on this account's page as an inflow from the account they left, with that day, those pesos and cuotas and the cuotas that left there";
    const key = `${KEY_PREFIX}${o.account_id}`;
    byAccount.set(key, [...(byAccount.get(key) ?? []), `${what}. ${how}.`]);
  }
  for (const key of openAppMessageKeys(KEY_PREFIX)) if (!byAccount.has(key)) resolveAppMessages(key);
  for (const [key, lines] of byAccount) raiseConditionOnce(key, TITLE, lines.join(" "));
}
