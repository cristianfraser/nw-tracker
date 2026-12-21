/**
 * The demo's missed IBKR interest credit (docs/demo-triage-plan.md, S1): the triage's one open,
 * fixable finding. IBKR states more dollar cash than the app holds by exactly one credit-interest
 * adjustment its movement list shows and the ledger lacks; the morning pick finds the coded
 * `broker.listed_missing` rule's fix and proves it, and the condition stays open for a visitor to
 * see the fix waiting.
 *
 * IBKR has no feeder in the app, so its cash reads and its list compare are written here, after the
 * nightly runs, through the real writers: `applyBrokerBalances` (the check, its streak and its
 * notification) and `recordBrokerListCompare` (the evidence the rule reads). Four nights back IBKR
 * agrees with the ledger; three nights back it states the credit (dated that day), which the ledger
 * lacks; two nights back the same difference stands a second read, which raises the condition, and
 * the list is compared. The credit is not in the story: nothing in the ledger, the invariants or the
 * tax passes moves. Rows the writers stamp with the wall clock are re-dated to the read's instant.
 */
import type { BrokerBalancesPayload } from "nw-tracker-contracts";
import { accountOrNull, brokerCashAccountIdIn } from "../brokerAdapter.js";
import { applyBrokerBalances, brokerCashLedgerBalance } from "../brokerBalances.js";
import { stampBrokerListCompared } from "../brokerHoldings.js";
import { chileCalendarAddDays, dateAtTimeZoneWallClock } from "../chileDate.js";
import { recordBrokerListCompare } from "../conditionTriage/brokerListCompares.js";
import { db } from "../db.js";
import { roundToCurrency } from "../displayUnits.js";
import type { Ymd } from "./person.js";
import type { Rng } from "./rng.js";

/** Minutes after the nightly slot (22:30) IBKR's cash is read: once the nightly's imports are in. */
const READ_MINUTE = 50;

function sqliteUtc(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

/** The nights of the story, counted back from `today`: the agreeing read, the credit, the second read. */
function storyNights(today: Ymd): { agrees: Ymd; credit: Ymd; second: Ymd } {
  return { agrees: chileCalendarAddDays(today, -4), credit: chileCalendarAddDays(today, -3), second: chileCalendarAddDays(today, -2) };
}

/** The credit's dollars: a few dollars, two decimals, from the story's own stream. */
function creditUsd(r: Rng): number {
  return r.int(300, 999) / 100;
}

/**
 * IBKR's cash read after the nightly of `ymd`, when `ymd` is one of the story's nights and the person
 * holds an IBKR account. `r` is the story's own stream (the same every night it is asked).
 */
export function writeIbkrCashRead(ymd: Ymd, today: Ymd, r: Rng): void {
  const nights = storyNights(today);
  if (ymd !== nights.agrees && ymd !== nights.credit && ymd !== nights.second) return;
  const cash = accountOrNull(() => brokerCashAccountIdIn("ibkr", "usd"));
  if (cash == null) return;
  const credit = creditUsd(r);
  const at = dateAtTimeZoneWallClock(ymd, 22, READ_MINUTE, "America/Santiago");
  const ledger = brokerCashLedgerBalance(cash, "usd", ymd);
  const stated = roundToCurrency(ymd === nights.agrees ? ledger : ledger + credit, "usd");
  const before = maxId("app_messages");
  const firstRead = maxId("broker_balance_reads");
  const payload: BrokerBalancesPayload = {
    broker: "ibkr",
    read_at: at.toISOString(),
    balances: [{ currency: "usd", cash: stated, stated: { total_cash_value: stated }, stated_at: null }],
  };
  applyBrokerBalances(payload, `demo:ibkr-cash|${ymd}`);
  if (ymd === nights.second) {
    const firstCompare = maxId("broker_list_compares");
    const listed = {
      list_id: `demo-ibkr-${nights.credit}-interest`,
      occurred_on: nights.credit,
      occurred_at: dateAtTimeZoneWallClock(nights.credit, 9, 0, "America/Santiago").toISOString(),
      kind: "interest",
      ticker: null,
      amount: credit,
      currency: "usd",
      units: null,
      counter_amount: null,
      counter_currency: null,
      title: "USD credit interest adjustment",
    };
    recordBrokerListCompare({
      broker: "ibkr",
      readAt: at.toISOString(),
      list: { movements: [listed] },
      problems: [{ kind: "listed_missing", movement_id: null, listed, why: `interest of ${credit} USD on ${nights.credit} is not in the ledger`, booked_units: null, gate: null }],
      written: 0,
    });
    stampBrokerListCompared("ibkr", at.toISOString());
    db.prepare(`UPDATE broker_list_compares SET created_at = ? WHERE id > ?`).run(sqliteUtc(at), firstCompare);
  }
  db.prepare(`UPDATE broker_balance_reads SET created_at = ? WHERE id > ?`).run(sqliteUtc(at), firstRead);
  db.prepare(`UPDATE app_messages SET created_at = ? WHERE id > ?`).run(sqliteUtc(at), before);
}

function maxId(table: "app_messages" | "broker_balance_reads" | "broker_list_compares"): number {
  return (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM ${table}`).get() as { id: number }).id;
}
