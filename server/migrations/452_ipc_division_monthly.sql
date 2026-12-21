-- The IPC by division (docs/history/grocery-inflation-plan.md G0): one row per division and month, the
-- index level the Banco Central publishes (base 2023 = 100), dated the first of the IPC month like
-- `ipc_daily`. A division is the INE's COICOP code ('01' = alimentos y bebidas no alcohólicas), so
-- another division is rows, not a table. Written by the `sbif_ipc_food` sync; the write-log
-- triggers are added by the migration's hook (`ipcDivisionMonthly452.ts`).

CREATE TABLE ipc_division_monthly (
  division TEXT NOT NULL CHECK (division GLOB '[0-9][0-9]'),
  date TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-01'),
  ipc_index REAL NOT NULL CHECK (ipc_index > 0),
  PRIMARY KEY (division, date)
)
