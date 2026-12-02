import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { noteDbWrite } from "./dbWriteCounter.js";
import { wrapDatabaseForVerboseLog } from "./dbVerbose.js";
import { runExpenseConsumptionBackfill161, runLegacyNoteBackfill157 } from "./migrationHooks/legacyNoteBackfills.js";
import { runMovementsAmountCurrency169 } from "./migrationHooks/movementsAmountCurrency169.js";
import { runGroceryReceiptKey178 } from "./migrationHooks/groceryReceiptKey178.js";
import { runExpenseCategoryRuleMigration252 } from "./migrationHooks/expenseCategoryRulesMigration.js";
import {
  runMarkInputChangeTriggers211,
  runMarkInputChangeTriggers242,
  runMarkInputChangeTriggers243,
  runMarkInputChangeTriggers258,
  runMarkInputChangeTriggers265,
  runMarkInputChangeTriggers270,
  runMarkInputChangeTriggers303,
  runMarkInputChangeTriggers332,
  runMarkInputChangeTriggers333,
  runMarkInputChangeTriggers334,
  runMarkInputChangeTriggers377,
  runMarketDisplaySeriesFxPair313,
  runMarketTablesAnyCurrency315,
} from "./markInputTriggers.js";
import { runLoanPayments258 } from "./migrationHooks/loanPayments258.js";
import { runDropMarketSymbolsMic306, runInstrumentRegistry305 } from "./migrationHooks/instrumentRegistry305.js";
import { runAccountRoles271 } from "./migrationHooks/accountRoles271.js";
import { runAccountRoles299 } from "./migrationHooks/accountRoles299.js";
import { runNavTreeRoles272 } from "./migrationHooks/navTreeRoles272.js";
import { runInvestmentDepositTarget337 } from "./migrationHooks/investmentDepositTarget337.js";
import { runExpenseKeyLegacyRewrite273 } from "./migrationHooks/expenseKeyLegacyRewrite273.js";
import { runManualExpenseMerchant275 } from "./migrationHooks/manualExpenseMerchant275.js";
import { registerCardLineKindFunction } from "./cardLineKindFunction.js";
import { assertMovementFlowTriggerCurrent } from "./flows/flowTriggerCheck.js";
import { runCardLineKind276 } from "./migrationHooks/cardLineKind276.js";
import { runFlowTables279 } from "./migrationHooks/flowTables279.js";
import {
  runFlowBigGroups282,
  runFlowIncomeOverrides281,
  runFlowLinksFinancing284,
  runFlowLinksFundedDeposit285,
  runFlowLinksBill286,
  runFlowNotes287,
  runFlowKindsManualPurchase288,
  runFlowCategories289,
  runFlowParts283,
  runFlowRefunds280,
} from "./migrationHooks/flowAssignments280.js";
import { runFlowRetirement290 } from "./migrationHooks/flowRetirement290.js";
import { runFlowPartKinds293 } from "./migrationHooks/flowParts293.js";
import { runRetireDepositMirrors294 } from "./migrationHooks/retireDepositMirrors294.js";
import { runFlowEvidenceEstimateKind295 } from "./migrationHooks/flowEvidenceEstimate295.js";
import { runMovementEvidenceKind291 } from "./migrationHooks/flowEvidenceKind291.js";
import { runOwnerIdentity277 } from "./migrationHooks/ownerIdentity277.js";
import { runSiiIssuedFeeReceipts296 } from "./migrationHooks/siiIssuedFeeReceipts296.js";
import { runFacturadoPaymentCharges297 } from "./migrationHooks/ccFacturadoPaymentCharges297.js";
import { runRentalPlaces300 } from "./migrationHooks/rentalPlaces300.js";
import { runF1040Filed301 } from "./migrationHooks/filed301.js";
import { runTaxResidency302 } from "./migrationHooks/taxResidency302.js";
import { runOptionContracts304 } from "./migrationHooks/optionContracts304.js";
import { runMortgagePaymentReceipts307 } from "./migrationHooks/mortgagePaymentReceipts307.js";
import { runMortgageLenderQuotes308 } from "./migrationHooks/mortgageLenderQuotes308.js";
import { runFlowFirstSeen310 } from "./migrationHooks/flowFirstSeen310.js";
import { runFlowFirstSeenTime367 } from "./migrationHooks/flowFirstSeenTime367.js";
import { runFlowEventTimes368 } from "./migrationHooks/flowEventTimes368.js";
import { runFintualGoalNavs378 } from "./migrationHooks/fintualGoalNavs378.js";
import { runIncomeRegimeJurisdiction404 } from "./migrationHooks/incomeRegimeJurisdiction404.js";
import { runIncomeRegimeShortName406 } from "./migrationHooks/incomeRegimeShortName406.js";
import { runUtilityBillNextPeriod408 } from "./migrationHooks/utilityBillNextPeriod408.js";
import { runIncomeRegimes398 } from "./migrationHooks/incomeRegimes398.js";
import { runPendingArrivals403 } from "./migrationHooks/pendingArrivals403.js";
import { runDeliveries405 } from "./migrationHooks/deliveries405.js";
import { runPayrollMinimumWage399 } from "./migrationHooks/payrollMinimumWage399.js";
import { runAnnulledPurchasesHold380 } from "./migrationHooks/annulledPurchasesHold380.js";
import { runCardLineDates370 } from "./migrationHooks/cardLineDates370.js";
import { runEvidenceListingFacts371 } from "./migrationHooks/evidenceListingFacts371.js";
import { runMirrorMergeListingFacts372 } from "./migrationHooks/mirrorMergeListingFacts372.js";
import { runBankRowFacts373 } from "./migrationHooks/bankRowFacts373.js";
import { runCardToCardPayments311 } from "./migrationHooks/cardToCardPayments311.js";
import { runBrokerInstruments361 } from "./migrationHooks/brokerInstruments361.js";
import { runCartolaMonthConfirmedBy383 } from "./migrationHooks/cartolaMonthConfirmedBy383.js";
import { runVendorCatalogSpelling384 } from "./migrationHooks/vendorCatalogSpelling384.js";
import { runCategoryRuleOrigin385 } from "./migrationHooks/categoryRuleOrigin385.js";
import { runCardRefundLinks365 } from "./migrationHooks/cardRefundLinks365.js";
import { runCardRefundLinksHold366 } from "./migrationHooks/cardRefundLinksHold366.js";
import { runCurrencies312 } from "./migrationHooks/currencies312.js";
import { runCurrencyReferences314 } from "./migrationHooks/currencyReferences314.js";
import { runVendorCatalog325 } from "./migrationHooks/vendorCatalog325.js";
import { runVendorCatalog331 } from "./migrationHooks/vendorCatalog331.js";
import { runVendorCatalog335 } from "./migrationHooks/vendorCatalog335.js";
import { runVendorCatalog363 } from "./migrationHooks/vendorCatalog363.js";
import { runVendorCatalog386 } from "./migrationHooks/vendorCatalog386.js";
import { runPlanKeysPerPurchase388 } from "./migrationHooks/planKeysPerPurchase388.js";
import { runPlanAmountCurrency396 } from "./migrationHooks/planAmountCurrency396.js";
import { runOpenBucketPerCurrency400 } from "./migrationHooks/openBucketPerCurrency400.js";
import { runMovedCardLineEvidence401 } from "./migrationHooks/movedCardLineEvidence401.js";
import { runCupoCheckDetailStreams402 } from "./migrationHooks/cupoCheckDetailStreams402.js";
import { runWriteLogColumns397 } from "./migrationHooks/writeLogColumns397.js";
import { runDropMatchedBaseline407 } from "./migrationHooks/dropMatchedBaseline407.js";
import { runCcListingIssuer326 } from "./migrationHooks/ccListingIssuer326.js";
import { runPlantedChargeLines328 } from "./migrationHooks/ccPlantedCharges328.js";
import { runExpenseAmountCurrency316 } from "./migrationHooks/expenseAmountCurrency316.js";
import { runCardStatementFingerprint292 } from "./migrationHooks/statementFingerprint292.js";
import { runStatementLineAmount319 } from "./migrationHooks/statementLineAmount319.js";
import { runBillingMetrics320 } from "./migrationHooks/billingMetrics320.js";
import { runCardAmountsByCurrency321 } from "./migrationHooks/cardAmountsByCurrency321.js";
import { runTraspasoLegs322 } from "./migrationHooks/traspasoLegs322.js";
import { runMirrorMergeAmountCurrency359 } from "./migrationHooks/mirrorMergeAmountCurrency359.js";
import { runMovementFlowTrigger317 } from "./migrationHooks/movementFlowTrigger317.js";
import { runCashCurrency318 } from "./migrationHooks/cashCurrency318.js";
import { runPayrollJurisdiction298 } from "./migrationHooks/payrollJurisdiction298.js";
import { runValuationsAnyCurrency260 } from "./migrationHooks/valuationsAnyCurrency260.js";
import {
  SCHEMA_BASELINE_LAST_MIGRATION,
  SCHEMA_BASELINE_STATEMENTS,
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
 * Execute the full schema baseline (generated from the live DB; all statements are
 * IF NOT EXISTS, so this is a no-op on an up-to-date DB). On a brand-new DB the
 * migrations covered by the baseline are marked pre-applied: the early migration files
 * target the legacy pre-074 schema (e.g. `accounts.category_id`) and cannot run against
 * the modern schema the baseline creates.
 */
export function initSchema() {
  // The baseline builds a fresh database only: on one that has run migrations it would bring back,
  // empty, every baseline table a later migration dropped (the assignment tables F9 moved onto
  // the flows, 280+).
  const migrated =
    dbInternal.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`).get() != null &&
    dbInternal.prepare(`SELECT 1 FROM schema_migrations LIMIT 1`).get() != null;
  if (!migrated) {
    for (const stmt of SCHEMA_BASELINE_STATEMENTS) {
      dbInternal.exec(stmt);
    }
  }

  const migCount = dbInternal
    .prepare("SELECT COUNT(*) AS c FROM schema_migrations")
    .get() as { c: number };
  if (migCount.c === 0) {
    markBaselineMigrationsApplied();
  }

  const count = dbInternal.prepare("SELECT COUNT(*) AS c FROM asset_groups").get() as { c: number };
  if (count.c === 0) {
    seedReferenceData();
  }
  ensureRetirementCountryAssetGroups();
}

/**
 * Pre-baseline migrations that seed REFERENCE ROWS (not schema): the schema-only baseline
 * skips their data, so fresh DBs must still run them. All are idempotent
 * (WHERE NOT EXISTS guards) and their tables exist in the baseline. These are the ONLY
 * pre-baseline migration files kept on disk — the rest were squashed into the baseline
 * and deleted (2026-07; personal-data ones also purged from git history).
 */
const BASELINE_REFERENCE_DATA_MIGRATIONS = new Set([
  // The legacy 031_expense_groups_accounts seed was NOT kept: its rows are personal
  // (rental expense accounts, live-DB only) and its note literals contain ';' —
  // unsplittable by the naive migration splitter.
  "054_cc_expense_categories.sql",
  "055_cc_expense_category_no_cuenta.sql",
  "056_cc_expense_merge_food_category.sql",
  "063_cc_expense_deposits_category.sql",
  "076_cc_expense_generic_unique_merchants.sql",
  "077_cargo_mercado_capitales_unique.sql",
  "083_checking_internal_transfer_category.sql",
  // 135 mixes a table (already in the baseline, IF NOT EXISTS) with the
  // real_estate_amortization category seed — its only INSERT is guarded.
  "135_expense_deposit_links.sql",
]);

/** Fresh DB: record every migration up to the baseline as applied (see `schemaBaseline.ts`). */
function markBaselineMigrationsApplied() {
  if (!fs.existsSync(migrationsDir)) return;
  const files = fs
    .readdirSync(migrationsDir)
    .filter(
      (f) =>
        f.endsWith(".sql") &&
        f <= SCHEMA_BASELINE_LAST_MIGRATION &&
        !BASELINE_REFERENCE_DATA_MIGRATIONS.has(f)
    )
    .sort();
  const ins = dbInternal.prepare("INSERT OR IGNORE INTO schema_migrations (id) VALUES (?)");
  const tx = dbInternal.transaction(() => {
    for (const f of files) ins.run(f);
  });
  tx();
  console.log(`schema baseline: marked ${files.length} migration(s) as pre-applied on fresh DB`);
}

type SeedAssetGroupRow = {
  slug: string;
  label: string;
  parent: string | null;
  sort: number;
};

/**
 * Asset-group reference tree, dumped from the live DB (2026-07). Fresh DBs must match
 * the modern shape (flat `cash_eqs__cuenta_corriente`-style leaves plus the legacy nested
 * groups some code still walks) — the old inline seed only knew the 2023 nested layout.
 */
const SEED_ASSET_GROUPS: SeedAssetGroupRow[] = [
    { slug: "retirement", label: "Retirement", parent: null, sort: 10 },
    { slug: "brokerage", label: "Brokerage", parent: null, sort: 20 },
    { slug: "cash_eqs", label: "Cash & equivalents", parent: null, sort: 30 },
    { slug: "real_estate", label: "Real estate", parent: null, sort: 50 },
    { slug: "liabilities", label: "Liabilities", parent: null, sort: 60 },
    { slug: "credit_cards", label: "Credit cards", parent: null, sort: 55 },
    { slug: "net_worth", label: "Net worth", parent: null, sort: 5 },
    { slug: "brokerage_acciones", label: "Acciones", parent: "brokerage", sort: 10 },
    { slug: "brokerage_mutual_funds", label: "Mutual funds", parent: "brokerage", sort: 20 },
    { slug: "brokerage_crypto", label: "Crypto", parent: "brokerage", sort: 30 },
    { slug: "retirement_afp_afc", label: "AFP + AFC", parent: "retirement", sort: 10 },
    { slug: "retirement_apv", label: "APV", parent: "retirement", sort: 20 },
    { slug: "retirement_apv_a", label: "APV A", parent: "retirement_apv", sort: 10 },
    { slug: "retirement_apv_b", label: "APV B", parent: "retirement_apv", sort: 20 },
    { slug: "cash_eqs__checking_accounts", label: "Checking accounts", parent: "cash_eqs", sort: 10 },
    { slug: "cash_eqs__cuenta_corriente", label: "Cuenta corriente", parent: "cash_eqs__checking_accounts", sort: 0 },
    { slug: "credit_cards__credit_card", label: "Credit card", parent: "credit_cards", sort: 0 },
    { slug: "liabilities__credit_card", label: "Credit card", parent: "liabilities", sort: 15 },
    { slug: "cash_eqs__cuenta_vista", label: "Cuenta vista", parent: "cash_eqs__checking_accounts", sort: 4 },
    { slug: "cash_eqs__cash_savings", label: "Cash savings", parent: "cash_eqs", sort: 20 },
    { slug: "cash_eqs__fondo_reserva", label: "Fondo reserva", parent: "cash_eqs__cash_savings", sort: 1 },
    { slug: "brokerage_mutual_funds__fintual_risky_norris", label: "Fintual RN", parent: "brokerage_mutual_funds", sort: 1 },
    { slug: "retirement_apv_a__apv", label: "APV", parent: "retirement_apv_a", sort: 1 },
    { slug: "retirement_apv_b__apv", label: "APV", parent: "retirement_apv_b", sort: 1 },
    { slug: "retirement_afp_afc__afp", label: "AFP", parent: "retirement_afp_afc", sort: 0 },
    { slug: "retirement_afp_afc__afc", label: "AFC", parent: "retirement_afp_afc", sort: 2 },
    { slug: "cash_eqs__cuenta_ahorro_vivienda", label: "Cuenta de ahorro para la vivienda \u2014 BancoEstado", parent: "cash_eqs__cash_savings", sort: 2 },
    { slug: "brokerage_crypto__bitcoin", label: "Bitcoin", parent: "brokerage_crypto", sort: 0 },
    { slug: "brokerage_crypto__eth", label: "ETH", parent: "brokerage_crypto", sort: 1 },
    { slug: "real_estate__property", label: "Property", parent: "real_estate", sort: 0 },
    { slug: "liabilities__mortgage", label: "Mortgage", parent: "liabilities", sort: 0 },
    { slug: "brokerage_acciones__spy", label: "SPY", parent: "brokerage_acciones", sort: 2 },
    { slug: "brokerage_acciones__vea", label: "VEA", parent: "brokerage_acciones", sort: 3 },
    { slug: "brokerage_acciones__oilk", label: "OILK", parent: "brokerage_acciones", sort: 5 },
    { slug: "cash_eqs__usd", label: "USD", parent: "cash_eqs__cash_savings", sort: 30 },
    { slug: "cash_eqs__cash_savings__usd", label: "USD", parent: "cash_eqs__cash_savings", sort: 31 },
    { slug: "brokerage_acciones__lin", label: "Linde", parent: "brokerage_acciones", sort: 6 },
    { slug: "brokerage_acciones__ccj", label: "CCJ", parent: "brokerage_acciones", sort: 7 },
    { slug: "brokerage_crypto__buda_clp", label: "Buda CLP", parent: "brokerage_crypto", sort: 2 },
    { slug: "brokerage_acciones__slv", label: "SLV", parent: "brokerage_acciones", sort: 8 },
    { slug: "cash_eqs__dap", label: "DAP", parent: "cash_eqs__cash_savings", sort: 32 },
];

/**
 * Retirement by country (docs/demo-us-chapter-plan.md, phase 3): the asset groups of the Chile and
 * US sub-buckets and the US accounts' leaves, created on every database when missing (by slug).
 * Harmless without accounts: only the portfolio groups (`ensureRetirementCountrySplit` in
 * `seedNavTree.ts`, called by the demo generator) put them in the nav tree, and only that call
 * reparents the Chilean leaves under `retirement_cl`. A leaf's suffix after `__` is the account's
 * behaviour kind: `us_401k` and `hsa` are cuota ledgers priced by a fund series, `roth_ira` holds
 * shares (`accountProfile.ts`).
 */
const RETIREMENT_COUNTRY_ASSET_GROUPS: readonly SeedAssetGroupRow[] = [
  { slug: "retirement_cl", label: "Chile", parent: "retirement", sort: 5 },
  { slug: "retirement_us", label: "US", parent: "retirement", sort: 30 },
  { slug: "retirement_us_401k", label: "401(k)", parent: "retirement_us", sort: 10 },
  { slug: "retirement_us_401k__us_401k", label: "401(k)", parent: "retirement_us_401k", sort: 0 },
  { slug: "retirement_us_roth_ira", label: "Roth IRA", parent: "retirement_us", sort: 20 },
  { slug: "retirement_us_roth_ira__roth_ira", label: "Roth IRA", parent: "retirement_us_roth_ira", sort: 0 },
  { slug: "retirement_us_hsa", label: "HSA", parent: "retirement_us", sort: 30 },
  { slug: "retirement_us_hsa__hsa", label: "HSA", parent: "retirement_us_hsa", sort: 0 },
];

function ensureRetirementCountryAssetGroups(): void {
  const idOf = dbInternal.prepare("SELECT id FROM asset_groups WHERE slug = ?");
  const ins = dbInternal.prepare(
    "INSERT INTO asset_groups (slug, label, sort_order, parent_id) VALUES (@slug, @label, @sort, @parent_id)"
  );
  const missing = RETIREMENT_COUNTRY_ASSET_GROUPS.filter((g) => idOf.get(g.slug) == null);
  if (missing.length === 0) return;
  dbInternal.transaction(() => {
    for (const g of missing) {
      const parent = g.parent ? (idOf.get(g.parent) as { id: number } | undefined) : undefined;
      if (g.parent && !parent) throw new Error(`asset groups: ${g.slug}'s parent ${g.parent} does not exist`);
      ins.run({ slug: g.slug, label: g.label, sort: g.sort, parent_id: parent?.id ?? null });
    }
  })();
}

function seedReferenceData() {
  const ins = dbInternal.prepare(
    "INSERT INTO asset_groups (slug, label, sort_order, parent_id) VALUES (@slug, @label, @sort, @parent_id)"
  );
  const idBySlug = new Map<string, number>();
  const tx = dbInternal.transaction(() => {
    for (const g of SEED_ASSET_GROUPS) {
      const parent_id = g.parent ? (idBySlug.get(g.parent) ?? null) : null;
      const r = ins.run({ slug: g.slug, label: g.label, sort: g.sort, parent_id });
      idBySlug.set(g.slug, Number(r.lastInsertRowid));
    }
  });
  tx();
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
 * has is an authoring error (the baseline is the schema as of migration 155, and no later file
 * re-adds one of its columns), not a step to skip.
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
 * that keeps changing is copied into the hook or `migrationHooks/frozen/`, not imported.
 */
const POST_MIGRATION_HOOKS: Record<string, (dbi: DatabaseType) => void> = {
  "157_depto_payments_and_mirror_merges.sql": runLegacyNoteBackfill157,
  "161_expense_consumption_columns.sql": runExpenseConsumptionBackfill161,
  "169_movements_amount_currency.sql": runMovementsAmountCurrency169,
  "178_grocery_receipt_key.sql": runGroceryReceiptKey178,
  "211_mark_input_changes.sql": runMarkInputChangeTriggers211,
  "242_movements_counter_units_delta.sql": runMarkInputChangeTriggers242,
  "243_drop_movements_ticker.sql": runMarkInputChangeTriggers243,
  "252_expense_category_rules.sql": runExpenseCategoryRuleMigration252,
  "258_loan_payments.sql": (dbi) => {
    runLoanPayments258(dbi);
    runMarkInputChangeTriggers258(dbi);
  },
  "260_valuations_any_currency.sql": runValuationsAnyCurrency260,
  "265_equity_splits.sql": runMarkInputChangeTriggers265,
  "270_cache_write_log.sql": runMarkInputChangeTriggers270,
  "303_market_kind_london.sql": runMarkInputChangeTriggers303,
  "313_market_display_series_fx_pair.sql": runMarketDisplaySeriesFxPair313,
  "305_instrument_registry.sql": runInstrumentRegistry305,
  "306_drop_market_symbols_mic.sql": runDropMarketSymbolsMic306,
  "271_account_roles.sql": runAccountRoles271,
  "299_property_loan_identity_roles.sql": runAccountRoles299,
  "272_nav_tree_roles.sql": runNavTreeRoles272,
  "273_expense_key_legacy_rewrite.sql": (dbi) => {
    runExpenseKeyLegacyRewrite273(dbi);
  },
  "275_manual_expense_merchant.sql": runManualExpenseMerchant275,
  "276_cc_statement_line_kind.sql": runCardLineKind276,
  "277_owner_identity.sql": runOwnerIdentity277,
  "279_flows.sql": (dbi) => {
    runFlowTables279(dbi);
  },
  "280_flow_refunds.sql": runFlowRefunds280,
  "281_flow_income_overrides.sql": runFlowIncomeOverrides281,
  "282_flow_big_groups.sql": runFlowBigGroups282,
  "283_flow_parts.sql": runFlowParts283,
  "284_flow_links.sql": runFlowLinksFinancing284,
  "285_flow_links_funded_deposit.sql": runFlowLinksFundedDeposit285,
  "286_flow_links_bill.sql": runFlowLinksBill286,
  "287_flow_notes.sql": runFlowNotes287,
  "288_flow_kinds_manual_purchase.sql": runFlowKindsManualPurchase288,
  "289_flow_categories.sql": runFlowCategories289,
  "290_flow_retirement.sql": runFlowRetirement290,
  "291_movement_evidence_kind.sql": runMovementEvidenceKind291,
  "292_cc_statement_canonical_fingerprint.sql": runCardStatementFingerprint292,
  "293_flow_part_kinds.sql": runFlowPartKinds293,
  "294_retire_deposit_mirrors.sql": runRetireDepositMirrors294,
  "295_flow_evidence_estimate_kind.sql": runFlowEvidenceEstimateKind295,
  "296_sii_issued_fee_receipts.sql": runSiiIssuedFeeReceipts296,
  "297_cc_facturado_payment_charges.sql": runFacturadoPaymentCharges297,
  "298_payroll_jurisdiction.sql": runPayrollJurisdiction298,
  "300_rental_places_dfl2_and_rent_income.sql": runRentalPlaces300,
  "301_us_f1040_filed.sql": runF1040Filed301,
  "302_tax_residency_periods.sql": runTaxResidency302,
  "304_option_contracts.sql": runOptionContracts304,
  "307_mortgage_payment_receipts.sql": runMortgagePaymentReceipts307,
  "308_mortgage_lender_quotes.sql": runMortgageLenderQuotes308,
  "310_flow_first_seen.sql": runFlowFirstSeen310,
  "311_card_to_card_payments.sql": runCardToCardPayments311,
  "312_currencies_fx_rates.sql": runCurrencies312,
  "314_currency_columns_reference_currencies.sql": runCurrencyReferences314,
  "315_market_tables_any_currency.sql": runMarketTablesAnyCurrency315,
  "316_expense_amount_currency.sql": runExpenseAmountCurrency316,
  "317_movement_flow_trigger_option_kinds.sql": (dbi) => {
    runMovementFlowTrigger317(dbi);
  },
  "318_cash_currency_neutral_flow_kinds.sql": runCashCurrency318,
  "319_cc_statement_line_amount_currency.sql": runStatementLineAmount319,
  "320_cc_billing_month_metrics.sql": runBillingMetrics320,
  "321_cc_card_amounts_by_currency.sql": runCardAmountsByCurrency321,
  "322_cc_traspaso_legs_by_direction.sql": runTraspasoLegs322,
  "337_investment_deposit_target_role.sql": runInvestmentDepositTarget337,
  "359_mirror_merge_amount_currency.sql": runMirrorMergeAmountCurrency359,
  "325_vendor_catalog_more_names.sql": runVendorCatalog325,
  "326_cc_bank_cupo_issuer_planted_sources.sql": runCcListingIssuer326,
  "328_cc_planted_charge_lines.sql": runPlantedChargeLines328,
  "331_vendor_catalog_cosecha_del_mar.sql": runVendorCatalog331,
  "332_cc_annulled_purchases.sql": runMarkInputChangeTriggers332,
  "333_cc_annulled_purchase_bank_credit.sql": runMarkInputChangeTriggers333,
  "334_cc_plan_prepayments.sql": runMarkInputChangeTriggers334,
  "335_vendor_catalog_parque_arauco_stores.sql": runVendorCatalog335,
  "361_broker_instruments.sql": runBrokerInstruments361,
  "365_card_refund_links.sql": runCardRefundLinks365,
  "366_card_refund_links_hold_flows.sql": runCardRefundLinksHold366,
  "367_flow_first_seen_time.sql": runFlowFirstSeenTime367,
  "368_flow_event_times.sql": runFlowEventTimes368,
  "370_cc_line_dates_padded.sql": runCardLineDates370,
  "371_evidence_listing_facts.sql": runEvidenceListingFacts371,
  "372_mirror_merge_listing_facts.sql": runMirrorMergeListingFacts372,
  "373_bank_row_facts.sql": runBankRowFacts373,
  "377_fund_unit_cert_scratch.sql": runMarkInputChangeTriggers377,
  "378_fintual_goal_navs.sql": runFintualGoalNavs378,
  "380_cc_annulled_purchases_hold_flows.sql": runAnnulledPurchasesHold380,
  "383_cartola_month_confirmed_by.sql": runCartolaMonthConfirmedBy383,
  "384_vendor_catalog_spelling_source.sql": runVendorCatalogSpelling384,
  "385_category_rule_origin.sql": runCategoryRuleOrigin385,
  "386_vendor_catalog_isapre_colmena.sql": runVendorCatalog386,
  "388_plan_keys_per_purchase.sql": runPlanKeysPerPurchase388,
  "396_cc_plan_amount_currency.sql": runPlanAmountCurrency396,
  "397_write_log_missed_columns.sql": (dbi) => {
    runWriteLogColumns397(dbi);
  },
  "398_income_regimes.sql": runIncomeRegimes398,
  "403_pending_arrivals.sql": runPendingArrivals403,
  "404_income_regime_jurisdiction.sql": runIncomeRegimeJurisdiction404,
  "405_deliveries.sql": runDeliveries405,
  "406_income_regime_short_name.sql": runIncomeRegimeShortName406,
  "408_utility_bill_next_period.sql": runUtilityBillNextPeriod408,
  "399_payroll_minimum_wage.sql": runPayrollMinimumWage399,
  "400_open_bucket_per_currency.sql": (dbi) => {
    runOpenBucketPerCurrency400(dbi);
  },
  "401_card_line_evidence_states_its_money.sql": (dbi) => {
    runMovedCardLineEvidence401(dbi);
  },
  "402_cc_bank_cupo_check_detail_streams.sql": (dbi) => {
    runCupoCheckDetailStreams402(dbi);
  },
  "363_vendor_catalog_checking_names.sql": runVendorCatalog363,
  "407_drop_cc_installment_matched_baseline.sql": runDropMatchedBaseline407,
};

/**
 * Migrations that rebuild a table referenced by ON DELETE CASCADE children. With
 * foreign_keys=ON, DROP TABLE performs an implicit DELETE whose cascade actions wipe the
 * child tables, and the pragma is a no-op inside the migration transaction — so these
 * run with foreign keys off around the transaction. The runner itself runs
 * `PRAGMA foreign_key_check` after the SQL and the hook, inside the migration's transaction, and
 * throws (rolling the migration back) when a row points at nothing (`assertNoForeignKeyViolations`).
 */
const FOREIGN_KEYS_OFF_MIGRATIONS = new Set([
  "169_movements_amount_currency.sql",
  "178_grocery_receipt_key.sql",
  "234_payment_receipt_any_currency.sql",
  "239_watchlist_composite_positions_cmf_source.sql",
  "314_currency_columns_reference_currencies.sql",
  "315_market_tables_any_currency.sql",
  "316_expense_amount_currency.sql",
  "319_cc_statement_line_amount_currency.sql",
  "321_cc_card_amounts_by_currency.sql",
  "396_cc_plan_amount_currency.sql",
  "404_income_regime_jurisdiction.sql",
]);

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
    return exec(sql);
  };
}

// Transactions are counted (`dbTransactionEpoch`): better-sqlite3 runs BEGIN / COMMIT / ROLLBACK and
// the nested SAVEPOINT / RELEASE / ROLLBACK TO through its own native statements, which no proxy
// above sees, so a memo scoped to a transaction (`dbStateMemo`) could not tell a rolled-back
// transaction from a committed one by the write count alone. The epoch moves when an outermost
// transaction begins and when it ends, and when any transaction function exits by throwing (its
// writes rolled back, to the savepoint or wholesale).
let transactionEpoch = 0;
{
  type TxFn = (...args: unknown[]) => unknown;
  const transaction = dbInternal.transaction.bind(dbInternal) as (fn: TxFn) => Database.Transaction<TxFn>;
  const wrap = (run: TxFn): TxFn =>
    function (this: unknown, ...args: unknown[]) {
      const outer = !dbInternal.inTransaction;
      if (outer) transactionEpoch += 1;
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
// The account_sync_sources backfill runs after this module, from index.ts and the demo generator
// (`ensureAccountSyncSourcesSeeded`, accountSyncSources.ts).
