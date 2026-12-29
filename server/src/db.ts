import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { noteDbWrite } from "./dbWriteCounter.js";
import { wrapDatabaseForVerboseLog } from "./dbVerbose.js";
import { registerCardLineKindFunction } from "./cardLineKindFunction.js";
import { assertMovementFlowTriggerCurrent } from "./flows/flowTriggerCheck.js";
import { ensureRetirementCountryAssetGroups, seedAssetGroups } from "./assetGroupSeed.js";
import { seedMarketSessions } from "./marketCalendars/marketSessionsWrite.js";
import { runCardChangesDated470 } from "./migrationHooks/cardChangesDated470.js";
import { runTermDepositReceipts472 } from "./migrationHooks/termDepositReceipts472.js";
import { runTermDepositCertificates510 } from "./migrationHooks/termDepositCertificates510.js";
import { runBankInterestStatement511 } from "./migrationHooks/bankInterestStatement511.js";
import { runMortgageReceiptCharges512 } from "./migrationHooks/mortgageReceiptCharges512.js";
import { reinstallLoanPaymentUpdateTrigger } from "./migrationHooks/loanPaymentUpdateTrigger.js";
import { runPensionAnyFund515 } from "./migrationHooks/pensionAnyFund515.js";
import { runPensionOpeningMovements513 } from "./migrationHooks/pensionOpeningMovements513.js";
import { runPensionSidesByCuotas566 } from "./migrationHooks/pensionSidesByCuotas566.js";
import { runLoanCuotaLinks475 } from "./migrationHooks/loanCuotaLinks475.js";
import { runDefaultColors479 } from "./migrationHooks/defaultColors479.js";
import { runUnemploymentFundStatements502 } from "./migrationHooks/unemploymentFundStatements502.js";
import { runUnemploymentFundProvisionalFees469 } from "./migrationHooks/unemploymentFundProvisionalFees469.js";
import { installChartReferenceLineTriggers } from "./migrationHooks/chartReferenceLineTriggers.js";
import { reinstallMovementFlowInsertTrigger } from "./migrationHooks/movementFlowTrigger.js";
import { runLoanGrace575 } from "./migrationHooks/loanGrace575.js";
import { runLoanPaymentType570 } from "./migrationHooks/loanPaymentType570.js";
import { runLoanTerms547 } from "./migrationHooks/loanTerms547.js";
import { runFintualGoalRoles520 } from "./migrationHooks/fintualGoalRoles520.js";
import { runSavingsRowKinds555 } from "./migrationHooks/savingsRowKinds555.js";
import { runFintualGoals484 } from "./migrationHooks/fintualGoals484.js";
import { runCashWithdrawals582 } from "./migrationHooks/cashWithdrawals582.js";
import { runRefundPurchases615 } from "./migrationHooks/refundPurchases615.js";
import { runWithdrawalAnswers583 } from "./migrationHooks/withdrawalAnswers583.js";
import { runTermDepositRenewals588 } from "./migrationHooks/termDepositRenewals588.js";
import { runOneOpenConditionRow591 } from "./migrationHooks/oneOpenConditionRow591.js";
import { runOrderOfArrival599 } from "./migrationHooks/orderOfArrival599.js";
import { runFlowCategorySetBy592 } from "./migrationHooks/flowCategorySetBy592.js";
import { runCardReplacements594 } from "./migrationHooks/cardReplacements594.js";
import { runAccountDefaultColor595 } from "./migrationHooks/accountDefaultColor595.js";
import { runGroupDefaultColor603 } from "./migrationHooks/groupDefaultColor603.js";
import { runPayslipsAnyEmployer616 } from "./migrationHooks/payslipsAnyEmployer616.js";
import { runUnbookedBrokerCash604 } from "./migrationHooks/unbookedBrokerCash604.js";
import { runCardClosings605 } from "./migrationHooks/cardClosings605.js";
import { runCryptoCoinsReceived606 } from "./migrationHooks/cryptoCoinsReceived606.js";
import { runAdditionalCardPlastics612 } from "./migrationHooks/additionalCardPlastics612.js";
import { runRestatedDepositArrivals607 } from "./migrationHooks/restatedDepositArrivals607.js";
import { runStatementGaps597 } from "./migrationHooks/statementGaps597.js";
import { runUnemploymentFundTrueUps601 } from "./migrationHooks/unemploymentFundTrueUps601.js";
import { runMovementEvidenceStated600 } from "./migrationHooks/movementEvidenceStated600.js";
import { runEquitySplitNotices580 } from "./migrationHooks/equitySplitNotices580.js";
import { runPositionOpeningHoldings486 } from "./migrationHooks/positionOpeningHoldings486.js";
import { runAutomaticMirrorPairs501 } from "./migrationHooks/automaticMirrorPairs501.js";
import { runCashOpeningBalances490 } from "./migrationHooks/cashOpeningBalances490.js";
import { runBankRowCounterparts500 } from "./migrationHooks/bankRowCounterparts500.js";
import { runCompanyPaymentCounterparts507 } from "./migrationHooks/companyPaymentCounterparts507.js";
import {
  SCHEMA_BASELINE_APPLIED_MIGRATIONS,
  SCHEMA_BASELINE_LAST_MIGRATION,
  SCHEMA_BASELINE_SEED_STATEMENTS,
  SCHEMA_BASELINE_STATEMENTS,
  SCHEMA_BASELINE_TRIGGERS,
} from "./schemaBaseline.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(__dirname, "..", "data");

/** SQLite file under `server/data/`. Set `NW_TRACKER_TEST_DB` (basename or absolute) for Vitest — see `vitest.config.ts` and `npm run test`. */
function resolveDatabaseFilePath(): string {
  const override = process.env.NW_TRACKER_TEST_DB?.trim();
  if (override) {
    if (override === ":memory:") {
      return ":memory:";
    }
    if (path.isAbsolute(override)) {
      return path.resolve(override);
    }
    return path.join(dataDir, override);
  }
  // Hard stop: a Vitest run with no NW_TRACKER_TEST_DB means the server's
  // vitest.config.ts was bypassed (e.g. `npx vitest` from the repo root).
  // Opening the real DB lets destructive test setup wipe live data — refuse it.
  if (process.env.VITEST) {
    throw new Error(
      "Refusing to open the real nw-tracker.db under Vitest without NW_TRACKER_TEST_DB. " +
        "Run tests from server/ (`npm run test`) so vitest.config.ts sets NW_TRACKER_TEST_DB."
    );
  }
  return path.join(dataDir, "nw-tracker.db");
}

const dbPath = resolveDatabaseFilePath();

if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const dbInternal = new Database(dbPath);
dbInternal.pragma("journal_mode = WAL");
dbInternal.pragma("foreign_keys = ON");
// The card-line classifier, for the triggers that keep `cc_statement_lines.kind` (migration 276).
registerCardLineKindFunction(dbInternal);

/**
 * A new database is built from the generated schema baseline (`schemaBaseline.ts`, as of
 * `SCHEMA_BASELINE_LAST_MIGRATION`) in one transaction: tables and indexes, the asset-group seeders,
 * the reference rows the squashed migrations seeded, the exchange sessions, the triggers in their creation order, and every
 * squashed migration recorded as applied — so a new database and one migrated up to the baseline
 * agree on what is pending. A database that has run migrations never reads the baseline (it would
 * bring back, empty, tables a migration dropped); it must have reached the baseline, since the
 * migration files the baseline stands for are gone.
 */
export function initSchema() {
  const migrated =
    dbInternal.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`).get() != null &&
    dbInternal.prepare(`SELECT 1 FROM schema_migrations LIMIT 1`).get() != null;
  if (!migrated) {
    buildFromBaseline();
  } else {
    const missing = missingBaselineMigrations();
    if (missing.length > 0) {
      throw new Error(
        `${dbPath} has not applied ${missing.length} of the migrations the schema baseline stands for (e.g. ${missing[0]}; ` +
          `the baseline is as of ${SCHEMA_BASELINE_LAST_MIGRATION}), and the migration files up to it are gone. ` +
          `Open it once with a checkout from before the squash (the parent of the squash commit) so it migrates up to ` +
          `${SCHEMA_BASELINE_LAST_MIGRATION}, then come back; if it is a test or dev database, delete it and it is regenerated.`
      );
    }
  }

  const count = dbInternal.prepare("SELECT COUNT(*) AS c FROM asset_groups").get() as { c: number };
  if (count.c === 0) seedAssetGroups(dbInternal);
  ensureRetirementCountryAssetGroups(dbInternal);
}

/** Baseline migrations this database has not recorded as applied (one query). */
function missingBaselineMigrations(): string[] {
  const have = new Set((dbInternal.prepare(`SELECT id FROM schema_migrations`).all() as { id: string }[]).map((r) => r.id));
  return SCHEMA_BASELINE_APPLIED_MIGRATIONS.filter((id) => !have.has(id));
}

function buildFromBaseline(): void {
  let built = false;
  // IMMEDIATE, and the ledger re-read inside it: two processes creating the same new file queue on
  // the write lock, and the second finds the first's database instead of building over it.
  dbInternal.transaction(() => {
    const done =
      dbInternal.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`).get() != null &&
      dbInternal.prepare(`SELECT 1 FROM schema_migrations LIMIT 1`).get() != null;
    if (done) return;
    for (const stmt of SCHEMA_BASELINE_STATEMENTS) dbInternal.exec(stmt);
    // The asset-group seeders first: the generated rows are what they do not write. Rows go in
    // before the triggers, so a new database starts with an empty change log.
    seedAssetGroups(dbInternal);
    ensureRetirementCountryAssetGroups(dbInternal);
    dbInternal.pragma("defer_foreign_keys = ON");
    for (const stmt of SCHEMA_BASELINE_SEED_STATEMENTS) dbInternal.exec(stmt);
    seedMarketSessions(dbInternal);
    for (const stmt of SCHEMA_BASELINE_TRIGGERS) dbInternal.exec(stmt);
    const ins = dbInternal.prepare("INSERT INTO schema_migrations (id) VALUES (?)");
    for (const id of SCHEMA_BASELINE_APPLIED_MIGRATIONS) ins.run(id);
    built = true;
  }).immediate();
  if (built) console.log(`schema baseline: new database built as of ${SCHEMA_BASELINE_LAST_MIGRATION}`);
}

const migrationsDir = path.join(__dirname, "..", "migrations");

/**
 * NOTE: naive SQL splitting — statements are split on every `;` and `--` comments are
 * stripped without lexing string literals. Migrations must not contain triggers,
 * multi-statement bodies, or `;` / `--` inside string literals; put such data changes in
 * a post-migration TS hook keyed on the migration filename (`POST_MIGRATION_HOOKS`) instead.
 */
function splitMigrationStatements(sql: string): string[] {
  const withoutComments = sql.replace(/--[^\n]*/g, "");
  return withoutComments
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Every statement runs or the migration fails: a migration that adds a column its table already
 * has is an authoring error (no file after the baseline re-adds one of its columns), not a step to
 * skip.
 */
function execMigrationSql(dbi: DatabaseType, sql: string): void {
  for (const stmt of splitMigrationStatements(sql)) {
    dbi.exec(stmt);
  }
}

/**
 * Data transforms too complex for the naive SQL splitter, keyed by migration filename and
 * run inside that migration's transaction. Hook modules live in `migrationHooks/` and must be pure
 * (no imports from modules that import `db` — the module graph here is still initializing). A hook
 * keeps producing what it produced when its migration was written: logic it needs from a module
 * that keeps changing is copied into the hook, not imported. The hooks of the migrations squashed
 * into the schema baseline are gone with them.
 */
const POST_MIGRATION_HOOKS: Record<string, (dbi: DatabaseType) => void> = {
  "469_unemployment_fund_provisional_fees.sql": runUnemploymentFundProvisionalFees469,
  "470_card_changes_dated.sql": runCardChangesDated470,
  "471_chart_reference_lines.sql": installChartReferenceLineTriggers,
  "472_term_deposit_receipts.sql": runTermDepositReceipts472,
  "475_loan_cuota_links.sql": runLoanCuotaLinks475,
  "479_default_colors.sql": runDefaultColors479,
  // The `history_gap` flow kind joined the trigger's kind map.
  "480_bank_history_gaps.sql": (dbi) => void reinstallMovementFlowInsertTrigger(dbi, "migration 480"),
  "484_fintual_goals.sql": runFintualGoals484,
  "486_position_opening_holdings.sql": runPositionOpeningHoldings486,
  "490_cash_opening_balances.sql": runCashOpeningBalances490,
  "500_bank_row_counterparts.sql": runBankRowCounterparts500,
  "501_automatic_mirror_pairs.sql": runAutomaticMirrorPairs501,
  "502_unemployment_fund_statements.sql": runUnemploymentFundStatements502,
  "507_unemployment_fund_bank_identities.sql": runCompanyPaymentCounterparts507,
  "510_term_deposit_certificates.sql": runTermDepositCertificates510,
  "511_bank_interest_statement.sql": runBankInterestStatement511,
  "512_mortgage_receipt_charges.sql": runMortgageReceiptCharges512,
  "513_pension_opening_movements.sql": runPensionOpeningMovements513,
  "515_pension_any_fund.sql": runPensionAnyFund515,
  "520_fintual_goal_roles_from_rows.sql": runFintualGoalRoles520,
  "547_loan_terms.sql": runLoanTerms547,
  "555_savings_row_kinds.sql": runSavingsRowKinds555,
  // `capital_source`, then `balance_stated_by`, join the update trigger.
  "560_loan_capital_proposals.sql": (dbi) => reinstallLoanPaymentUpdateTrigger(dbi, "migration 560"),
  "561_loan_ledger_rework.sql": (dbi) => reinstallLoanPaymentUpdateTrigger(dbi, "migration 561"),
  "566_pension_sides_by_cuotas.sql": runPensionSidesByCuotas566,
  "570_loan_payment_type.sql": runLoanPaymentType570,
  "575_loan_grace.sql": runLoanGrace575,
  "580_equity_split_notices.sql": runEquitySplitNotices580,
  "582_flow_cash_withdrawals.sql": runCashWithdrawals582,
  "583_flow_withdrawal_answers.sql": runWithdrawalAnswers583,
  "588_term_deposit_renewals.sql": runTermDepositRenewals588,
  "591_one_open_condition_row.sql": runOneOpenConditionRow591,
  "592_flow_category_set_by.sql": runFlowCategorySetBy592,
  "594_card_replacements.sql": runCardReplacements594,
  "595_account_default_color.sql": runAccountDefaultColor595,
  "597_statement_gaps.sql": runStatementGaps597,
  "599_order_of_arrival.sql": runOrderOfArrival599,
  "600_movement_evidence_stated.sql": runMovementEvidenceStated600,
  "601_unemployment_fund_true_ups.sql": runUnemploymentFundTrueUps601,
  "603_group_default_color.sql": runGroupDefaultColor603,
  "604_unbooked_broker_cash.sql": runUnbookedBrokerCash604,
  "605_card_closings.sql": runCardClosings605,
  "606_crypto_coins_received.sql": runCryptoCoinsReceived606,
  "607_restated_deposit_arrivals.sql": runRestatedDepositArrivals607,
  // The `pension_manager_change` flow kind joined the trigger's kind map.
  "611_pension_account_stays.sql": (dbi) => void reinstallMovementFlowInsertTrigger(dbi, "migration 611"),
  "612_additional_card_plastics.sql": runAdditionalCardPlastics612,
  "615_refund_pays_several_purchases.sql": runRefundPurchases615,
  "616_payslips_any_employer.sql": runPayslipsAnyEmployer616,
};

/**
 * Migrations that rebuild a table referenced by ON DELETE CASCADE children. With
 * foreign_keys=ON, DROP TABLE performs an implicit DELETE whose cascade actions wipe the
 * child tables, and the pragma is a no-op inside the migration transaction — so these
 * run with foreign keys off around the transaction. The runner itself runs
 * `PRAGMA foreign_key_check` after the SQL and the hook, inside the migration's transaction, and
 * throws (rolling the migration back) when a row points at nothing (`assertNoForeignKeyViolations`).
 * Empty since the last squash.
 */
const FOREIGN_KEYS_OFF_MIGRATIONS = new Set<string>();

type ForeignKeyViolation = { table: string; rowid: number | null; parent: string; fkid: number };

/**
 * A migration that ran with foreign keys off must leave every reference whole: SQLite does not
 * check them while the pragma is off, so a rebuild that drops or renumbers a parent row commits
 * silently and the orphans surface later as missing data. Throws inside the migration's
 * transaction, so nothing of the migration is kept.
 */
function assertNoForeignKeyViolations(dbi: DatabaseType, file: string): void {
  const rows = dbi.pragma("foreign_key_check") as ForeignKeyViolation[];
  if (rows.length === 0) return;
  const first = rows
    .slice(0, 5)
    .map((r) => `${r.table} rowid ${r.rowid ?? "?"} → ${r.parent} (fk ${r.fkid})`)
    .join("; ");
  throw new Error(`migration ${file}: ${rows.length} foreign key violation(s) after a foreign-keys-off migration: ${first}`);
}

export function runMigrations() {
  runMigrationsIn(dbInternal, {
    dir: migrationsDir,
    foreignKeysOff: FOREIGN_KEYS_OFF_MIGRATIONS,
    hooks: POST_MIGRATION_HOOKS,
  });
}

/**
 * The runner itself, on any connection with a `schema_migrations` table (tests: a scratch
 * database and a folder of their own migration files).
 */
export function runMigrationsIn(
  dbi: DatabaseType,
  opts: {
    dir: string;
    foreignKeysOff: ReadonlySet<string>;
    hooks: Readonly<Record<string, (dbi: DatabaseType) => void>>;
  }
): void {
  const { dir, foreignKeysOff, hooks } = opts;
  if (!fs.existsSync(dir)) {
    return;
  }
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const appliedRows = dbi.prepare("SELECT id FROM schema_migrations").all() as { id: string }[];
  const done = new Set(appliedRows.map((r) => r.id));
  let appliedCount = 0;

  // BEGIN IMMEDIATE + in-lock re-check: several processes share this SQLite file (primary
  // app, alt-port dev servers, scripts), and the applied-set read above is a snapshot. The
  // write lock is taken BEFORE re-checking, so a concurrent boot that lost the race skips
  // cleanly instead of re-running the SQL (data transforms must never double-run) and
  // crashing on the UNIQUE schema_migrations insert.
  const applyOne = dbi.transaction((file: string, sql: string): boolean => {
    const already = dbi
      .prepare("SELECT 1 FROM schema_migrations WHERE id = ?")
      .get(file);
    if (already) return false;
    execMigrationSql(dbi, sql);
    hooks[file]?.(dbi);
    if (foreignKeysOff.has(file)) assertNoForeignKeyViolations(dbi, file);
    dbi.prepare("INSERT INTO schema_migrations (id) VALUES (?)").run(file);
    return true;
  });

  for (const file of files) {
    if (done.has(file)) {
      continue;
    }
    const full = path.join(dir, file);
    const sql = fs.readFileSync(full, "utf8");
    const fkOff = foreignKeysOff.has(file);
    if (fkOff) dbi.pragma("foreign_keys = OFF");
    let applied: boolean;
    try {
      applied = applyOne.immediate(file, sql);
    } finally {
      if (fkOff) dbi.pragma("foreign_keys = ON");
    }
    if (!applied) {
      continue; // another process applied it between our snapshot and the lock
    }
    appliedCount += 1;
    console.log(`migration applied: ${file}`);
  }

  if (appliedCount === 0) {
    console.log(`migrations: up to date (${done.size} applied)`);
  } else {
    console.log(`migrations: applied ${appliedCount} new file(s); total recorded ${done.size + appliedCount}`);
  }
}

// Count this connection's writes (see dbWriteCounter.ts): a statement that can write is
// wrapped once, when prepared, so reads pay nothing.
//
// Statements are also shared per SQL text: many readers call `db.prepare` inside the function
// that runs the query, and compiling the statement cost more than running it. A shared statement
// never changes: `pluck`, `raw`, `expand`, `safeIntegers` and `bind` on it return a private copy
// with that setting (so `db.prepare(sql).pluck()` keeps working; calling them without using the
// result does nothing). One that is busy (an `iterate` still open over it) is not handed out; the
// caller gets a private one.
{
  const prepare = dbInternal.prepare.bind(dbInternal) as (source: string) => Database.Statement;
  const compile = (source: string): Database.Statement => {
    const stmt = prepare(source);
    if (!stmt.readonly) {
      for (const method of ["run", "get", "all", "iterate"] as const) {
        const original = stmt[method] as (...args: unknown[]) => unknown;
        (stmt as unknown as Record<string, unknown>)[method] = function (this: Database.Statement, ...args: unknown[]) {
          noteDbWrite();
          return original.apply(this, args);
        };
      }
    }
    return stmt;
  };
  const SHARED_STATEMENTS_MAX = 4000;
  const shared = new Map<string, Database.Statement>();
  const share = (source: string, stmt: Database.Statement): Database.Statement => {
    for (const setting of ["pluck", "raw", "expand", "safeIntegers", "bind"] as const) {
      (stmt as unknown as Record<string, unknown>)[setting] = (...args: unknown[]) => {
        const own = compile(source) as unknown as Record<string, (...a: unknown[]) => Database.Statement>;
        return own[setting]!(...args);
      };
    }
    return stmt;
  };
  (dbInternal as { prepare: (source: string) => Database.Statement }).prepare = (source: string) => {
    const hit = shared.get(source);
    if (hit) return hit.busy ? compile(source) : hit;
    if (shared.size >= SHARED_STATEMENTS_MAX) shared.clear();
    const stmt = share(source, compile(source));
    shared.set(source, stmt);
    return stmt;
  };
  const exec = dbInternal.exec.bind(dbInternal);
  dbInternal.exec = (sql: string) => {
    noteDbWrite();
    transactionEpoch += 1; // an `exec` may open, release or roll back a transaction or savepoint by hand
    const outside = !dbInternal.inTransaction;
    try {
      return exec(sql);
    } finally {
      if (outside && dbInternal.inTransaction) outermostTransactions += 1;
    }
  };
}

// Transactions are counted (`dbTransactionEpoch`): better-sqlite3 runs BEGIN / COMMIT / ROLLBACK and
// the nested SAVEPOINT / RELEASE / ROLLBACK TO through its own native statements, which no proxy
// above sees, so a memo scoped to a transaction (`dbStateMemo`) could not tell a rolled-back
// transaction from a committed one by the write count alone. The epoch moves when an outermost
// transaction begins and when it ends, and when any transaction function exits by throwing (its
// writes rolled back, to the savepoint or wholesale).
let transactionEpoch = 0;
/** How many outermost transactions have begun: unlike the epoch, it stands still while one goes on. */
let outermostTransactions = 0;
{
  type TxFn = (...args: unknown[]) => unknown;
  const transaction = dbInternal.transaction.bind(dbInternal) as (fn: TxFn) => Database.Transaction<TxFn>;
  const wrap = (run: TxFn): TxFn =>
    function (this: unknown, ...args: unknown[]) {
      const outer = !dbInternal.inTransaction;
      if (outer) {
        transactionEpoch += 1;
        outermostTransactions += 1;
      }
      try {
        return run.apply(this, args);
      } catch (e) {
        transactionEpoch += 1;
        throw e;
      } finally {
        if (outer) transactionEpoch += 1;
      }
    };
  (dbInternal as { transaction: unknown }).transaction = (fn: TxFn) => {
    const tx = transaction(fn);
    const modes = { default: wrap(tx.default), deferred: wrap(tx.deferred), immediate: wrap(tx.immediate), exclusive: wrap(tx.exclusive) };
    for (const m of Object.values(modes)) Object.assign(m, modes, { database: dbInternal });
    return modes.default;
  };
}

/** Moves whenever a transaction begins or ends, or a transaction function rolls back (see above). */
export function dbTransactionEpoch(): number {
  return transactionEpoch;
}

/** Which outermost transaction is open (or was last): a reader tells a new one from the one it read in. */
export function dbOutermostTransactionId(): number {
  return outermostTransactions;
}

const db = wrapDatabaseForVerboseLog(dbInternal);

export { db };

/** Whether a transaction is open on the connection (read off the raw handle, not the log proxy). */
export function dbInTransaction(): boolean {
  return dbInternal.inTransaction;
}

/** Run before any other module prepares SQL against tables created in migrations (e.g. `equity_daily`). */
initSchema();
runMigrations();
// A migrated database must carry the movements flow trigger the code specifies (fail fast, no repair).
assertMovementFlowTriggerCurrent(dbInternal);
