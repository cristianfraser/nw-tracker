/**
 * The movements write funnel (docs/untangle-plan.md F11): the one writer of the `movements` table
 * (`movementWritesGuard.test.ts`). A row inserted ({@link insertMovement}; a bank's peso row with
 * its retired flow taken back, {@link insertBankPesoMovement}), deleted, re-dated, or restated in
 * place by the few shapes the writers need.
 *
 * Beyond what its name says, a function writes its row and nothing else, but for one thing: a write that touches a
 * position whose ticker split settles that position's `stock_split` rows with it, in one transaction
 * (`stockSplitRows.ts`), whoever the writer is. The mark-input and write-log triggers see each
 * write (docs/cache-registry.md) and the `flow_movements_ai` trigger gives a new row its flow; a
 * posting, an evidence record or a side table is the caller's. What a write still owes is the
 * expense deposit-link re-sync (`expenseAssignmentWrites.ts`), which an import asks for once, at its
 * end ({@link movementWrite}); writers that never asked for it (routes, mirror converters, brokers,
 * pensions, the demo generator) call the functions bare.
 *
 * Every function takes the database handle its caller writes through (the checking importers also
 * run against a script's handle).
 */
import { minorAmountSql } from "./moneySql.js";
import type { Database, Statement } from "better-sqlite3";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { requestExpenseLinkSync, withExpenseLinkSyncDeferred } from "./expenseLinkSync.js";
import { adoptRetiredMovementFlow, type RetiredMovementAdoption } from "./flows/flowAdoption.js";
import { refreshMovementFlowSql } from "./flows/movementFlowRefresh.js";
import { recordMovementFlowFirstSeen } from "./flows/flowFirstSeen.js";
import { APP_EVIDENCE, stateMovementEvidence, type MovementEvidence } from "./flows/movementEvidence.js";
import { bankListingEvidence, recordBankListingFacts, type BankListingFacts } from "./movementListingFacts.js";
import { signListedAmount } from "./transferBankLine.js";
import { signedClpDeltaForAccountMovement, type MovementTransferRow } from "./movementTransfer.js";
import { accountsWithRecordedSplits, settleSplitRows, type StockSplitLedgerRow } from "./stockSplitRows.js";
import { movementSourceKindSql } from "./flows/flowEvidence.js";

/**
 * Runs the movement writes of an import, a settle or a person's answer; the expense deposit links
 * re-sync once when it ends — unless it wrote nothing (a document already on file as it states),
 * which leaves every link as it was.
 */
export function movementWrite<T>(body: () => T): T {
  const changes = () => (db.prepare(`SELECT total_changes() AS n`).get() as { n: number }).n;
  return withExpenseLinkSyncDeferred(() => {
    const before = changes();
    const result = body();
    if (changes() !== before) requestExpenseLinkSync();
    return result;
  });
}

/** Brings a position's split rows to what its ledger implies ({@link settleSplitRows}); for a split just recorded. */
export function settleStockSplitRows(accountId: number, dbHandle: Database = db): StockSplitLedgerRow[] {
  return settleSplitRows(accountId, dbHandle, {
    insert: (row) => insertMovementRow({ ...row, amount: 0, flowKind: "stock_split", evidence: APP_EVIDENCE }, dbHandle),
    resize: (id, unitsDelta, note) => {
      dbHandle.prepare(`UPDATE movements SET units_delta = ?, note = ? WHERE id = ?`).run(unitsDelta, note, id);
    },
    remove: (id) => {
      dbHandle.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
    },
  });
}

/** The accounts a write touches, and the days its rows are on, before and after it. */
type TouchedRows = { accounts: readonly (number | null)[]; days: readonly string[] };

/**
 * Runs a write and settles the split rows of the positions it touches, in one transaction; most writes touch none.
 * A write after a position's last split changes none of its rows, so it settles nothing.
 */
function withSplitRowsSettled<T>(touched: TouchedRows, dbHandle: Database, write: () => T): T {
  const earliest = touched.days.reduce<string | null>((a, b) => (a == null || b < a ? b : a), null);
  const positions = earliest == null ? [] : accountsWithRecordedSplits(touched.accounts, earliest, dbHandle);
  if (positions.length === 0) return write();
  return dbHandle.transaction(() => {
    const result = write();
    for (const id of positions) settleStockSplitRows(id, dbHandle);
    return result;
  })();
}

/** What stored rows touch, with the day they move to when a write gives them one. */
function touchedBy(ids: readonly number[], dbHandle: Database, movesTo: string | null = null): { accounts: (number | null)[]; days: string[] } {
  const stmt = dbHandle.prepare(`SELECT account_id, from_account_id, to_account_id, occurred_on FROM movements WHERE id = ?`);
  const rows = ids.flatMap(
    (id) => (stmt.get(id) as { account_id: number | null; from_account_id: number | null; to_account_id: number | null; occurred_on: string } | undefined) ?? []
  );
  return {
    accounts: rows.flatMap((r) => [r.account_id, r.from_account_id, r.to_account_id]),
    days: [...rows.map((r) => r.occurred_on), ...(movesTo == null ? [] : [movesTo])],
  };
}

type MovementCommon = {
  /**
   * The id the row takes: only a repair that restores a row under the id its keys were written
   * against (a mirror conversion undone by script) names one; every other row gets the next id.
   */
  id?: number;
  /** Single-leg pesos are signed; a transfer and a single-leg foreign row are positive (direction in `flowKind`). */
  amount: number;
  currency: string;
  occurredOn: string;
  note?: string | null;
  /** A decimal string, as a broker document printed the units, is bound as it is. */
  unitsDelta?: number | string | null;
  flowKind?: string | null;
  /** The document the row is written from, or that none is (`APP_EVIDENCE`, `GENERATED_EVIDENCE`; `flows/movementEvidence.ts`). */
  evidence: MovementEvidence;
};

/** A row on one account. */
export type SingleLegMovement = MovementCommon & { accountId: number };

/**
 * A transfer between two accounts. `counterAmount` + `counterCurrency` are the to-leg of a
 * cross-currency transfer (both or neither, never the from-leg's currency); `counterUnitsDelta`
 * the to-leg's units when both sides move units.
 */
export type TransferMovement = MovementCommon & {
  fromAccountId: number;
  toAccountId: number;
  counterAmount?: number | null;
  counterCurrency?: string | null;
  counterUnitsDelta?: number | null;
};

export type MovementInsert = SingleLegMovement | TransferMovement;

function isTransfer(row: MovementInsert): row is TransferMovement {
  return "fromAccountId" in row || "toAccountId" in row;
}

const INSERT_MOVEMENT_SQL = `INSERT INTO movements (
   account_id, from_account_id, to_account_id, amount_minor, currency, counter_amount_minor, counter_currency,
   occurred_on, note, units_delta, counter_units_delta, flow_kind
 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const INSERT_MOVEMENT_WITH_ID_SQL = INSERT_MOVEMENT_SQL.replace("INSERT INTO movements (", "INSERT INTO movements (\n   id,").replace("VALUES (?,", "VALUES (?, ?,");
const insertStatements = new WeakMap<Database, Statement>();
const insertWithIdStatements = new WeakMap<Database, Statement>();

function insertWithIdStatement(dbHandle: Database): Statement {
  let stmt = insertWithIdStatements.get(dbHandle);
  if (!stmt) {
    stmt = dbHandle.prepare(INSERT_MOVEMENT_WITH_ID_SQL);
    insertWithIdStatements.set(dbHandle, stmt);
  }
  return stmt;
}

function insertStatement(dbHandle: Database): Statement {
  let stmt = insertStatements.get(dbHandle);
  if (!stmt) {
    stmt = dbHandle.prepare(INSERT_MOVEMENT_SQL);
    insertStatements.set(dbHandle, stmt);
  }
  return stmt;
}

/**
 * Inserts one movement and returns its id: the one INSERT on `movements`
 * (`movementWritesGuard.test.ts`). The shape the table's CHECKs require is checked here, so a bad
 * row fails naming what is wrong. It writes the row and its flow's first-seen stamp
 * (`flows/flowFirstSeen.ts`), and settles a split position's rows: the flow row is the
 * `flow_movements_ai` trigger's, and a posting, an evidence record or a link sync is the caller's.
 */
export function insertMovement(row: MovementInsert, dbHandle: Database = db): number {
  const accounts = isTransfer(row) ? [row.fromAccountId, row.toAccountId] : [row.accountId];
  return withSplitRowsSettled({ accounts, days: [row.occurredOn] }, dbHandle, () => insertMovementRow(row, dbHandle));
}

function insertMovementRow(row: MovementInsert, dbHandle: Database): number {
  if (!Number.isFinite(row.amount)) throw new Error(`movement: amount ${row.amount} is not a number`);
  if (!row.currency) throw new Error("movement: no currency");
  if (!row.occurredOn) throw new Error("movement: no day");
  if (!row.evidence) throw new Error("movement: its writer states no evidence");
  let params: unknown[];
  if (isTransfer(row)) {
    if ("accountId" in row) throw new Error("movement: a transfer names two accounts, not an account of its own");
    if (row.fromAccountId == null || row.toAccountId == null) {
      throw new Error("movement: a transfer needs both accounts");
    }
    if (row.fromAccountId === row.toAccountId) {
      throw new Error(`movement: a transfer from account ${row.fromAccountId} to itself`);
    }
    const counterAmount = row.counterAmount ?? null;
    const counterCurrency = row.counterCurrency ?? null;
    if ((counterAmount == null) !== (counterCurrency == null)) {
      throw new Error("movement: a counter leg is an amount and a currency, both or neither");
    }
    if (counterCurrency != null && counterCurrency === row.currency) {
      throw new Error(`movement: a counter leg in the transfer's own currency (${row.currency})`);
    }
    params = [
      null, row.fromAccountId, row.toAccountId, toMinorIn(row.amount, row.currency), row.currency,
      counterAmount == null || counterCurrency == null ? null : toMinorIn(counterAmount, counterCurrency), counterCurrency,
      row.occurredOn, row.note ?? null, row.unitsDelta ?? null, row.counterUnitsDelta ?? null, row.flowKind ?? null,
    ];
  } else {
    if (row.accountId == null) throw new Error("movement: no account");
    const stray = row as Partial<TransferMovement>;
    if (stray.counterAmount != null || stray.counterCurrency != null || stray.counterUnitsDelta != null) {
      throw new Error("movement: only a transfer carries a counter leg");
    }
    params = [
      row.accountId, null, null, toMinorIn(row.amount, row.currency), row.currency, null, null,
      row.occurredOn, row.note ?? null, row.unitsDelta ?? null, null, row.flowKind ?? null,
    ];
  }
  if (row.id != null && (!Number.isInteger(row.id) || row.id <= 0)) throw new Error(`movement: bad id ${row.id}`);
  const id =
    row.id != null
      ? Number(insertWithIdStatement(dbHandle).run(row.id, ...params).lastInsertRowid)
      : Number(insertStatement(dbHandle).run(...params).lastInsertRowid);
  stateMovementEvidence(id, row.evidence, dbHandle);
  recordMovementFlowFirstSeen(id, dbHandle);
  return id;
}

/**
 * A single-leg peso row a bank document lists (cartola, «últimos movimientos», a paste). Returns its
 * id. Its evidence states what the listing printed (`listed`, `movementListingFacts.ts`). A row whose
 * document was on file before (a cartola month re-imported, a daily row listed again) takes its
 * retired flow back (F9 step 4, `adoptRetiredMovementFlow`): every assignment returns with it.
 * Pairings that could not be decided go to `adoptions` for the import's report.
 */
export function insertBankPesoMovement(
  row: { accountId: number; amount: number; occurredOn: string; note: string; flowKind: string | null; listed: BankListingFacts },
  dbHandle: Database = db,
  adoptions?: NonNullable<RetiredMovementAdoption>[]
): number {
  const id = insertMovement(
    { accountId: row.accountId, amount: row.amount, currency: HOME_CURRENCY, occurredOn: row.occurredOn, note: row.note, flowKind: row.flowKind, evidence: bankListingEvidence({ documentKey: row.note, listed: row.listed }) },
    dbHandle
  );
  recordBankListingFacts(id, row.listed, dbHandle);
  const adopted = adoptRetiredMovementFlow(id, dbHandle);
  if (adopted) adoptions?.push(adopted);
  return id;
}

/**
 * A single-leg row a foreign-currency account's statement lists (`amount` signed), as {@link insertBankPesoMovement}
 * writes a peso one: positive with its direction in the flow kind.
 */
export function insertBankForeignMovement(
  row: { accountId: number; amount: number; currency: string; occurredOn: string; note: string; listed: BankListingFacts },
  dbHandle: Database = db
): number {
  const id = insertMovement(
    { accountId: row.accountId, amount: Math.abs(row.amount), currency: row.currency, occurredOn: row.occurredOn, note: row.note, flowKind: row.amount > 0 ? "deposit" : "withdrawal", evidence: bankListingEvidence({ documentKey: row.note, listed: row.listed }) },
    dbHandle
  );
  recordBankListingFacts(id, row.listed, dbHandle);
  adoptRetiredMovementFlow(id, dbHandle);
  return id;
}

/**
 * A row replacing another (the same money: a cartola row, a transfer leg or a mail row listing a
 * daily row) that a record outside the flows names by id as the money it describes: the payslip a
 * daily salary row paid (the link references movements without a cascade, so a row still carrying
 * one cannot be deleted), a payslip's advance paid by that row (a kept row naming it already keeps
 * its own), and a broker withdrawal booked onto the row (`incoming_wire_bookings`, whose transfer the
 * dollar cost lots require; its fee row is another movement) or the pending arrival the row landed
 * (`pending_arrivals.landed_movement_id`), the foreign statement line it is, and the mirror pairs a person refused
 * with it. Everything on the flow follows through
 * adoption.
 */
export function repointMovementReferences(fromId: number, toId: number, dbHandle: Database = db): void {
  repointTaxSettlements(fromId, toId, dbHandle);
  dbHandle.prepare(`UPDATE payroll_work_earnings SET movement_id = ? WHERE movement_id = ?`).run(toId, fromId);
  dbHandle.prepare(`UPDATE OR IGNORE payslip_advances SET movement_id = ? WHERE movement_id = ?`).run(toId, fromId);
  dbHandle.prepare(`DELETE FROM payslip_advances WHERE movement_id = ?`).run(fromId);
  dbHandle.prepare(`UPDATE incoming_wire_bookings SET transfer_movement_id = ? WHERE transfer_movement_id = ?`).run(toId, fromId);
  dbHandle.prepare(`UPDATE foreign_account_statement_rows SET movement_id = ? WHERE movement_id = ?`).run(toId, fromId);
  dbHandle.prepare(`UPDATE pending_arrivals SET landed_movement_id = ? WHERE landed_movement_id = ?`).run(toId, fromId);
  // A refused pair stays refused on the kept row: lost, an import could make it again (automaticMirrorSettle.ts).
  // A transfer is no leg of a pair, so nothing moves to one.
  if (dbHandle.prepare(`SELECT 1 FROM movements WHERE id = ? AND account_id IS NOT NULL`).get(toId) == null) return;
  dbHandle.prepare(`UPDATE OR IGNORE movement_mirror_pair_rejections SET out_movement_id = ? WHERE out_movement_id = ?`).run(toId, fromId);
  dbHandle.prepare(`UPDATE OR IGNORE movement_mirror_pair_rejections SET in_movement_id = ? WHERE in_movement_id = ?`).run(toId, fromId);
}

/** Every movement of account `fromId` is `toId`'s: two accounts that are one card (`cards/joinCardAccounts.ts`). A transfer between the two throws. */
export function repointMovementAccount(fromId: number, toId: number, dbHandle: Database = db): void {
  const between = dbHandle
    .prepare(`SELECT id FROM movements WHERE (from_account_id = ? AND to_account_id = ?) OR (from_account_id = ? AND to_account_id = ?) LIMIT 1`)
    .get(fromId, toId, toId, fromId) as { id: number } | undefined;
  if (between) throw new Error(`movement ${between.id} is a transfer between accounts ${fromId} and ${toId}: they cannot be one`);
  for (const column of ["account_id", "from_account_id", "to_account_id"]) {
    dbHandle.prepare(`UPDATE movements SET ${column} = ? WHERE ${column} = ?`).run(toId, fromId);
  }
  dbHandle.prepare(refreshMovementFlowSql("? IN (m.account_id, m.from_account_id, m.to_account_id)")).run(toId);
}

/**
 * A tax settlement that names a row the import folds away or removes, refused: it can only move to
 * a row that moves the same pesos on its account (and, for the 1040, one no other settlement names).
 */
export class TaxSettlementRepointError extends Error {
  constructor(
    readonly table: "f22_settlements" | "us_f1040_settlements",
    readonly taxYear: number,
    readonly fromId: number,
    readonly toId: number,
    reason: string
  ) {
    super(`${table} of tax year ${taxYear} names movement ${fromId}, which the import replaces by movement ${toId}: ${reason}`);
  }
}

/**
 * The F22 and 1040 settlements naming `fromId` name `toId` instead (the row that records the same
 * money once `fromId` goes: a fold, a daily row a transfer leg or mail row lists). The settlement
 * keeps its account, day and pesos; `toId` must move those pesos on that account
 * (`signedClpDeltaForAccountMovement`), else `TaxSettlementRepointError`.
 */
function repointTaxSettlements(fromId: number, toId: number, dbHandle: Database): void {
  const movement = dbHandle.prepare(`SELECT account_id, from_account_id, to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency, occurred_on, note, units_delta, flow_kind FROM movements WHERE id = ?`);
  for (const table of ["f22_settlements", "us_f1040_settlements"] as const) {
    const rows = dbHandle.prepare(`SELECT id, tax_year, account_id FROM ${table} WHERE movement_id = ?`).all(fromId) as { id: number; tax_year: number; account_id: number }[];
    for (const r of rows) {
      const from = movement.get(fromId) as MovementTransferRow | undefined;
      const to = movement.get(toId) as MovementTransferRow | undefined;
      if (!from || !to) throw new TaxSettlementRepointError(table, r.tax_year, fromId, toId, "a row is gone");
      const touches = to.account_id === r.account_id || to.from_account_id === r.account_id || to.to_account_id === r.account_id;
      if (!touches) throw new TaxSettlementRepointError(table, r.tax_year, fromId, toId, `movement ${toId} is not on the settlement's account ${r.account_id}`);
      const a = Math.round(signedClpDeltaForAccountMovement(from, r.account_id));
      const b = Math.round(signedClpDeltaForAccountMovement(to, r.account_id));
      if (a !== b) throw new TaxSettlementRepointError(table, r.tax_year, fromId, toId, `it moves ${b} CLP on the account, the settled row ${a}`);
      if (table === "us_f1040_settlements" && dbHandle.prepare(`SELECT 1 FROM us_f1040_settlements WHERE movement_id = ?`).get(toId) != null) {
        throw new TaxSettlementRepointError(table, r.tax_year, fromId, toId, `another 1040 settlement already names movement ${toId}`);
      }
      dbHandle.prepare(`UPDATE ${table} SET movement_id = ? WHERE id = ?`).run(toId, r.id);
    }
  }
}

/**
 * Records outside the flows that name a movement by id and go with it (a cascade) or block its
 * delete, beyond what {@link repointMovementReferences} moves and the row's own bank posting: a superseding row's import reports them. They stay: a loan payment, a
 * pension period, an event time and a dividend detail name rows of a loan, pension or broker
 * account, never a checking row a cartola folds; a transfer notice pairing decides its row's
 * evidence kind (`mail_notice`), and the kept row carries its own pairing; a booked withdrawal's fee
 * row is not the money the kept row lists; a tax settlement blocks the delete (the row is left alone);
 * a provisional commission's mark and a statement's part name rows of the unemployment-fund account;
 * a term deposit's mark and a renewal's difference name rows of the deposit account, an interest mark one of a savings account;
 * a condition-triage fix's record goes with its movement (the fix's Undo then refuses).
 */
const MOVEMENT_RECORD_REFERENCES: readonly { table: string; column: string }[] = [
  { table: "loan_payments", column: "movement_id" },
  { table: "payslip_advances", column: "movement_id" },
  { table: "pension_contribution_periods", column: "movement_id" },
  { table: "pension_opening_movements", column: "movement_id" },
  { table: "unemployment_fund_provisional_fees", column: "movement_id" },
  { table: "unemployment_fund_statement_movements", column: "movement_id" },
  { table: "term_deposit_movements", column: "movement_id" },
  { table: "term_deposit_differences", column: "transfer_movement_id" },
  { table: "term_deposit_differences", column: "row_movement_id" },
  { table: "movement_transfer_notices", column: "movement_id" },
  { table: "transfer_notice_movements", column: "movement_id" },
  { table: "movement_event_times", column: "movement_id" },
  { table: "condition_fix_movements", column: "movement_id" },
  { table: "movement_dividend_details", column: "movement_id" },
  { table: "movement_interest_parts", column: "movement_id" },
  { table: "incoming_wire_bookings", column: "transfer_movement_id" },
  { table: "incoming_wire_bookings", column: "fee_movement_id" },
  { table: "fund_sales", column: "sale_movement_id" },
  { table: "fund_sale_payments", column: "movement_id" },
  { table: "f22_settlements", column: "movement_id" },
  { table: "us_f1040_settlements", column: "movement_id" },
];

/** The tables of {@link MOVEMENT_RECORD_REFERENCES} holding a row that names `movementId`. */
export function movementRecordsNaming(movementId: number, dbHandle: Database = db): string[] {
  return [
    ...new Set(
      MOVEMENT_RECORD_REFERENCES.filter(
        ({ table, column }) => dbHandle.prepare(`SELECT 1 FROM ${table} WHERE ${column} = ? LIMIT 1`).get(movementId) != null
      ).map((r) => r.table)
    ),
  ];
}

/** Deletes movements another row supersedes; returns how many went. */
export function deleteMovements(ids: readonly number[], dbHandle: Database = db): number {
  return withSplitRowsSettled(touchedBy(ids, dbHandle), dbHandle, () => {
    const del = dbHandle.prepare(`DELETE FROM movements WHERE id = ?`);
    let n = 0;
    for (const id of ids) n += del.run(id).changes;
    return n;
  });
}

/**
 * Deletes the movements a condition-triage fix wrote (`condition_fix_movements`), its Undo: the
 * caller has checked each is as written and nothing else names it. Returns how many went.
 */
export function deleteFixMovements(findingId: number, dbHandle: Database = db): number {
  const ids = (dbHandle.prepare(`SELECT movement_id FROM condition_fix_movements WHERE finding_id = ?`).all(findingId) as { movement_id: number }[]).map(
    (r) => r.movement_id
  );
  return deleteMovements(ids, dbHandle);
}

/** Sets the units a row moves (a ledger row re-priced from its document). */
export function setMovementUnits(movementId: number, unitsDelta: number | null, dbHandle: Database = db): void {
  withSplitRowsSettled(touchedBy([movementId], dbHandle), dbHandle, () => {
    dbHandle.prepare(`UPDATE movements SET units_delta = ? WHERE id = ?`).run(unitsDelta, movementId);
  });
}

/** Restates a derived row's amount, currency, day and note in place (the checking ledger anchor). */
export function restateMovementAmount(
  movementId: number,
  row: { amount: number; currency: string; occurredOn: string; note: string | null },
  dbHandle: Database = db
): void {
  withSplitRowsSettled(touchedBy([movementId], dbHandle, row.occurredOn), dbHandle, () => {
    dbHandle
      .prepare(`UPDATE movements SET amount_minor = ?, currency = ?, occurred_on = ?, note = ? WHERE id = ?`)
      .run(toMinorIn(row.amount, row.currency), row.currency, row.occurredOn, row.note, movementId);
  });
  restateFlow(movementId, dbHandle);
}

/** Restates a derived units row's amount, units, kind and note in place (a statement true-up re-measured). */
export function restateMovementUnits(
  movementId: number,
  row: { amount: number; unitsDelta: number | null; flowKind: string | null; note: string | null },
  dbHandle: Database = db
): void {
  const current = dbHandle.prepare(`SELECT currency FROM movements WHERE id = ?`).get(movementId) as { currency: string } | undefined;
  if (!current) throw new Error(`movement ${movementId}: no row to restate`);
  withSplitRowsSettled(touchedBy([movementId], dbHandle), dbHandle, () => {
    dbHandle
      .prepare(`UPDATE movements SET amount_minor = ?, units_delta = ?, flow_kind = ?, note = ? WHERE id = ?`)
      .run(toMinorIn(row.amount, current.currency), row.unitsDelta, row.flowKind, row.note, movementId);
  });
  restateFlow(movementId, dbHandle);
}

/** States what a row on file is (null: nothing beyond its sign); its amount keeps its sign. Its flow follows. */
export function restateMovementKind(movementId: number, flowKind: string | null, dbHandle: Database = db): void {
  const changes = withSplitRowsSettled(
    touchedBy([movementId], dbHandle),
    dbHandle,
    () => dbHandle.prepare(`UPDATE movements SET flow_kind = ? WHERE id = ?`).run(flowKind, movementId).changes
  );
  if (changes !== 1) throw new Error(`movement ${movementId}: no row to restate`);
  restateFlow(movementId, dbHandle);
}

/** The row's flow takes what the insert trigger would give the row as it is now: every in-place change of a row ends here. */
function restateFlow(movementId: number, dbHandle: Database): void {
  dbHandle.prepare(refreshMovementFlowSql("m.id = ?")).run(movementId);
}

/**
 * Restates a bank row in place from the document that now lists it (a daily-listing row its cartola
 * lists: `checkingCartolaRestate.ts`): the row takes the document's note (its identity) and flow
 * kind; its id, amount and day stay. Throws when the row is gone.
 */
export function restateBankRowDocument(movementId: number, row: { note: string; flowKind: string | null }, dbHandle: Database = db): void {
  const changes = withSplitRowsSettled(
    touchedBy([movementId], dbHandle),
    dbHandle,
    () => dbHandle.prepare(`UPDATE movements SET note = ?, flow_kind = ? WHERE id = ?`).run(row.note, row.flowKind, movementId).changes
  );
  if (changes !== 1) throw new Error(`movement ${movementId}: no row to restate`);
  restateFlow(movementId, dbHandle);
}

/**
 * Turns an unpaired single-leg row into a transfer in place (a bank credit that a mail says came
 * from another of the person's accounts, a checking debit that is a deposit's): the row keeps its id,
 * its size and currency, positive as every transfer's is, and takes the two accounts, the note and the
 * units, and the day when one is given. Returns whether a row changed
 * (false: the row is gone or is already a transfer).
 */
export function promoteSingleLegToTransfer(
  movementId: number,
  row: {
    fromAccountId: number;
    toAccountId: number;
    note: string | null;
    /** `kept`: the row is still the line its document wrote, with what that printed. Else the document the transfer is written from. */
    evidence: MovementEvidence | "kept";
    unitsDelta: number | string | null;
    occurredOn: string | null;
    /** The transfer's flow kind; absent, the row keeps its own. */
    flowKind?: string | null;
    /** What left the first account, in the row's currency, when it is not what the row says arrived. */
    amount?: number;
    /** The to-leg's units, when both sides move units. */
    counterUnitsDelta?: number;
    /** What arrived, when it is another currency's money. */
    counter?: { amount: number; currency: string };
  },
  dbHandle: Database = db
): boolean {
  const { currency, account_id: own } = (dbHandle.prepare(`SELECT currency, account_id FROM movements WHERE id = ?`).get(movementId) as { currency: string; account_id: number | null } | undefined) ?? {};
  if (currency === undefined) return false;
  const before = touchedBy([movementId], dbHandle, row.occurredOn);
  const changes = withSplitRowsSettled({ accounts: [...before.accounts, row.fromAccountId, row.toAccountId], days: before.days }, dbHandle, () => dbHandle
    .prepare(
      `UPDATE movements
       SET account_id = NULL, from_account_id = ?, to_account_id = ?, amount_minor = COALESCE(?, ABS(amount_minor)), note = ?, units_delta = ?,
           counter_units_delta = COALESCE(?, counter_units_delta), counter_amount_minor = COALESCE(?, counter_amount_minor), counter_currency = COALESCE(?, counter_currency), occurred_on = COALESCE(?, occurred_on), flow_kind = CASE WHEN ? THEN ? ELSE flow_kind END
       WHERE id = ? AND from_account_id IS NULL AND to_account_id IS NULL`
    )
    .run(row.fromAccountId, row.toAccountId, row.amount === undefined ? null : toMinorIn(row.amount, currency), row.note, row.unitsDelta, row.counterUnitsDelta ?? null, row.counter ? toMinorIn(row.counter.amount, row.counter.currency) : null, row.counter?.currency ?? null, row.occurredOn, row.flowKind !== undefined ? 1 : 0, row.flowKind ?? null, movementId).changes);
  if (changes !== 1) return false;
  if (row.evidence !== "kept") stateMovementEvidence(movementId, row.evidence, dbHandle);
  else if (own != null) signListedAmount(movementId, own === row.fromAccountId ? "from" : "to", dbHandle);
  restateFlow(movementId, dbHandle);
  return true;
}

/**
 * Turns a peso transfer back into the row of one of its two accounts, in place (the other end is on file apart, or
 * nothing on file says it): the row keeps its id and its size, signed by the side the account was on, and
 * takes the units and the day given; its note and kind stay. Throws when it is no transfer of the account.
 */
export function demoteTransferToSingleLeg(
  movementId: number,
  row: { accountId: number; unitsDelta: number | null; occurredOn: string },
  dbHandle: Database = db
): void {
  const before = touchedBy([movementId], dbHandle, row.occurredOn);
  const changes = withSplitRowsSettled(before, dbHandle, () =>
    dbHandle
      .prepare(
        `UPDATE movements
         SET account_id = @account, amount_minor = CASE WHEN to_account_id = @account THEN amount_minor ELSE -amount_minor END,
             from_account_id = NULL, to_account_id = NULL, units_delta = @units, occurred_on = @day
         WHERE id = @id AND currency = @home AND counter_currency IS NULL AND @account IN (from_account_id, to_account_id)`
      )
      .run({ id: movementId, account: row.accountId, units: row.unitsDelta, day: row.occurredOn, home: HOME_CURRENCY }).changes
  );
  if (changes !== 1) throw new Error(`movement ${movementId} is no peso transfer of account ${row.accountId} — not turned back into its row`);
  restateFlow(movementId, dbHandle);
}

/** Gives a transfer another first account and the cuotas that leave it, in place: its pesos, day, note and last account stay. */
export function restateTransferSource(movementId: number, row: { fromAccountId: number; unitsDelta: number | null }, dbHandle: Database = db): void {
  const before = touchedBy([movementId], dbHandle);
  const changes = withSplitRowsSettled({ accounts: [...before.accounts, row.fromAccountId], days: before.days }, dbHandle, () =>
    dbHandle
      .prepare(`UPDATE movements SET from_account_id = ?, units_delta = ? WHERE id = ? AND from_account_id IS NOT NULL AND to_account_id IS NOT NULL`)
      .run(row.fromAccountId, row.unitsDelta, movementId).changes
  );
  if (changes !== 1) throw new Error(`movement ${movementId} is no transfer: its first account cannot be restated`);
  restateFlow(movementId, dbHandle);
}

/** Moves a movement to another day. A bank row keeps the bank's day: `redateMovementKeepingBankDay`. */
export function restateMovementDay(movementId: number, occurredOn: string, dbHandle: Database = db): void {
  withSplitRowsSettled(touchedBy([movementId], dbHandle, occurredOn), dbHandle, () => {
    dbHandle.prepare(`UPDATE movements SET occurred_on = ? WHERE id = ?`).run(occurredOn, movementId);
  });
  restateFlow(movementId, dbHandle);
}

/**
 * The row of `movements` that is its account's ledger anchor (`checkingCartolaBalances.ts`). A foreign account's
 * opening balance is evidence of the same kind, and its statements place it.
 */
export const LEDGER_ANCHOR_SQL = `(currency = '${HOME_CURRENCY}' AND ${movementSourceKindSql("movements")} = 'cartola_anchor')`;

/**
 * Keeps the account's ledger anchor its first movement when a row the bank filed after the anchor
 * (`bankPostedOn`) is dated on or before it: the anchor goes to the day before the row. Its amount
 * never changes. A row the bank itself filed by the anchor's day is history the cartolas do not
 * hold, so it moves nothing and the ledger's checks report it.
 */
export function moveLedgerAnchorBefore(accountId: number, row: { occurredOn: string; bankPostedOn: string }, dbHandle: Database = db): void {
  const moved = dbHandle
    .prepare(`UPDATE movements SET occurred_on = ? WHERE account_id = ? AND ${LEDGER_ANCHOR_SQL} AND occurred_on >= ? AND occurred_on < ? RETURNING id`)
    .all(addDaysIso(row.occurredOn, -1), accountId, row.occurredOn, row.bankPostedOn) as { id: number }[];
  for (const { id } of moved) restateFlow(id, dbHandle);
}
