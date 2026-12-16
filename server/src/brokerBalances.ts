/**
 * The cash a broker states (`broker.balances`) against the broker's cash ledger: Fintual's dollar
 * wallet and peso balance, Racional's dollar cash. The redundant check behind the mail imports: a
 * mail the importers never booked (or booked twice) leaves the ledger off the broker's own figure.
 *
 * Each read is recorded with its verdict (`broker_balance_reads`): the ledger of the broker's cash
 * account (`brokerAdapter(broker).cashAccountId`) at the Chile day of the read, through the display
 * readers (every row known by today counts), equal to the broker's figure to the currency's coin.
 * Mails trail the broker by minutes to hours, so one differing read proves nothing: a difference
 * notifies once it stood for two reads in a row unchanged (under {@link brokerBalanceConditionKey},
 * once per difference), and a read that agrees resolves it. A difference that keeps changing is in
 * every read's verdict (the run log) but notifies only when it settles.
 *
 * Each verdict says whether the broker's movement list was compared since its difference appeared
 * (`list_compared`, stamped by `stampBrokerListCompared` in brokerHoldings.ts): the feeder reads the
 * list while it is false, so a list skipped for a pending order is read on a later run.
 */
import type { BrokerBalancesApplyDetails, BrokerBalancesPayload, BrokerBalanceVerdict } from "nw-tracker-contracts";
import { brokerAdapter } from "./brokerAdapter.js";
import { chileWallClockAt } from "./chileDate.js";
import { clpCashBalanceClpAt } from "./clpCashAccounts.js";
import { db } from "./db.js";
import { currencyMinorDigits, isHomeCurrency, roundToCurrency } from "./displayUnits.js";
import { isForeignCashAccountIn } from "./cashCurrency.js";
import { foreignCashBalanceAt } from "./foreignCashAccounts.js";
import { insertAppMessage, resolveAppMessages } from "./appMessages.js";
import { pesosOrDollars } from "./ingestCurrencies.js";

/** The notification a broker cash figure that stays off the ledger raises. */
export const BROKER_BALANCE_DIFFERS_TITLE = "Broker cash differs from the app";

/** The condition a broker cash account's balance in one currency differing from the app reports. */
export function brokerBalanceConditionKey(accountId: number, currency: string): string {
  return `broker-balance:${accountId}:${currency}`;
}

/** Reads in a row with one unchanged difference before it notifies. */
export const BROKER_BALANCE_NOTIFY_STREAK = 2;

/** A broker cash account's ledger in its own currency at `ymd`, to the coin. */
export function brokerCashLedgerBalance(accountId: number, currency: string, ymd: string): number {
  if (isHomeCurrency(currency)) return roundToCurrency(clpCashBalanceClpAt(accountId, ymd), currency);
  if (!isForeignCashAccountIn(accountId, currency)) {
    throw new Error(`account ${accountId} is a broker's ${currency.toUpperCase()} cash but is not a ${currency.toUpperCase()} cash account`);
  }
  return foreignCashBalanceAt(accountId, ymd);
}

/** The streak a verdict continues: the same difference as the previous read of the account and currency. */
export function nextMismatchStreak(diff: number, previous: { status: string; diff: number; streak: number } | null): number {
  if (diff === 0) return 0;
  return previous != null && previous.status === "mismatch" && previous.diff === diff ? previous.streak + 1 : 1;
}

function fmt(n: number, currency: string): string {
  if (isHomeCurrency(currency)) return `$${Math.round(n)}`;
  return `${currency.toUpperCase()} ${n.toFixed(currencyMinorDigits(currency))}`;
}

export function formatBrokerBalanceVerdict(broker: string, v: Omit<BrokerBalanceVerdict, "line">): string {
  const head = `${v.status === "ok" ? "ok      " : "MISMATCH"} ${broker} ${v.account_name} (${v.currency.toUpperCase()})`;
  const body = `broker ${fmt(v.broker_cash, v.currency)} · app ${fmt(v.ledger_cash, v.currency)}`;
  if (v.status === "ok") return `${head}: ${body}`;
  const sign = v.diff > 0 ? "+" : "";
  const wait = v.notified
    ? " — notified"
    : v.streak < BROKER_BALANCE_NOTIFY_STREAK
      ? " — waiting for the next read (a mail may still be on its way)"
      : "";
  const open = v.open_withdrawals.length > 0
    ? `; withdrawal(s) requested, wire not booked yet: ${v.open_withdrawals.map((w) => `${fmt(w.gross_amount, v.currency)} on ${w.requested_at.slice(0, 10)}`).join(", ")}`
    : "";
  return `${head}: ${body} · app − broker ${sign}${fmt(v.diff, v.currency)}, ${v.streak} read(s) in a row${wait}${open}`;
}

/**
 * The broker's stored withdrawal requests in `currency` whose wire is not booked
 * (`incoming_wire_bookings`): the ledger moves only when the wire lands.
 */
function openWithdrawals(broker: string, currency: string): BrokerBalanceVerdict["open_withdrawals"] {
  return db
    .prepare(
      `SELECT r.requested_at, r.gross_amount, r.due_on FROM broker_withdrawal_requests r
       LEFT JOIN incoming_wire_bookings b ON b.request_message_id = r.message_id
       WHERE r.broker = ? AND r.currency = ? AND b.request_message_id IS NULL
       ORDER BY r.requested_at`
    )
    .all(broker, currency) as BrokerBalanceVerdict["open_withdrawals"];
}

/**
 * Records one read and judges each currency. Runs inside the receiver's transaction: a dry run
 * rolls back the rows and the notifications with it.
 */
export function applyBrokerBalances(payload: BrokerBalancesPayload, sourceRef: string): BrokerBalancesApplyDetails {
  const adapter = brokerAdapter(payload.broker);
  const ymd = chileWallClockAt(new Date(payload.read_at)).ymd;
  const previousOf = db.prepare(
    `SELECT status, diff, streak, list_compared_at FROM broker_balance_reads
     WHERE account_id = ? AND currency = ? ORDER BY id DESC LIMIT 1`
  );
  const ins = db.prepare(
    `INSERT INTO broker_balance_reads
       (broker, source_ref, read_at, currency, account_id, broker_cash, stated_json, stated_at, ledger_cash, diff, status, streak, list_compared_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const verdicts: BrokerBalanceVerdict[] = [];
  for (const b of payload.balances) {
    const currency = pesosOrDollars(b.currency, `broker.balances (${payload.broker})`);
    const accountId = adapter.cashAccountId(currency);
    const name = (db.prepare(`SELECT name FROM accounts WHERE id = ?`).get(accountId) as { name: string }).name;
    const brokerCash = roundToCurrency(b.cash, currency);
    const ledger = brokerCashLedgerBalance(accountId, currency, ymd);
    const diff = roundToCurrency(ledger - brokerCash, currency);
    const previous =
      (previousOf.get(accountId, currency) as { status: string; diff: number; streak: number; list_compared_at: string | null } | undefined) ?? null;
    const streak = nextMismatchStreak(diff, previous);
    const status = diff === 0 ? "ok" : "mismatch";
    // A later read of the same difference carries the stamp of the list compared for it.
    const listComparedAt = status === "mismatch" && streak > 1 ? (previous?.list_compared_at ?? null) : null;
    ins.run(payload.broker, sourceRef, payload.read_at, currency, accountId, brokerCash, JSON.stringify(b.stated), b.stated_at, ledger, diff, status, streak, listComparedAt);
    const key = brokerBalanceConditionKey(accountId, currency);
    const verdict: Omit<BrokerBalanceVerdict, "line"> = {
      currency,
      account_id: accountId,
      account_name: name,
      broker_cash: brokerCash,
      ledger_cash: ledger,
      diff,
      status,
      streak,
      notified: false,
      resolved: 0,
      list_compared: status === "ok" || listComparedAt != null,
      open_withdrawals: openWithdrawals(payload.broker, currency),
    };
    if (status === "ok") {
      verdict.resolved = resolveAppMessages(key);
    } else if (streak === BROKER_BALANCE_NOTIFY_STREAK) {
      verdict.notified = true;
      const stated = Object.entries(b.stated).map(([k, v]) => `${k} ${v}`).join(", ");
      insertAppMessage(
        "notification",
        BROKER_BALANCE_DIFFERS_TITLE,
        `${formatBrokerBalanceVerdict(payload.broker, verdict)}\n\n` +
          `Two reads in a row found the same difference: a movement the ledger misses or holds twice ` +
          `(a mail never imported, a movement entered twice, a withdrawal whose wire is not booked yet). ` +
          `The broker also states: ${stated || "nothing else"}.`,
        { conditionKey: key }
      );
    }
    verdicts.push({ ...verdict, line: formatBrokerBalanceVerdict(payload.broker, verdict) });
  }
  return { broker: payload.broker, verdicts };
}
