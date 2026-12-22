-- Reference lines a person added to a chart (chartReferenceLines.ts), beside the app's own
-- milestones: an amount in a currency, drawn as that level converted day by day. `surface` names
-- the chart. The write-log triggers are the hook's (migrationHooks/chartReferenceLineTriggers.ts).
CREATE TABLE chart_reference_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  surface TEXT NOT NULL CHECK (surface <> ''),
  currency TEXT NOT NULL REFERENCES currencies(code),
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer') CHECK (amount_minor > 0),
  UNIQUE (surface, currency, amount_minor)
)
