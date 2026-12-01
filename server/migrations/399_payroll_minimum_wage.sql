-- The payroll month's minimum wage for dependent workers, read from Previred's «Indicadores
-- Previsionales» («Rentas Mínimas Imponibles → Trab. Dependientes e Independientes», pesos): the
-- minimum wage changes inside a year, so the legal gratification's cap of a simulated payslip reads
-- the month's own figure. Null on months stored before this column until they are read again (every
-- import:previred-indicators run re-sends every staged month). The hook re-creates the table's
-- write-log update trigger over the new column.
ALTER TABLE payroll_parameters ADD COLUMN minimum_wage INTEGER CHECK (minimum_wage IS NULL OR minimum_wage > 0);
