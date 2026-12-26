-- A withdrawal a person said was taken in cash (`cashWithdrawals.ts`): what no bank credit is linked to was spent, so it
-- is an expense line. The hook (`migrationHooks/cashWithdrawals582.ts`) installs the table's write log.
CREATE TABLE flow_cash_withdrawals (
  flow_id INTEGER PRIMARY KEY REFERENCES flows(id) ON DELETE CASCADE
);
