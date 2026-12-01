-- An income regime's optional short name (the form's «Nombre corto»): how the app names the employer
-- to a person (the calendar, «Próximos pagos», the flows overview, the regime list) when the legal
-- name is long. Display only: matching payroll credits and payslips by employer keeps reading
-- `employer_name`. The hook re-creates the table's write-log update trigger over the new column.
ALTER TABLE income_regimes ADD COLUMN short_name TEXT CHECK (short_name IS NULL OR length(trim(short_name)) > 0);
