-- What the two bank checks (card cupo, deposit-account balance) hold per account and currency to
-- notify quietly (bankDifferenceNotices.ts): the difference that stands, since when and when last
-- read, and the one last notified. A difference is app minus bank, in the currency's coins. NULL: none.
CREATE TABLE bank_difference_notices (
  family TEXT NOT NULL CHECK (family IN ('cupo', 'balance')),
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  currency TEXT NOT NULL REFERENCES currencies(code),
  standing_diff_minor INTEGER,
  told_diff_minor INTEGER,
  differs_since TEXT,
  last_seen_at TEXT,
  told_on TEXT CHECK (told_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  PRIMARY KEY (family, account_id, currency),
  CHECK ((standing_diff_minor IS NULL) = (differs_since IS NULL) AND (standing_diff_minor IS NULL) = (last_seen_at IS NULL))
);

-- The conditions already open were notified: without their rows the first check would notify them again.
INSERT INTO bank_difference_notices (family, account_id, currency, standing_diff_minor, told_diff_minor, differs_since, last_seen_at, told_on)
SELECT o.family, o.account_id, o.currency, o.diff_minor, o.diff_minor, o.differs_since, o.last_seen_at, o.told_on
FROM (
  SELECT g.family, g.account_id, g.currency, g.differs_since, g.last_seen_at, g.told_on,
         CAST(ROUND(
           CASE g.family
             WHEN 'cupo' THEN (
               SELECT k.diff FROM cc_bank_cupo_snapshots s
               JOIN cc_bank_cupo_captures p ON p.id = s.capture_id
               JOIN cc_bank_cupo_checks k ON k.snapshot_id = s.id AND k.status = 'mismatch'
               WHERE s.account_id = g.account_id AND s.currency = g.currency
               ORDER BY p.observed_at DESC, s.id DESC LIMIT 1)
             ELSE (
               SELECT k.diff FROM bank_account_balance_snapshots s
               JOIN bank_account_balance_checks k ON k.snapshot_id = s.id AND k.status = 'mismatch'
               WHERE s.account_id = g.account_id AND s.currency = g.currency
               ORDER BY s.observed_at DESC, s.id DESC LIMIT 1)
           END
           * CASE c.minor_digits WHEN 0 THEN 1 WHEN 1 THEN 10 WHEN 2 THEN 100 WHEN 3 THEN 1000 WHEN 4 THEN 10000 END
         ) AS INTEGER) AS diff_minor
  FROM (
    SELECT CASE WHEN m.condition_key LIKE 'bank-cupo:%' THEN 'cupo' ELSE 'balance' END AS family,
           a.id AS account_id, c2.code AS currency,
           strftime('%Y-%m-%dT%H:%M:%fZ', MIN(m.created_at)) AS differs_since,
           strftime('%Y-%m-%dT%H:%M:%fZ', MAX(m.created_at)) AS last_seen_at, date(MAX(m.created_at), '-3 hours') AS told_on
    FROM app_messages m
    JOIN accounts a ON 1
    JOIN currencies c2 ON m.condition_key IN ('bank-cupo:' || a.id || ':' || c2.code, 'bank-balance:' || a.id || ':' || c2.code)
    WHERE m.kind = 'notification' AND m.resolved_at IS NULL
    GROUP BY 1, 2, 3
  ) g
  JOIN currencies c ON c.code = g.currency
) o
WHERE o.diff_minor IS NOT NULL;
