/**
 * Money that moves between two pension accounts: a change of fund (`pensionCertificateRows.ts` pairs its two
 * sides) and a change of fund manager, both one `afp_fund_switch` transfer, no income and no expense.
 *
 * A change of manager reaches the app one side at a time, or never. The new manager's certificate states
 * both: what left the old one, in its units and at its price, and what arrived. An arrival is matched with
 * the one account that holds exactly those units and whose manager had that price; with no other pension
 * account on file holding anything it is the account's opening balance. A departure on the old manager's own
 * certificate waits for the arrival; the two are matched when each is the only one, the arrival no earlier.
 * Pesos never match two sides: they differ by up to 2 % while the money is out of the market.
 *
 * A side with no match writes no movement: it is kept in `pension_open_transfers`, the balance checks count
 * it, the old account keeps its units at the day's price they were sold at, and `pension-transfer:<account>`
 * tells the person, who enters the transfer by hand. The next read finds it by its units and closes it.
 */
import { listAfpFundAccounts, type AfpFundAccount } from "./afpAccounts.js";
import { endAfpDisplay } from "./afpUnoOfficialSync.js";
import { afpCuotasCumulativeThroughDate } from "./afpUnoValuation.js";
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { db } from "./db.js";
import { HOME_CURRENCY, toMinorIn } from "./displayUnits.js";
import { minorAmountSql } from "./moneySql.js";
import { FLOW_KIND_AFP_FUND_SWITCH } from "./movementFlowType.js";
import { insertMovement } from "./movementWrites.js";
import type { MoveSide, ReadCertificates } from "./pensionCertificateRows.js";
import { CUOTA_TOLERANCE, certificateRowPriceWindow, firstVisibleDayOfValue } from "./pensionLedgerShape.js";

const KEY_PREFIX = "pension-transfer:";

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

/** The transfer on file that is this side, by its units; the one dated nearest when two moved the same. */
function legOnFile(accountId: number, direction: "in" | "out", side: MoveSide, used: ReadonlySet<number>): number | null {
  const gap = (l: Leg) => Math.abs(Date.parse(l.occurred_on) - Date.parse(side.occurred_on));
  const legs = (stmtLegs.all({ id: accountId }) as Leg[])
    .filter((l) => !used.has(l.id))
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
          return day !== null && day <= a.occurred_on ? [{ s, d, day }] : [];
        });
    });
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
      add(a, 1, "manager_transfer", { state: "open", direction: "in" });
      continue;
    }
    add(a, 1, "manager_transfer", {
      state: "new",
      transfer: {
        from: { accountId: only.s.accountId, afp: only.s.afp, fund: only.s.fund, soldOn: only.day, cuotas: only.d.cuotas },
        to: { accountId: id, cuotas: a.cuotas },
        occurredOn: a.occurred_on,
        pesos: only.d.pesos,
        note: `Traspaso AFP ${only.s.afp.toUpperCase()} → ${name}`,
      },
    });
  }

  const leaving = read.departures.filter((d) => {
    const id = accountOf(d.fund);
    const onFile = legOnFile(id, "out", d, used);
    if (onFile === null) return true;
    used.add(onFile);
    add(d, -1, "manager_transfer", { state: "present", movement_id: onFile });
    return false;
  });
  const ownIds = new Set(accounts.filter((a) => a.afp === manager).map((a) => a.accountId));
  for (const d of leaving) {
    const id = accountOf(d.fund);
    const arrived = open.filter((o) => o.direction === "in" && !ownIds.has(o.account_id));
    const only = leaving.length === 1 && arrived.length === 1 ? arrived[0] : undefined;
    if (!only || only.occurred_on < d.occurred_on) {
      add(d, -1, "manager_transfer", { state: "open", direction: "out" });
      continue;
    }
    const to = accounts.find((a) => a.accountId === only.account_id);
    if (!to) throw new Error(`pension: the open transfer of account ${only.account_id} is on no AFP account`);
    add(d, -1, "manager_transfer", {
      state: "new",
      transfer: {
        from: { accountId: id, afp: manager, fund: d.fund, soldOn: d.occurred_on, cuotas: d.cuotas },
        to: { accountId: only.account_id, cuotas: only.cuotas },
        occurredOn: only.occurred_on,
        pesos: d.pesos,
        note: `Traspaso AFP ${name} → ${to.afp.toUpperCase()}`,
      },
    });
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
        ? "No document says where they went yet, so the account keeps them at the price they were sold at. The new manager's certificates write the transfer when they arrive; if the app does not read that manager, enter it on this account's page as an outflow to the new account, with those pesos and cuotas and the cuotas that arrived there"
        : "The app cannot tell which pension account they came from, so they are not counted in this one. Enter it on this account's page as an inflow from the account they left, with that day, those pesos and cuotas and the cuotas that left there";
    const key = `${KEY_PREFIX}${o.account_id}`;
    byAccount.set(key, [...(byAccount.get(key) ?? []), `${what}. ${how}.`]);
  }
  for (const key of openAppMessageKeys(KEY_PREFIX)) if (!byAccount.has(key)) resolveAppMessages(key);
  for (const [key, lines] of byAccount) raiseConditionOnce(key, TITLE, lines.join(" "));
}
