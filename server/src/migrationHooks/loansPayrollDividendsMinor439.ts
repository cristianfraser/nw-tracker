import type { Database as DatabaseType } from "better-sqlite3";
import type { MinorColumnSpec } from "./moneyMinorRebuild.js";
import { logMinorRebuild, MINOR_SCALES_V1, minorAmountColumnsSql, rebuildWithMinorColumns } from "./moneyMinorRebuild.js";

/**
 * Migration 439: loan payments, payslips, payslip lines and dividend details store their amounts in
 * minor units (docs/history/money-integers-plan.md §5.1, phase 4 group). A loan payment states two currencies:
 * the balance and the minimum and maximum payments in the loan's (UF, ten-thousandths), the parts in
 * the payment's (pesos). A payslip line has no currency of its own (its payslip's `liquido_currency`),
 * which a generated column cannot read: like `flow_parts` in 438 it keeps `amount_minor` only, and its
 * readers go through `PAYSLIP_LINES_SQL` (`payslipLines.ts`). The dividend's price and position stay
 * decimals (a price, a quantity).
 */
const scales = MINOR_SCALES_V1;
const money = (column: string, currency: string, opts: { notNull: boolean; checks?: readonly string[] }) =>
  minorAmountColumnsSql(column, { column: currency }, { scales, notNull: opts.notNull, checks: opts.checks });

const LOAN_SIDE = ["balance_after", "min_payment", "max_payment"] as const;
const PAYMENT_SIDE = ["principal", "extra_principal", "interest", "insurance_fire", "insurance_life", "prepayment_charge"] as const;

const TABLES: readonly { table: string; columns: readonly MinorColumnSpec[]; createSql: string }[] = [
  {
    table: "loan_payments",
    columns: [
      ...LOAN_SIDE.map((column) => ({ column, currency: { column: "loan_currency" } })),
      ...PAYMENT_SIDE.map((column) => ({ column, currency: { column: "payment_currency" } })),
    ],
    createSql: `CREATE TABLE "loan_payments__minor" (
  movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  loan_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  leg TEXT NOT NULL CHECK (leg IN ('property', 'loan')),
  origin TEXT NOT NULL CHECK (origin IN ('import', 'manual')),
  cuota TEXT NOT NULL,
  loan_currency TEXT NOT NULL REFERENCES currencies(code),
  ${LOAN_SIDE.map((c) => money(c, "loan_currency", { notNull: false })).join(",\n  ")},
  payment_currency TEXT NOT NULL REFERENCES currencies(code),
  ${PAYMENT_SIDE.filter((c) => c !== "prepayment_charge").map((c) => money(c, "payment_currency", { notNull: false })).join(",\n  ")},
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  ${money("prepayment_charge", "payment_currency", { notNull: false })}, parts_difference_reason TEXT
)`,
  },
  {
    table: "payroll_work_earnings",
    columns: [{ column: "liquido", currency: { column: "liquido_currency" } }],
    createSql: `CREATE TABLE "payroll_work_earnings__minor" (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  period_month TEXT NOT NULL,
  employer_name TEXT NOT NULL,
  employer_rut TEXT,
  pay_period_label TEXT,
  earning_type TEXT NOT NULL DEFAULT 'salary'
    CHECK (earning_type IN ('salary', 'severance')),
  base_salary_clp INTEGER,
  colacion_clp INTEGER,
  movilizacion_clp INTEGER,
  gratificacion_clp INTEGER,
  total_imponible_clp INTEGER,
  total_no_imponible_clp INTEGER,
  total_haberes_clp INTEGER,
  desc_afp_clp INTEGER,
  desc_health_clp INTEGER,
  desc_tax_clp INTEGER,
  desc_cesantia_clp INTEGER,
  desc_apv_clp INTEGER,
  desc_other_clp INTEGER,
  total_descuentos_clp INTEGER,
  ${money("liquido", "liquido_currency", { notNull: true })},
  liquido_currency TEXT NOT NULL DEFAULT 'clp' REFERENCES currencies(code),
  uf_mes REAL,
  utm_mes REAL,
  tope_previsional_uf REAL,
  tope_cesantia_uf REAL,
  source_pdf TEXT NOT NULL UNIQUE,
  parse_version TEXT,
  imported_at TEXT NOT NULL DEFAULT (datetime('now')),
  movement_id INTEGER UNIQUE REFERENCES movements(id),
  link_source TEXT CHECK (link_source IN ('auto', 'manual')),
  wire_received_on TEXT
, origin TEXT NOT NULL DEFAULT 'document' CHECK (origin IN ('document', 'rebuilt')), rebuilt_basis TEXT, pension_fund TEXT, jurisdiction TEXT NOT NULL DEFAULT 'cl' CHECK (jurisdiction IN ('cl', 'us')), pay_period TEXT NOT NULL DEFAULT 'monthly' CHECK (pay_period IN ('monthly', 'biweekly', 'semi_monthly')), pay_date TEXT CHECK (pay_date IS NULL OR pay_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'), w4_filing_status TEXT CHECK (w4_filing_status IS NULL OR w4_filing_status IN ('single', 'married_jointly')))`,
  },
  {
    table: "payslip_lines",
    columns: [
      { column: "amount", currency: { parent: { table: "payroll_work_earnings", key: "payslip_id", column: "liquido_currency" } }, legacy: false },
    ],
    createSql: `CREATE TABLE "payslip_lines__minor" (
  payslip_id INTEGER NOT NULL REFERENCES payroll_work_earnings(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  side TEXT NOT NULL CHECK (side IN ('haber', 'descuento', 'memo')),
  section TEXT CHECK (section IN ('imponible', 'no_imponible', 'legal', 'other')),
  label TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer'),
  kind TEXT CHECK (kind IN (
    'base_salary', 'gratification', 'bonus', 'allowance', 'life_insurance_benefit', 'absence',
    'vacation_pay', 'indemnity_notice', 'indemnity_years_of_service', 'indemnity_voluntary', 'contractor_fee',
    'pension', 'health', 'health_additional', 'unemployment', 'income_tax', 'voluntary_pension',
    'life_insurance', 'advance', 'social_security', 'transfer_fee',
    'wages', 'supplemental_bonus', 'rsu',
    'federal_income_tax', 'social_security_tax', 'medicare_tax', 'retirement_401k_pretax', 'retirement_401k_roth',
    'hsa', 'health_premium', 'dental_vision', 'rsu_offset',
    'employer_401k_match'
  )),
  PRIMARY KEY (payslip_id, position)
)`,
  },
  {
    table: "movement_dividend_details",
    columns: [
      { column: "gross_amount", currency: { column: "currency" } },
      { column: "withholding_amount", currency: { column: "currency" } },
    ],
    createSql: `CREATE TABLE "movement_dividend_details__minor" (
  movement_id INTEGER PRIMARY KEY REFERENCES movements(id) ON DELETE CASCADE,
  ${money("gross_amount", "currency", { notNull: true, checks: ["gross_amount_minor >= 0"] })},
  ${money("withholding_amount", "currency", { notNull: true, checks: ["withholding_amount_minor >= 0"] })},
  currency TEXT NOT NULL REFERENCES currencies(code),
  withholding_rate_pct REAL CHECK (withholding_rate_pct IS NULL OR (withholding_rate_pct >= 0 AND withholding_rate_pct <= 100)),
  withholding_jurisdiction TEXT,
  tax_residency_country TEXT,
  per_share_amount REAL CHECK (per_share_amount IS NULL OR per_share_amount >= 0),
  position_qty REAL CHECK (position_qty IS NULL OR position_qty >= 0),
  record_date TEXT,
  pay_date TEXT,
  broker_event_id TEXT,
  source TEXT NOT NULL CHECK (source IN ('racional_api', 'fintual_cartola', 'fintual_certificado', 'ibkr_statement', 'manual')),
  source_ref TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`,
  },
];

export function runLoansPayrollDividendsMinor439(dbi: DatabaseType): void {
  for (const t of TABLES) {
    const report = rebuildWithMinorColumns(dbi, { table: t.table, scales, label: "migration 439", columns: t.columns, createSql: t.createSql });
    logMinorRebuild("migration 439", report);
  }
}
