/**
 * Whether the money a broker's mail states is booked already, whatever route the rows on file took.
 *
 * The importers first look for the row they would write themselves (same two accounts). History from
 * another source (a certificado, the broker's site, a person) books the same money by another route: the
 * wire straight from checking to a goal or to the dollar wallet, where the mails say checking → peso
 * balance and then on. So what is compared here is each mail's own end of the money, exact to the coin:
 *
 * - **a deposit** is pesos leaving checking for the broker: a transfer of those pesos from a checking
 *   account to ANY account of the broker ({@link matchDepositsOnFile});
 * - **a wallet funding** is pesos becoming dollars in the wallet: a transfer into it with those pesos and
 *   those dollars, from the peso balance or from checking ({@link matchConversionsOnFile});
 * - **a trade or a funding stored in parts**: rows of the mail's own day and accounts whose two figures
 *   both add up to the mail's ({@link matchPartsOnFile}).
 *
 * One row may stand for a mail at each end (a wire checking → goal is the arrival's and the
 * investment's), and for one mail only at the same end. The mail's day wins. On another day within the
 * window a row is taken only when nothing else fits: a second row, a plain checking line of the same
 * pesos, or figures that add up on one side only leave the mail for a person.
 */
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { addDaysIso, daysBetweenIso } from "nw-tracker-contracts";
import { BROKER_SETTLEMENT_WINDOW_DAYS, brokerAdapter, type BrokerSlug } from "./brokerAdapter.js";
import { claimedMovementId, matchDepositCheckingLines, type DepositMailQuery } from "./brokerDepositCheckingLines.js";
import { db } from "./db.js";
import { fintualGoalAccountIds } from "./fintualNamedGoals.js";
import { claimLedgerRows } from "./matching/ledgerClaims.js";
import { groupsThatFit } from "./matching/groupsThatFit.js";
import { minorAmountSql } from "./moneySql.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { portfolioCajaClpAccountId } from "./racionalMovementsImport.js";

const AMOUNT_TOLERANCE = 0.005;
const UNITS_TOLERANCE = 0.000001;

export type OnFileVerdict =
  /**
   * These rows are the mail's money (several: its parts). `to_account_id`: where the first one put it.
   * `elsewhere`: rows of the same day and pesos no mail stands for that put them in another account: the
   * money is on file either way, but not where.
   */
  | { rows: number[]; to_account_id: number; elsewhere?: number[] }
  /** These rows may be it, and nothing says which, or whether. */
  | { ambiguous: number[] };

/**
 * The accounts a wire to the broker may have been booked into: its cash accounts, Fintual's goals,
 * Racional's portfolio caja, and the positions traded against its cash.
 */
export function brokerAccountIds(broker: BrokerSlug): number[] {
  const cash = (db.prepare(`SELECT account_id FROM account_roles WHERE role = 'broker_cash' AND substr(param, 1, ?) = ?`).all(broker.length + 1, `${broker}|`) as { account_id: number }[]).map(
    (r) => r.account_id
  );
  const caja = broker === "racional" ? portfolioCajaClpAccountId() : null;
  const cashList = cash.join(",");
  const positions = db
    .prepare(
      `SELECT to_account_id AS id FROM movements WHERE flow_kind = 'stock_buy' AND from_account_id IN (${cashList})
       UNION SELECT from_account_id FROM movements WHERE flow_kind = 'stock_sell' AND to_account_id IN (${cashList})`
    )
    .all() as { id: number }[];
  return [...new Set([...cash, ...(caja == null ? [] : [caja]), ...(broker === "fintual" ? fintualGoalAccountIds() : []), ...positions.map((r) => r.id)])];
}

type TransferRow = {
  id: number;
  occurred_on: string;
  from_account_id: number;
  to_account_id: number;
  amount: number;
  currency: string;
  counter_amount: number | null;
  counter_currency: string | null;
  units_delta: number | string | null;
};

function transfersBetween(from: readonly number[], to: readonly number[], firstDay: string, lastDay: string): TransferRow[] {
  return db
    .prepare(
      `SELECT id, occurred_on, from_account_id, to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency,
              ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency, units_delta
       FROM movements
       WHERE occurred_on BETWEEN ? AND ? AND from_account_id IN (${from.join(",")}) AND to_account_id IN (${to.join(",")})
       ORDER BY occurred_on, id`
    )
    .all(firstDay, lastDay) as TransferRow[];
}

const same = (a: number | string | null, b: number | string | null, tolerance: number): boolean =>
  a != null && b != null && Math.abs(Math.abs(Number(a)) - Math.abs(Number(b))) <= tolerance;
const sumOf = (values: readonly (number | string | null)[]): number | null =>
  values.some((v) => v == null) ? null : values.reduce<number>((sum, v) => sum + Math.abs(Number(v)), 0);
const verdictOf = (rows: readonly TransferRow[]): OnFileVerdict => ({ rows: rows.map((r) => r.id), to_account_id: rows[0]!.to_account_id });

type Query = { occurred_on: string };

/**
 * The one-row match of a batch: the mail's own day first (one row per mail), then, for each mail left,
 * the nearest other day, refused when a second row fits it or `refuses` it. A mail whose rows all went
 * to nearer mails has none.
 */
function claimByDay<Q extends Query>(
  queries: readonly (Q | null)[],
  rowsOf: readonly (readonly TransferRow[])[],
  taken: Set<number>,
  verdicts: (OnFileVerdict | null)[],
  refuses: (index: number, row: TransferRow) => boolean
): void {
  const claim = (accepts: (q: Q, r: TransferRow) => boolean): (TransferRow | null)[] => {
    const claimed = claimLedgerRows(
      queries.map((q, i) =>
        q == null || verdicts[i] != null ? null : rowsOf[i]!.filter((r) => accepts(q, r)).map((r) => ({ id: r.id, distance: Math.abs(daysBetweenIso(q.occurred_on, r.occurred_on)) }))
      ),
      taken
    );
    for (const id of claimed) if (id != null) taken.add(id);
    return claimed.map((id, i) => rowsOf[i]!.find((r) => r.id === id) ?? null);
  };
  for (const [i, row] of claim((q, r) => r.occurred_on === q.occurred_on).entries()) {
    if (!row) continue;
    const elsewhere = rowsOf[i]!.filter((r) => r.occurred_on === row.occurred_on && r.to_account_id !== row.to_account_id && !taken.has(r.id)).map((r) => r.id);
    verdicts[i] = { ...verdictOf([row]), ...(elsewhere.length > 0 ? { elsewhere } : {}) };
  }
  for (const [i, row] of claim(() => true).entries()) {
    if (!row) continue;
    const others = rowsOf[i]!.filter((r) => r.id !== row.id && !taken.has(r.id));
    verdicts[i] = others.length > 0 || refuses(i, row) ? { ambiguous: [row, ...others].map((r) => r.id).sort((a, b) => a - b) } : verdictOf([row]);
  }
}

/**
 * For each deposit of a batch (null: not one), the transfer from checking into the broker that is it, on
 * whatever account of the broker the pesos landed. `taken`: rows another mail stands for at the bank's
 * end. `confirmed`: rows another mail of the batch stands for at the broker's end; a deposit's row on
 * another day that a funding or investment mail also names needs no more proof.
 */
export function matchDepositsOnFile(
  broker: BrokerSlug,
  queries: readonly (DepositMailQuery | null)[],
  taken: ReadonlySet<number>,
  confirmed: ReadonlySet<number>
): (OnFileVerdict | null)[] {
  const verdicts: (OnFileVerdict | null)[] = queries.map(() => null);
  const used = new Set(taken);
  const into = brokerAccountIds(broker);
  const claimedByMail = new Map(
    (db.prepare(`SELECT message_id, movement_id FROM broker_deposit_mail_claims WHERE broker = ?`).all(broker) as { message_id: string; movement_id: number }[]).map((r) => [r.movement_id, r.message_id])
  );
  const checking = listMovementBalanceCashAccountIds();
  const rowsOf = queries.map((q) => {
    // The mail that already stands for a line is that line's, wherever the bank dated it.
    if (q == null || claimedMovementId(q.message_id) != null || into.length === 0) return [];
    const from = [...new Set([...checking, ...q.checking_account_ids])];
    return transfersBetween(from, into, addDaysIso(q.occurred_on, -BROKER_SETTLEMENT_WINDOW_DAYS), q.window_end).filter((r) => r.currency === HOME_CURRENCY);
  });
  const whole = queries.map((q, i) =>
    q == null ? [] : rowsOf[i]!.filter((r) => same(r.amount, q.amount, AMOUNT_TOLERANCE) && (r.occurred_on === q.occurred_on || (claimedByMail.get(r.id) ?? q.message_id) === q.message_id))
  );
  // The mail's own day, one row or the parts that add up to it.
  const ownDay = whole.map((rows, i) => rows.filter((r) => r.occurred_on === queries[i]!.occurred_on));
  claimByDay(queries, ownDay, used, verdicts, () => false);
  for (const [i, q] of queries.entries()) {
    if (q == null || verdicts[i] != null) continue;
    const day = rowsOf[i]!.filter((r) => r.occurred_on === q.occurred_on && !used.has(r.id) && Number(r.amount) < q.amount);
    const groups = [...new Set(day.map((r) => r.from_account_id))].flatMap((from) =>
      groupsThatFit(day.filter((r) => r.from_account_id === from), (g) => same(sumOf(g.map((r) => r.amount)), q.amount, AMOUNT_TOLERANCE))
    );
    settleGroups(i, groups, groups, used, verdicts);
  }
  // Another day: first the rows the batch's other mails name, then any other, held to the plain lines.
  claimByDay(queries, whole.map((rows) => rows.filter((r) => confirmed.has(r.id))), used, verdicts, () => false);
  const lines = matchDepositCheckingLines(queries.map((q, i) => (verdicts[i] == null && whole[i]!.some((r) => !used.has(r.id)) ? q : null)));
  claimByDay(queries, whole, used, verdicts, (i) => lines[i] != null);
  return verdicts;
}

/** The one group of parts that is a mail's; several, or parts of which only one figure adds up (`near`), are for a person. */
function settleGroups(index: number, groups: readonly TransferRow[][], near: readonly TransferRow[][], taken: Set<number>, verdicts: (OnFileVerdict | null)[]): void {
  if (groups.length === 1) {
    for (const r of groups[0]!) taken.add(r.id);
    verdicts[index] = verdictOf(groups[0]!);
  } else if (near.length > 0) {
    verdicts[index] = { ambiguous: [...new Set(near.flat().map((r) => r.id))].sort((a, b) => a - b) };
  }
}

/** A peso → dollar conversion a mail states with both its figures. */
export type ConversionQuery = { occurred_on: string; pesos: number; dollars: number };

/** For each wallet funding of a batch, the transfer that put those dollars in the wallet for those pesos. */
export function matchConversionsOnFile(broker: BrokerSlug, queries: readonly (ConversionQuery | null)[], taken: ReadonlySet<number>): (OnFileVerdict | null)[] {
  const verdicts: (OnFileVerdict | null)[] = queries.map(() => null);
  if (queries.every((q) => q == null)) return verdicts;
  const adapter = brokerAdapter(broker);
  const wallet = adapter.cashAccountId("usd");
  const from = [...new Set([adapter.cashAccountId("clp"), ...listMovementBalanceCashAccountIds()])];
  const rowsOf = queries.map((q) =>
    q == null
      ? []
      : transfersBetween(from, [wallet], addDaysIso(q.occurred_on, -BROKER_SETTLEMENT_WINDOW_DAYS), addDaysIso(q.occurred_on, BROKER_SETTLEMENT_WINDOW_DAYS)).filter(
          (r) => r.currency === HOME_CURRENCY && r.counter_currency === "usd" && same(r.amount, q.pesos, AMOUNT_TOLERANCE) && same(r.counter_amount, q.dollars, AMOUNT_TOLERANCE) // convention-ok: the brokers' wallets are in dollars
        )
  );
  claimByDay(queries, rowsOf, new Set(taken), verdicts, () => false);
  return verdicts;
}

/** A movement a mail states whole and the ledger may hold as several rows: its accounts and both its figures. */
export type PartsQuery = { occurred_on: string; from_account_id: number; to_account_id: number; currency: string; amount: number; second: { of: "units" | "counter"; value: number | string } };

/** For each movement of a batch, the rows of its own day and accounts whose two figures add up to it. */
export function matchPartsOnFile(queries: readonly (PartsQuery | null)[], taken: ReadonlySet<number>): (OnFileVerdict | null)[] {
  const verdicts: (OnFileVerdict | null)[] = queries.map(() => null);
  const used = new Set(taken);
  for (const [i, q] of queries.entries()) {
    if (q == null) continue;
    const rows = transfersBetween([q.from_account_id], [q.to_account_id], q.occurred_on, q.occurred_on).filter(
      (r) => r.currency === q.currency && !used.has(r.id) && Number(r.amount) < q.amount
    );
    const near = groupsThatFit(rows, (g) => same(sumOf(g.map((r) => r.amount)), q.amount, AMOUNT_TOLERANCE));
    const agree = near.filter((g) =>
      q.second.of === "units" ? same(sumOf(g.map((r) => r.units_delta)), q.second.value, UNITS_TOLERANCE) : same(sumOf(g.map((r) => r.counter_amount)), q.second.value, AMOUNT_TOLERANCE)
    );
    settleGroups(i, agree, near, used, verdicts);
  }
  return verdicts;
}

/** What a row the ledger may hold by another route says to the person who settles it. */
export function onFileAmbiguousReason(movementIds: readonly number[]): string {
  return `the ledger may hold this money already (movement${movementIds.length === 1 ? "" : "s"} ${movementIds.join(", ")}), and day and amounts cannot say so for certain — compare them, and enter the mail's movement by hand if it is another one`;
}
