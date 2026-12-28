/**
 * The unemployment fund account valued from its mailed statements alone.
 *
 * The fund mails the statement; the certificate that prints each contribution, on its day, is only on
 * its site, behind a sign-in. Without it the account is a **stated balance**: each printed balance is
 * a `valuations` row on its own day, and holds until the next one (an `afc` account with no unit-value
 * series reads its stored marks, `accountProfile.ts`). The first is the first statement's closing.
 *
 * What moved the balance is written as movements **on the day of the balance that shows it**
 * (`unemployment_fund_statement_movements`): the contributions the statement prints and what was
 * brought forward are money in, a withdrawal is money out, and what is left of the change is gain
 * (`unemploymentFundStatementPlan.ts`). A statement prints a contribution's month, never its day, and
 * a movement on any earlier day would raise the balance before a document states it
 * (`storedMarkFlowCarry.ts`). A payment the bank lists lowers the balance on its own day
 * (`unemploymentFundPayments.ts`), and the statement that prints it then only confirms it.
 *
 * Everything is derived from the stored statements on every send, so neither the order they arrive in
 * nor a repeated send changes the result. Once the certificate comes the account holds units
 * (`afcCertImport.ts`), and the statements keep only the months the certificate does not reach.
 */
import type { UnemploymentFundDocumentsPayload } from "nw-tracker-contracts";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { AFC_CIC_SERIES_KEY } from "./afcCicSeries.js";
import { UNEMPLOYMENT_FUND_ACCOUNT_IMPORT_KEY } from "./accountIdentityKeys.js";
import { db } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";
import { toMinorIn } from "./displayUnits.js";
import { bookedArrivalOn, movementArrival, movementArrivesAs, type BookedStretches } from "./flows/flowFirstSeen.js";
import { createImportedAccount } from "./importedAccounts.js";
import { minorAmountSql } from "./moneySql.js";
import { deleteMovements, insertMovement, restateMovementUnits } from "./movementWrites.js";
import {
  issuedAfter,
  planStatementIntervals,
  statedBalances,
  statedMovements,
  UnemploymentFundStatementConflict,
  type Outflow,
  type StatedMovement,
  type StatementInterval,
  type StatementPart,
  type UnemploymentFundStatementFact,
} from "./unemploymentFundStatementPlan.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

type Statement = UnemploymentFundDocumentsPayload["statements"][number];

// ---------------------------------------------------------------------------------------------
// The account
// ---------------------------------------------------------------------------------------------

/** The unemployment fund account: by its import key, or on the fund's unit-value series. Null when there is none. */
export function findUnemploymentFundAccountId(): number | null {
  const rows = db
    .prepare(`SELECT id FROM accounts WHERE import_key = ? OR fund_series_key = ? ORDER BY id`)
    .all(UNEMPLOYMENT_FUND_ACCOUNT_IMPORT_KEY, AFC_CIC_SERIES_KEY) as { id: number }[];
  if (rows.length > 1) throw new Error(`unemployment fund: expected one account, found ${rows.map((r) => r.id).join(", ")}`);
  return rows[0]?.id ?? null;
}

export function ensureUnemploymentFundAccount(): number {
  return findUnemploymentFundAccountId() ?? createImportedAccount({ assetGroupSlug: "retirement_afp_afc__afc", name: "AFC", importKey: UNEMPLOYMENT_FUND_ACCOUNT_IMPORT_KEY });
}

export function unemploymentFundHoldsUnits(accountId: number): boolean {
  const row = db.prepare(`SELECT fund_series_key FROM accounts WHERE id = ?`).get(accountId) as { fund_series_key: string | null } | undefined;
  if (!row) throw new Error(`unemployment fund: unknown account ${accountId}`);
  return row.fund_series_key === AFC_CIC_SERIES_KEY;
}

/** The day of the newest balance of an account valued from its statements alone; null for any other account. */
export function statementsValuedThrough(accountId: number): string | null {
  return dbStateMemo("unemployment_fund_statements_through", accountId, () => {
    const row = db
      .prepare(
        `SELECT MAX(s.closed_on) AS day FROM unemployment_fund_statements s JOIN accounts a ON a.id = s.account_id
          WHERE a.id = ? AND a.fund_series_key IS NULL`
      )
      .get(accountId) as { day: string | null };
    return row.day;
  });
}

// ---------------------------------------------------------------------------------------------
// The stored statements
// ---------------------------------------------------------------------------------------------

export function statementFact(s: Statement): UnemploymentFundStatementFact {
  const months = new Map<string, number>();
  for (const d of s.detail) months.set(d.pay_month, (months.get(d.pay_month) ?? 0) + d.amount);
  return {
    opened_on: s.opening.date,
    opening: s.opening.balance,
    closed_on: s.closing.date,
    closing: s.closing.balance,
    issued_on: s.issued_on ?? null,
    contributions: s.contributions,
    contributions_derived: s.contributions_derived === true,
    withdrawals: s.account_use,
    months,
  };
}

type StatementRow = Omit<UnemploymentFundStatementFact, "contributions_derived" | "months"> & { id: number; contributions_derived: number };

/** The account's stored statements, by closing then opening day. */
export function storedStatements(accountId: number): (UnemploymentFundStatementFact & { id: number })[] {
  const rows = db
    .prepare(
      `SELECT id, opened_on, closed_on, issued_on, contributions_derived,
              ${minorAmountSql("opening_minor", "currency")} AS opening, ${minorAmountSql("closing_minor", "currency")} AS closing,
              ${minorAmountSql("contributions_minor", "currency")} AS contributions, ${minorAmountSql("withdrawals_minor", "currency")} AS withdrawals
         FROM unemployment_fund_statements WHERE account_id = ? ORDER BY closed_on, opened_on`
    )
    .all(accountId) as StatementRow[];
  const months = db.prepare(
    `SELECT m.pay_month, ${minorAmountSql("m.amount_minor", "s.currency")} AS amount
       FROM unemployment_fund_statement_months m JOIN unemployment_fund_statements s ON s.id = m.statement_id
      WHERE m.statement_id = ? ORDER BY m.pay_month`
  );
  return rows.map((r) => ({
    ...r,
    contributions_derived: r.contributions_derived === 1,
    months: new Map((months.all(r.id) as { pay_month: string; amount: number }[]).map((m) => [m.pay_month, m.amount])),
  }));
}

const sameFigures = (a: UnemploymentFundStatementFact, b: UnemploymentFundStatementFact): boolean =>
  a.opening === b.opening &&
  a.closing === b.closing &&
  a.contributions === b.contributions &&
  a.contributions_derived === b.contributions_derived &&
  a.withdrawals === b.withdrawals &&
  a.months.size === b.months.size &&
  [...a.months].every(([m, amount]) => b.months.get(m) === amount);

/**
 * Stores one statement: a corrected one replaces its period's earlier one, and the earlier one sent
 * again changes nothing (`superseded`). Throws `UnemploymentFundStatementConflict` when it contradicts what is
 * stored and nothing says which is newer; the caller's savepoint then takes it back.
 */
export function storeStatement(accountId: number, statement: Statement): "stored" | "unchanged" | "superseded" {
  const fact = statementFact(statement);
  const known = storedStatements(accountId).find((s) => s.opened_on === fact.opened_on && s.closed_on === fact.closed_on);
  if (known) {
    if (sameFigures(known, fact) && known.issued_on === fact.issued_on) return "unchanged";
    if (issuedAfter(known, fact)) return "superseded";
    if (!sameFigures(known, fact) && !issuedAfter(fact, known)) {
      throw new UnemploymentFundStatementConflict(`another statement for the same period prints other figures, and nothing says which one is newer`);
    }
    db.prepare(`DELETE FROM unemployment_fund_statements WHERE id = ?`).run(known.id);
  }
  const minor = (amount: number) => toMinorIn(amount, HOME_CURRENCY);
  const id = db
    .prepare(
      `INSERT INTO unemployment_fund_statements (account_id, opened_on, closed_on, issued_on, currency, opening_minor, closing_minor,
         contributions_minor, contributions_derived, withdrawals_minor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      accountId, fact.opened_on, fact.closed_on, fact.issued_on, HOME_CURRENCY, minor(fact.opening), minor(fact.closing),
      minor(fact.contributions), fact.contributions_derived ? 1 : 0, minor(fact.withdrawals)
    ).lastInsertRowid;
  const month = db.prepare(`INSERT INTO unemployment_fund_statement_months (statement_id, pay_month, amount_minor) VALUES (?, ?, ?)`);
  for (const [m, amount] of fact.months) month.run(id, m, minor(amount));
  statedBalances(storedStatements(accountId));
  return "stored";
}

// ---------------------------------------------------------------------------------------------
// The movements written from them
// ---------------------------------------------------------------------------------------------

/** `true_up`: the commission or the gain that lands a unit ledger on a printed balance (`afcCertImport.ts`). */
export type StatementMovement = { id: number; part: StatementPart | "true_up"; day: string; amount: number; units: number | null };
export type StatementRowCounts = { inserted: number; updated: number; deleted: number };

export function statementMovements(accountId: number): StatementMovement[] {
  return db
    .prepare(
      `SELECT m.id, p.part, m.occurred_on AS day, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.units_delta AS units
         FROM unemployment_fund_statement_movements p JOIN movements m ON m.id = p.movement_id
        WHERE m.account_id = ? ORDER BY m.occurred_on, m.id`
    )
    .all(accountId) as StatementMovement[];
}

export function recordStatementMovement(movementId: number, part: StatementMovement["part"]): void {
  db.prepare(`INSERT INTO unemployment_fund_statement_movements (movement_id, part) VALUES (?, ?)`).run(movementId, part);
}

const NOTE: Record<StatementPart, string> = {
  contributions: "cotizaciones",
  withdrawal: "uso de la cuenta",
  brought_forward: "saldo anterior, sin detalle",
};

export type WantedStatementMovement = StatedMovement & { units: number | null };

/**
 * What the statements' rows on file cover, for the arrival of a row that splits or restates it
 * (`bookedArrivalOn`): from the opening day of the first one's statement; money brought forward stands for all the past.
 */
export function bookedStatementStretches(accountId: number): BookedStretches {
  const openedOn = new Map(storedStatements(accountId).map((s) => [s.closed_on, s.opened_on]));
  const rows = statementMovements(accountId);
  const starts = rows.map((m) => (m.part === "brought_forward" ? "" : (openedOn.get(m.day) ?? m.day))).sort();
  return { from: starts[0] ?? "", rows: rows.map((m) => ({ on: m.day, arrival: movementArrival(m.id) })) };
}

/** Makes the rows of `parts` (of one day, when given) the wanted ones, one per part and day; a row already right keeps its id. `booked`: what was on file before this import wrote. */
export function syncStatementMovements(accountId: number, parts: readonly StatementPart[], wanted: readonly WantedStatementMovement[], onDay?: string, booked: BookedStretches = bookedStatementStretches(accountId)): StatementRowCounts {
  const out: StatementRowCounts = { inserted: 0, updated: 0, deleted: 0 };
  const left = new Map(statementMovements(accountId).filter((m) => parts.some((p) => p === m.part) && (onDay === undefined || m.day === onDay)).map((m) => [`${m.part}|${m.day}`, m]));
  for (const w of wanted) {
    if (w.amount === 0) continue;
    const key = `${w.part}|${w.day}`;
    const row = left.get(key);
    left.delete(key);
    if (row && row.amount === w.amount && row.units === w.units) continue;
    const note = `AFC cartola — ${NOTE[w.part]} · ${w.from == null ? `al ${w.day}` : `entre los saldos del ${w.from} y del ${w.day}`}`;
    if (row) {
      restateMovementUnits(row.id, { amount: w.amount, unitsDelta: w.units, flowKind: null, note });
      out.updated += 1;
      continue;
    }
    const id = insertMovement({ accountId, amount: w.amount, currency: HOME_CURRENCY, occurredOn: w.day, note, unitsDelta: w.units, evidence: APP_EVIDENCE });
    recordStatementMovement(id, w.part);
    movementArrivesAs(id, bookedArrivalOn(booked, w.day));
    out.inserted += 1;
  }
  out.deleted = deleteMovements([...left.values()].map((m) => m.id));
  return out;
}

/** A row that took money out of the account and is no statement's: the bank's credit made a transfer, a hand entry. */
export type OutflowRow = Outflow & { id: number; to_account_id: number | null };

export function outflowsOnFile(accountId: number): OutflowRow[] {
  return db
    .prepare(
      `SELECT id, occurred_on AS day, to_account_id, ABS(${minorAmountSql("amount_minor", "currency")}) AS amount FROM movements
        WHERE flow_kind IS NULL AND (from_account_id = @a OR (account_id = @a AND amount_minor < 0))
          AND id NOT IN (SELECT movement_id FROM unemployment_fund_statement_movements)
        ORDER BY occurred_on, id`
    )
    .all({ a: accountId }) as OutflowRow[];
}

// ---------------------------------------------------------------------------------------------
// The stated balance
// ---------------------------------------------------------------------------------------------

/** The balances the statements on file set while the account holds no units. Read it before storing more, to know which rows were theirs. */
export function statementValuations(accountId: number): Map<string, number> {
  return new Map(planStatementIntervals(storedStatements(accountId), "closing").map((i) => [i.to, i.balance]));
}

/** Deletes the balances `written` that `keep` no longer names; one a person changed since stays. */
export function deleteStatementValuations(accountId: number, written: ReadonlyMap<string, number>, keep: ReadonlyMap<string, number>): number {
  const del = db.prepare(`DELETE FROM valuations WHERE account_id = ? AND as_of_date = ? AND value = ?`);
  let n = 0;
  for (const [day, value] of written) if (!keep.has(day)) n += del.run(accountId, day, value).changes;
  return n;
}

/**
 * Values the account from its stored statements: the balances, and the movements that explain them.
 * `before` is `statementValuations` from before this send.
 */
export function applyStatedBalances(accountId: number, before: ReadonlyMap<string, number>): { balances_set: number; rows: StatementRowCounts; intervals: StatementInterval[] } {
  const outflows = outflowsOnFile(accountId);
  const intervals = planStatementIntervals(storedStatements(accountId), "closing", outflows);
  const balances = new Map(intervals.map((i) => [i.to, i.balance]));
  let set = deleteStatementValuations(accountId, before, balances);
  const upsert = db.prepare(
    `INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, ?, ?, ?)
     ON CONFLICT(account_id, as_of_date) DO UPDATE SET value = excluded.value, currency = excluded.currency
      WHERE value IS NOT excluded.value OR currency IS NOT excluded.currency`
  );
  for (const [day, value] of balances) set += upsert.run(accountId, day, value, HOME_CURRENCY).changes;
  const wanted = statedMovements(intervals, outflows).map((m) => ({ ...m, units: null }));
  return { balances_set: set, rows: syncStatementMovements(accountId, ["brought_forward", "contributions", "withdrawal"], wanted), intervals };
}
