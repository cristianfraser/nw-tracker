-- A payslip of any employer: the kinds a person gives a line the label table does not know, and how the payslip entered.
CREATE TABLE payslip_lines_616 (
  payslip_id INTEGER NOT NULL REFERENCES payroll_work_earnings(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  side TEXT NOT NULL CHECK (side IN ('haber', 'descuento', 'memo')),
  section TEXT CHECK (section IN ('imponible', 'no_imponible', 'legal', 'other')),
  label TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer'),
  kind TEXT CHECK (kind IN (
    'base_salary', 'gratification', 'bonus', 'allowance', 'life_insurance_benefit', 'absence',
    'vacation_pay', 'indemnity_notice', 'indemnity_years_of_service', 'indemnity_voluntary', 'contractor_fee',
    'other_taxable', 'other_non_taxable',
    'pension', 'health', 'health_additional', 'unemployment', 'income_tax', 'voluntary_pension',
    'life_insurance', 'advance', 'social_security', 'transfer_fee', 'other_legal', 'other_deduction',
    'wages', 'supplemental_bonus', 'rsu',
    'federal_income_tax', 'social_security_tax', 'medicare_tax', 'retirement_401k_pretax', 'retirement_401k_roth',
    'hsa', 'health_premium', 'dental_vision', 'rsu_offset',
    'employer_401k_match'
  )),
  PRIMARY KEY (payslip_id, position)
);
INSERT INTO payslip_lines_616 (payslip_id, position, side, section, label, amount_minor, kind)
SELECT payslip_id, position, side, section, label, amount_minor, kind FROM payslip_lines;
DROP TABLE payslip_lines;
ALTER TABLE payslip_lines_616 RENAME TO payslip_lines;

-- `read`: as its document says; `confirmed`: a person checked or corrected what was read; `typed`: written by hand, no PDF.
ALTER TABLE payroll_work_earnings ADD COLUMN entry TEXT NOT NULL DEFAULT 'read' CHECK (entry IN ('read', 'confirmed', 'typed'));
-- The totals the payslip does not print and its lines give (`taxable_base,total_earnings`): NULL when it prints them all.
ALTER TABLE payroll_work_earnings ADD COLUMN computed_totals TEXT;
-- Fonasa or the Isapre, as the payslip names it.
ALTER TABLE payroll_work_earnings ADD COLUMN health_provider TEXT;

-- The hook (`migrationHooks/payslipsAnyEmployer616.ts`) installs the write triggers of both tables again.
