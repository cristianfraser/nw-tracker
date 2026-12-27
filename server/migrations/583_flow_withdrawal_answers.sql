-- That a person said where an outgoing movement's money went (`withdrawalAnswers.ts`), kept apart from the links that say
-- it: when a bank row takes the links away, this row tells an answer that was lost from one never given. The hook
-- (`migrationHooks/withdrawalAnswers583.ts`) installs the trigger that marks it, and the table's write log.
CREATE TABLE flow_withdrawal_answers (
  flow_id INTEGER PRIMARY KEY REFERENCES flows(id) ON DELETE CASCADE,
  -- `taken_back`: its links went and nobody was told yet. `announced`: its condition was raised, once.
  state TEXT NOT NULL DEFAULT 'stands' CHECK (state IN ('stands', 'taken_back', 'announced'))
);
INSERT INTO flow_withdrawal_answers (flow_id) SELECT flow_id FROM flow_cash_withdrawals;
