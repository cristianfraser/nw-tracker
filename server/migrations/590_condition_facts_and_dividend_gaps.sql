-- What a condition is made of (`conditionFacts.ts`), for one its raiser states item by item: closed by hand, it
-- is raised again only when an item nobody acknowledged is added, and until then the Activity page lists it from
-- here (its messages are pruned). The row ends with the condition.
CREATE TABLE condition_facts (
  condition_key TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  facts_json TEXT NOT NULL,
  acknowledged_at TEXT
);

-- Old dividends a broker's document prints and the ledger lacks (`brokerDividendStatementApply.ts`): the tax pages
-- name them beside figures that miss them. The document is sent again until its dividend is booked, and that send
-- deletes the row.
CREATE TABLE broker_dividend_gaps (
  broker TEXT NOT NULL,
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  symbol TEXT NOT NULL CHECK (symbol <> ''),
  net_amount_minor INTEGER NOT NULL,
  currency TEXT NOT NULL REFERENCES currencies(code),
  PRIMARY KEY (broker, paid_on, symbol, net_amount_minor, currency)
);
