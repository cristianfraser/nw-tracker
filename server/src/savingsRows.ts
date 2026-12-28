/**
 * The rows of a savings account: each says what it is (`movements.flow_kind`, and for a credit the part in
 * `movement_interest_parts`), because the ledger and the pairing read nothing else that could tell them:
 *
 *  - `deposit` / `withdrawal`: money moved in or out, the only kinds that can be one side of a transfer
 *    between own accounts (`namedCounterpartPairs.ts`);
 *  - `savings_earnings`: the bank's own credit, its interest (income, DJ 1890) or the inflation adjustment of
 *    the balance (not income);
 *  - `cash_fee`, and `opening_balance` for what the book held before its first row.
 *
 * Every writer states the kind; nothing assumes one. A row on file that no structured state classifies
 * (migration 555) keeps none, moves the balance by its sign as it always did, and waits for a person: the
 * condition `savings-row-kinds:<account>` counts them and the account's page sets them.
 */
import {
  savingsRowKindFields,
  savingsRowKindOf,
  savingsRowKindsForAmount,
  SAVINGS_ROW_KINDS,
  type SavingsLedgerRow,
  type SavingsRowKind,
  type SavingsRowsResponse,
} from "nw-tracker-contracts/dto/savingsRows";
import type { IncomeKind } from "nw-tracker-contracts/dto/flows";
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { db } from "./db.js";
import { InputError } from "./inputError.js";
import { minorAmountSql } from "./moneySql.js";
import { HOUSING_SAVINGS_KIND } from "./monthPrecisionAccountKinds.js";
import { insertMovement, movementWrite, restateMovementKind } from "./movementWrites.js";
import { outsideDepositState, savingsDepositsByMovement } from "./outsideDeposits.js";
import { movementDescription } from "./bankRowFacts.js";
import { compareSameDay } from "./sameDayOrder.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

export type InterestPart = "interest" | "inflation_adjustment";

/** The kind a request states (`flow_kind`, and `interest_part` for a credit); a missing or unknown one is refused. */
export function savingsRowKindOfInput(input: { flow_kind?: unknown; interest_part?: unknown }): SavingsRowKind {
  const text = (v: unknown) => (typeof v === "string" ? v : null);
  const kind = savingsRowKindOf(text(input.flow_kind), text(input.interest_part));
  if (kind == null) {
    const choices = SAVINGS_ROW_KINDS.map((k) => {
      const f = savingsRowKindFields(k);
      return f.interest_part == null ? f.flow_kind : `${f.flow_kind} with interest_part ${f.interest_part}`;
    });
    throw new InputError(`a savings account's movement must state what it is, flow_kind one of: ${choices.join(", ")}`);
  }
  return kind;
}

function requireSide(kind: SavingsRowKind, amount: number): void {
  if (!savingsRowKindsForAmount(amount).includes(kind)) {
    throw new InputError(`a savings account's ${kind} must be ${savingsRowKindFields(kind).side === "in" ? "positive" : "negative"}`);
  }
}

const putPart = (movementId: number, part: InterestPart) => db.prepare(`INSERT INTO movement_interest_parts (movement_id, part) VALUES (?, ?)`).run(movementId, part);

/** Writes a row with its kind; `amount` is signed. */
export function insertSavingsRow(row: { accountId: number; amount: number; currency: string; occurredOn: string; note: string | null; unitsDelta?: number | null }, kind: SavingsRowKind): number {
  requireSide(kind, row.amount);
  const { flow_kind, interest_part } = savingsRowKindFields(kind);
  return db.transaction(() => {
    const id = insertMovement({ ...row, flowKind: flow_kind, evidence: APP_EVIDENCE });
    if (interest_part != null) putPart(id, interest_part);
    return id;
  })();
}

function rowsOf(accountId: number): SavingsLedgerRow[] {
  const rows = db
    .prepare(
      `SELECT m.id AS movement_id, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.currency, m.flow_kind, p.part,
              o.income_kind, EXISTS (SELECT 1 FROM flow_refunds r WHERE r.flow_id = m.flow_id) AS refund
       FROM movements m LEFT JOIN movement_interest_parts p ON p.movement_id = m.id LEFT JOIN flow_income_overrides o ON o.flow_id = m.flow_id
       WHERE m.account_id = ? ORDER BY m.occurred_on DESC`
    )
    .all(accountId) as (Omit<SavingsLedgerRow, "kind" | "note" | "outside_deposit" | "outside"> & { flow_kind: string | null; part: string | null; income_kind: IncomeKind | null; refund: number })[];
  const deposits = savingsDepositsByMovement();
  rows.sort((a, b) => b.occurred_on.localeCompare(a.occurred_on) || compareSameDay(b.movement_id, a.movement_id, accountId));
  return rows.map(({ flow_kind, part, income_kind, refund, ...r }) => {
    const outside_deposit = outsideDepositState(deposits.get(r.movement_id));
    // The words that describe the row, never an importer's key.
    return { ...r, note: movementDescription(r.movement_id) || null, kind: savingsRowKindOf(flow_kind, part), outside_deposit, outside: outside_deposit === "marked" ? { income_kind, refund: refund === 1 } : null };
  });
}

function requireSavingsAccount(accountId: number): void {
  if (accountKindSlugForAccountId(accountId) !== HOUSING_SAVINGS_KIND) throw new InputError(`account ${accountId} is not a savings account`, 404);
}

/** The account's own rows, the ones with no kind apart. */
export function savingsRowsResponse(accountId: number): SavingsRowsResponse {
  requireSavingsAccount(accountId);
  const rows = rowsOf(accountId);
  return { unclassified: rows.filter((r) => r.kind == null), classified: rows.filter((r) => r.kind != null) };
}

/** States what a row on file is. Its amount, day and note stay. */
export function setSavingsRowKind(accountId: number, movementId: number, kind: SavingsRowKind): SavingsRowsResponse {
  requireSavingsAccount(accountId);
  const row = rowsOf(accountId).find((r) => r.movement_id === movementId);
  if (row == null) throw new InputError(`movement ${movementId} is not a row of account ${accountId}'s own`, 404);
  requireSide(kind, row.amount);
  const { flow_kind, interest_part } = savingsRowKindFields(kind);
  const funded = db.prepare(
    `SELECT 1 FROM flow_links WHERE kind = 'funded_deposit' AND link_source = 'manual' AND counterpart_flow_id = (SELECT flow_id FROM movements WHERE id = ?)`
  );
  if (flow_kind !== "deposit" && funded.get(movementId) != null) {
    throw new InputError(`movement ${movementId} is linked by hand to the bank debit that paid it, so it is a deposit: remove that link first`, 409);
  }
  if (flow_kind !== "deposit" && row.outside_deposit === "marked") {
    throw new InputError(`a person said someone else paid movement ${movementId} in, so it is a deposit: take that back first`, 409);
  }
  const answered = db.prepare(`SELECT EXISTS (SELECT 1 FROM flow_cash_withdrawals c WHERE c.flow_id = m.flow_id) OR EXISTS (SELECT 1 FROM flow_links l WHERE l.kind = 'funded_deposit' AND l.link_source = 'manual' AND l.flow_id = m.flow_id) FROM movements m WHERE m.id = ?`);
  if (flow_kind !== "withdrawal" && answered.pluck().get(movementId) === 1) {
    throw new InputError(`a person said where withdrawal ${movementId} went: undo that on /flows/deposits/reconciliation first`, 409);
  }
  // The deposits the checking matcher links are read again: a row that is now interest was paid by no debit.
  db.transaction(() => {
    movementWrite(() => {
      restateMovementKind(movementId, flow_kind);
      db.prepare(`DELETE FROM movement_interest_parts WHERE movement_id = ?`).run(movementId);
      if (interest_part != null) putPart(movementId, interest_part);
    });
    settleSavingsRowKindConditions();
  })();
  return savingsRowsResponse(accountId);
}

export const SAVINGS_ROW_KINDS_KEY_PREFIX = "savings-row-kinds:";

/** A finding per savings account that holds rows with no kind, and how many rows were read. */
export function savingsRowKindFindings(): { checked: number; findings: { key: string; title: string; body: string }[] } {
  const accounts = (db.prepare(`SELECT id, name FROM accounts ORDER BY id`).all() as { id: number; name: string }[]).filter(
    (a) => accountKindSlugForAccountId(a.id) === HOUSING_SAVINGS_KIND
  );
  let checked = 0;
  const findings = accounts.flatMap((a) => {
    const rows = rowsOf(a.id);
    checked += rows.length;
    const waiting = rows.filter((r) => r.kind == null).length;
    if (waiting === 0) return [];
    return [
      {
        key: `${SAVINGS_ROW_KINDS_KEY_PREFIX}${a.id}`,
        title: "Savings account rows that do not say what they are",
        body:
          `${a.name}: ${waiting} row(s) with no kind, so the app cannot tell a deposit from interest and pairs none of them with the bank line that paid it by itself. ` +
          `Say what each is on the account's page, under «Rows with no kind»; a pair confirmed in /panel/mirror-pairs settles its row too.`,
      },
    ];
  });
  return { checked, findings };
}

/** Brings the conditions up to date after an edit (the nightly ledger check raises and ends them too). */
function settleSavingsRowKindConditions(): void {
  const { findings } = savingsRowKindFindings();
  for (const key of openAppMessageKeys(SAVINGS_ROW_KINDS_KEY_PREFIX)) if (!findings.some((f) => f.key === key)) resolveAppMessages(key);
  for (const f of findings) raiseConditionOnce(f.key, f.title, f.body);
}
