-- Income regimes per payroll jurisdiction (docs/us-income-regime-plan.md, W2): a regime is a job's
-- contract values under the payroll that pays it — Chilean (`cl`: monthly on the month's last bank
-- day, AFP, Isapre, gratificación, pesos) or US federal W-2 (`us`: biweekly from an anchor pay date,
-- the W-4 and the benefit elections in `income_regime_us_elections`, dollars). The jurisdiction is
-- the payroll's, never the person's tax residency. `base_salary` is the MONTHLY salary of a `cl`
-- regime and the ANNUAL salary of a `us` one (the stub divides it by the periods per year), and
-- `employer_rut` holds a `us` regime's EIN. Every stored regime was Chilean.
--
-- Rebuilt (a CHECK changes) with foreign keys off (`income_regime_lines` references it), and the hook
-- reinstalls the write-log triggers the drop took and adds the new table's.
CREATE TABLE income_regimes_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  jurisdiction TEXT NOT NULL CHECK (jurisdiction IN ('cl', 'us')),
  employer_name TEXT NOT NULL CHECK (length(trim(employer_name)) > 0),
  employer_rut TEXT,
  starts_on TEXT NOT NULL CHECK (starts_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  ends_on TEXT CHECK (ends_on IS NULL OR (ends_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND ends_on >= starts_on)),
  pay_period TEXT NOT NULL CHECK (pay_period IN ('monthly', 'biweekly')),
  pay_day_rule TEXT NOT NULL CHECK (pay_day_rule IN ('last_business_day', 'anchor')),
  pay_anchor_date TEXT CHECK (pay_anchor_date IS NULL OR pay_anchor_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  contract_type TEXT CHECK (contract_type IS NULL OR contract_type IN ('indefinite', 'fixed_term')),
  base_salary REAL NOT NULL CHECK (base_salary > 0),
  currency TEXT NOT NULL REFERENCES currencies(code),
  gratification TEXT CHECK (gratification IS NULL OR gratification IN ('legal', 'none')),
  pension_fund TEXT,
  health_plan_amount REAL CHECK (health_plan_amount IS NULL OR health_plan_amount > 0),
  health_plan_currency TEXT REFERENCES currencies(code),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK ((health_plan_amount IS NULL) = (health_plan_currency IS NULL)),
  CHECK (
    (jurisdiction = 'cl' AND pay_period = 'monthly' AND pay_day_rule = 'last_business_day' AND pay_anchor_date IS NULL
      AND contract_type IS NOT NULL AND gratification IS NOT NULL AND pension_fund IS NOT NULL)
    OR (jurisdiction = 'us' AND pay_period = 'biweekly' AND pay_day_rule = 'anchor' AND pay_anchor_date IS NOT NULL
      AND pay_anchor_date >= starts_on AND (ends_on IS NULL OR pay_anchor_date <= ends_on)
      AND contract_type IS NULL AND gratification IS NULL AND pension_fund IS NULL AND health_plan_amount IS NULL
      AND employer_rut IS NOT NULL)
  )
);

INSERT INTO income_regimes_new (id, jurisdiction, employer_name, employer_rut, starts_on, ends_on, pay_period, pay_day_rule, pay_anchor_date,
  contract_type, base_salary, currency, gratification, pension_fund, health_plan_amount, health_plan_currency, created_at)
SELECT id, 'cl', employer_name, employer_rut, starts_on, ends_on, pay_period, pay_day_rule, NULL,
  contract_type, base_salary, currency, gratification, pension_fund, health_plan_amount, health_plan_currency, created_at
FROM income_regimes;

DROP TABLE income_regimes;

ALTER TABLE income_regimes_new RENAME TO income_regimes;

-- A `us` regime's W-4 and benefit elections, one row per regime (the store writes it with the
-- regime and refuses a `us` regime without one). Rates are fractions of gross pay, the cafeteria
-- amounts per pay period in the regime's currency.
CREATE TABLE income_regime_us_elections (
  regime_id INTEGER PRIMARY KEY REFERENCES income_regimes(id) ON DELETE CASCADE,
  w4_filing_status TEXT NOT NULL CHECK (w4_filing_status IN ('single', 'married_jointly')),
  retirement_401k_rate REAL NOT NULL CHECK (retirement_401k_rate >= 0 AND retirement_401k_rate <= 1),
  employer_match_rate REAL NOT NULL CHECK (employer_match_rate >= 0 AND employer_match_rate <= 1),
  medical REAL NOT NULL CHECK (medical >= 0),
  dental_vision REAL NOT NULL CHECK (dental_vision >= 0),
  hsa REAL NOT NULL CHECK (hsa >= 0)
);
