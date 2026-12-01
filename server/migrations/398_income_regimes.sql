-- Declared income regimes: a salaried job's contract values, from which the month in progress'
-- payslip is simulated (`simulatedPayslip.ts`) and shown as expected income until the real salary
-- arrives (`incomeProjection.ts`). Edited by hand from the income page (`incomeRegimes.ts`).
-- Money is an amount in its currency (`currencies`): the simulation itself supports only pesos
-- (refused by the store otherwise), and an Isapre plan is priced in UF (the `uf` currency row) or
-- pesos; a null plan is the legal 7 % only. The hook adds the write-log triggers of both tables.
CREATE TABLE IF NOT EXISTS income_regimes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employer_name TEXT NOT NULL CHECK (length(trim(employer_name)) > 0),
  employer_rut TEXT,
  starts_on TEXT NOT NULL CHECK (starts_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  ends_on TEXT CHECK (ends_on IS NULL OR (ends_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND ends_on >= starts_on)),
  pay_period TEXT NOT NULL CHECK (pay_period = 'monthly'),
  pay_day_rule TEXT NOT NULL CHECK (pay_day_rule = 'last_business_day'),
  contract_type TEXT NOT NULL CHECK (contract_type IN ('indefinite', 'fixed_term')),
  base_salary REAL NOT NULL CHECK (base_salary > 0),
  currency TEXT NOT NULL REFERENCES currencies(code),
  gratification TEXT NOT NULL CHECK (gratification IN ('legal', 'none')),
  pension_fund TEXT NOT NULL,
  health_plan_amount REAL CHECK (health_plan_amount IS NULL OR health_plan_amount > 0),
  health_plan_currency TEXT REFERENCES currencies(code),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK ((health_plan_amount IS NULL) = (health_plan_currency IS NULL))
);

-- A regime's extra payslip lines beyond the ones the law computes: allowances and bonuses (haberes,
-- taxable or not) and voluntary deductions (an APV, a life insurance). Replaced whole on edit.
CREATE TABLE IF NOT EXISTS income_regime_lines (
  regime_id INTEGER NOT NULL REFERENCES income_regimes(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  side TEXT NOT NULL CHECK (side IN ('haber', 'descuento')),
  kind TEXT NOT NULL CHECK (
    (side = 'haber' AND kind IN ('bonus', 'allowance', 'life_insurance_benefit'))
    OR (side = 'descuento' AND kind IN ('voluntary_pension', 'life_insurance'))
  ),
  taxable INTEGER CHECK ((side = 'haber' AND taxable IN (0, 1)) OR (side = 'descuento' AND taxable IS NULL)),
  label TEXT NOT NULL CHECK (length(trim(label)) > 0),
  amount REAL NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL REFERENCES currencies(code),
  PRIMARY KEY (regime_id, position)
);
