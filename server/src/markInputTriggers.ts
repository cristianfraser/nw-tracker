/**
 * The triggers that fill `mark_input_changes`, as the current schema has them (the schema baseline
 * carries the installed text; `triggersCurrent.test.ts` holds it to these builders, text for text).
 *
 * Mark triggers sit on every table a historical per-account mark reads (`accountMarkClpAtYmd` and
 * what it calls), so any write, from any connection, says which account's marks it can have moved
 * and from which (raw) date (`kind = 'mark'`). Each spec lists, for a row `R` (NEW on
 * insert/update, OLD on delete/update), the account(s) and the raw date to log; an UPDATE logs
 * only when one of `watch` changed, and logs both the old and the new row. Each spec carries the
 * rule that turns its rows into a trim (`rule`: how far back a change reaches), read by
 * `markInputChanges.ts` ({@link CURRENT_MARK_INPUT_SPECS}).
 *
 * Write triggers sit on every other table the app's caches read, and on the unwatched columns of the
 * mark tables: they log the table alone (`kind = 'write'`), which the cache registry turns into
 * dropping the families that read it (`cacheRegistry.ts`). The tables a write does not log are
 * machine bookkeeping ({@link UNLOGGED_TABLES}).
 *
 * A schema change that touches a logged table is a migration that installs its new triggers (its
 * hook builds them here and re-creates them in the table's trigger order,
 * `migrationHooks/tableTriggerReinstall.ts`), and the change to the spec here in the same commit.
 */

/**
 * `account`: an SQL expression for the account (ALL = every account); `when`: an extra
 * condition for the row; `from`: log one row per row of this FROM clause (account = a column
 * of it) instead of a single row.
 */
type LogTarget = { account: string; date: string; when?: string; from?: string };
/**
 * How a logged row turns into a trim (days): `backDays` — how far before the row's own date it can
 * move a mark; `recentDays` — the change re-values every day from this many days before today (a
 * snapshot table); `rateTable` — a rate row: it moves no quantity of an account whose stored
 * quantity is not a peso figure built with rates (`markSeriesStore.ts`).
 */
export type MarkInputRule = { backDays?: number; recentDays?: number; rateTable?: boolean };
type TriggerSpec = { table: string; targets: (r: string) => LogTarget[]; watch: string[]; rule?: MarkInputRule };

const ALL = "NULL";
const FULL_HISTORY = "'0000-01-01'";

/** A movement's endpoint: the date, or the whole history when it is that account's only units row
 * (the equity / crypto / cuota valuation is chosen by whether any units row exists). */
function movementTarget(r: string, col: "account_id" | "from_account_id" | "to_account_id"): LogTarget {
  const acc = `${r}.${col}`;
  return {
    account: acc,
    date: `CASE WHEN ${r}.units_delta IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM movements m2 WHERE m2.id <> ${r}.id AND m2.units_delta IS NOT NULL
          AND (m2.account_id = ${acc} OR m2.from_account_id = ${acc} OR m2.to_account_id = ${acc})
      ) THEN ${FULL_HISTORY} ELSE ${r}.occurred_on END`,
  };
}

/** The mark specs: what the database logs now, and the trim rule of each logged table. */
export const CURRENT_MARK_INPUT_SPECS: readonly TriggerSpec[] = [
  {
    table: "movements",
    targets: (r) => [
      movementTarget(r, "account_id"),
      movementTarget(r, "from_account_id"),
      movementTarget(r, "to_account_id"),
    ],
    watch: [
      "account_id", "from_account_id", "to_account_id", "amount_minor", "currency", "counter_amount_minor",
      "counter_currency", "occurred_on", "units_delta", "counter_units_delta", "flow_kind",
    ],
  },
  {
    table: "valuations",
    targets: (r) => [{ account: `${r}.account_id`, date: `${r}.as_of_date` }],
    watch: ["account_id", "as_of_date", "value", "currency", "units_snapshot"],
  },
  {
    table: "cc_statements",
    targets: (r) => [
      { account: `${r}.account_id`, date: `COALESCE(NULLIF(${r}.period_from, ''), ${r}.statement_date)` },
    ],
    watch: [
      "account_id", "statement_date", "period_from", "period_to", "pay_by", "currency",
      "monto_pagado_anterior_minor", "monto_pagado_anterior_date", "source_pdf", "saldo_anterior_minor",
      "abono_minor", "compras_cargos_minor", "deuda_total_minor", "monto_facturado_minor", "next_period_from",
      "next_period_to",
    ],
    // A statement header (pay-by, payment date, what it billed) affects its whole billing period.
    rule: { backDays: 45 },
  },
  {
    table: "cc_statement_lines",
    targets: (r) => [
      {
        account: `(SELECT account_id FROM cc_statements WHERE id = ${r}.statement_id)`,
        date: `COALESCE(NULLIF(${r}.transaction_date, ''), NULLIF(${r}.posting_date, ''),
          (SELECT statement_date FROM cc_statements WHERE id = ${r}.statement_id))`,
      },
    ],
    watch: [
      "statement_id", "transaction_date", "posting_date", "amount_minor", "currency", "installment_flag",
      "dedupe_key", "merchant",
    ],
  },
  {
    table: "cc_installment_purchases",
    targets: (r) => [{ account: `${r}.account_id`, date: `${r}.purchase_date` }],
    watch: ["account_id", "purchase_date", "total_amount_minor", "currency", "cuotas_totales", "merchant"],
  },
  {
    table: "cc_installment_payments",
    targets: (r) => [
      {
        account: `(SELECT account_id FROM cc_installment_purchases WHERE id = ${r}.purchase_id)`,
        date: `(SELECT purchase_date FROM cc_installment_purchases WHERE id = ${r}.purchase_id)`,
      },
    ],
    watch: ["purchase_id", "pay_by_date", "amount_minor", "currency"],
  },
  {
    table: "cc_traspaso_deuda_links",
    targets: (r) => [
      {
        account: `${r}.account_id`,
        date: `(SELECT s.statement_date FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
          WHERE l.id = ${r}.from_line_id)`,
      },
    ],
    watch: ["account_id", "to_line_id", "from_line_id", "to_amount_minor", "from_amount_minor"],
    rule: { backDays: 75 },
  },
  {
    table: "movement_mirror_merges",
    targets: (r) => [
      {
        account: `(SELECT from_account_id FROM movements WHERE id = ${r}.transfer_movement_id)`,
        date: `MIN(${r}.out_occurred_on, COALESCE(${r}.in_occurred_on, ${r}.out_occurred_on))`,
      },
      {
        account: `(SELECT to_account_id FROM movements WHERE id = ${r}.transfer_movement_id)`,
        date: `MIN(${r}.out_occurred_on, COALESCE(${r}.in_occurred_on, ${r}.out_occurred_on))`,
      },
    ],
    watch: ["transfer_movement_id", "out_occurred_on", "in_occurred_on"],
  },
  {
    table: "loan_payments",
    targets: (r) => [
      {
        account: `(SELECT account_id FROM movements WHERE id = ${r}.movement_id)`,
        date: `(SELECT occurred_on FROM movements WHERE id = ${r}.movement_id)`,
      },
    ],
    watch: [
      "movement_id", "leg", "cuota", "loan_currency", "balance_after_minor", "payment_currency",
      "principal_minor", "extra_principal_minor", "interest_minor",
    ],
  },
  {
    // What a loan owes beyond its stated balance, and from which cuota, moves its debt and its property's
    // net equity over their whole history (`loanSchedule.ts`).
    table: "loan_field_statements",
    targets: (r) => [{ account: `${r}.loan_account_id`, date: FULL_HISTORY }],
    watch: ["loan_account_id", "field", "source", "amount_minor", "currency", "day", "number", "choice"],
  },
  {
    // A rate row moves no day before its own: a card's dollar sub-balance on a day is valued at
    // that day's rate.
    table: "fx_daily",
    targets: (r) => [{ account: ALL, date: `${r}.date` }],
    watch: ["date", "clp_per_usd"],
    rule: { rateTable: true },
  },
  {
    table: "fx_daily_bid_ask",
    targets: (r) => [{ account: ALL, date: `${r}.date` }],
    watch: ["date", "buy_clp_per_usd", "sell_clp_per_usd"],
    rule: { rateTable: true },
  },
  {
    // The Risky Norris proxy reads the Banco Central observado published up to 7 days later.
    table: "fx_daily_bcentral",
    targets: (r) => [{ account: ALL, date: `${r}.date` }],
    watch: ["date", "clp_per_usd"],
    rule: { backDays: 7 },
  },
  {
    // A fund cuota (and the sync state it comes with) can re-value a held holiday block before it.
    table: "fund_unit_daily",
    targets: (r) => [{ account: ALL, date: `${r}.day` }],
    watch: ["series_key", "day", "unit_value", "currency", "note", "cert_scratch"],
    rule: { backDays: 10 },
  },
  {
    // A close moves the accounts that hold the ticker (crypto accounts carry BTC-USD / ETH-USD),
    // and — when the ticker is in the Risky Norris proxy basket — the proxy-valued Fintual
    // accounts, which are logged as every account. A watchlist-only ticker moves no mark.
    table: "equity_daily",
    targets: (r) => [
      { account: ALL, date: `${r}.trade_date`, when: `EXISTS (SELECT 1 FROM watchlist_composite_holdings h WHERE UPPER(h.ticker) = UPPER(${r}.ticker))` },
      {
        account: "a.id",
        date: `${r}.trade_date`,
        from: `accounts a WHERE UPPER(a.equity_ticker) = UPPER(${r}.ticker)`,
      },
    ],
    watch: ["ticker", "trade_date", "close", "currency"],
  },
  {
    table: "uf_daily",
    targets: (r) => [{ account: ALL, date: `${r}.date` }],
    watch: ["date", "clp_per_uf"],
    rule: { rateTable: true },
  },
  {
    // A split re-frames every price of its ticker before the ex-date (`equitySplits.ts`): the
    // holders' whole history.
    table: "equity_splits",
    targets: (r) => [
      {
        account: "a.id",
        date: FULL_HISTORY,
        from: `accounts a WHERE UPPER(a.equity_ticker) = UPPER(${r}.ticker)`,
      },
    ],
    watch: ["ticker", "ex_date", "numerator", "denominator"],
  },
  {
    // The proxy basket is a snapshot: it re-values every proxy-held day, which are recent.
    table: "watchlist_composite_meta",
    targets: () => [{ account: ALL, date: "NULL" }],
    watch: [
      "bucket_slug", "composition_date", "anchor_fund_unit_clp", "anchor_basket_usd", "anchor_fx_clp",
      "anchor_apv_fund_unit_clp",
    ],
    rule: { recentDays: 30 },
  },
  {
    table: "watchlist_composite_holdings",
    targets: () => [{ account: ALL, date: "NULL" }],
    watch: ["bucket_slug", "ticker", "weight"],
    rule: { recentDays: 30 },
  },
  {
    table: "accounts",
    targets: (r) => [{ account: `${r}.id`, date: FULL_HISTORY }],
    watch: ["asset_group_id", "equity_ticker", "fund_series_key", "import_key", "cash_currency"],
  },
  { table: "asset_groups", targets: () => [{ account: ALL, date: FULL_HISTORY }], watch: ["slug", "parent_id"] },
  {
    table: "portfolio_groups",
    targets: () => [{ account: ALL, date: FULL_HISTORY }],
    watch: ["slug", "kind_slug", "parent_id"],
  },
  {
    table: "market_symbols",
    targets: () => [{ account: ALL, date: FULL_HISTORY }],
    watch: ["quote_currency", "market_kind"],
  },  {
    table: "cc_owed_anchors",
    targets: (r) => [{ account: `${r}.account_id`, date: `${r}.as_of_date` }],
    watch: ["account_id", "as_of_date", "currency", "amount"],
  },
  {
    table: "cc_header_payment_legs",
    targets: (r) => [{ account: `${r}.account_id`, date: `MIN(${r}.paid_on, ${r}.statement_close_iso)` }],
    watch: ["account_id", "statement_close_iso", "currency", "paid_on", "amount_minor"],
    // A leg is header evidence of its statement: it can move the whole billing period.
    rule: { backDays: 45 },
  },
  {
    table: "cc_feed_billing_closes",
    targets: (r) => [{ account: `${r}.account_id`, date: `${r}.close_date` }],
    watch: ["account_id", "billing_month", "close_date"],
    // A close re-frames its billing month, like a statement header.
    rule: { backDays: 45 },
  },
  {
    table: "credit_card_account_config",
    targets: (r) => [{ account: `${r}.account_id`, date: FULL_HISTORY }],
    watch: ["billing_cycle_start_day", "billing_cycle_end_day", "card_last4", "nav_retired", "superseded_target_last4", "issuer"],
  },
  {
    // An option contract's terms decide its account's mark on every day — the underlying, the strike
    // and the expiry are what the intrinsic value is read from (`holdingPrices.ts`).
    table: "option_contracts",
    targets: (r) => [{ account: `${r}.account_id`, date: FULL_HISTORY }],
    watch: ["account_id", "underlying_ticker", "right", "strike", "expiry", "multiplier"],
  },
  {
    // The pairs loaded through `currencies` (EUR/USD first): a rate row moves no day before its own.
    table: "fx_rates",
    targets: (r) => [{ account: ALL, date: `${r}.date` }],
    watch: ["base", "quote", "date", "mid"],
    rule: { rateTable: true },
  },
  {
    // A card's cupo per currency re-reads the card's whole history.
    table: "credit_card_cupos",
    targets: (r) => [{ account: `${r}.account_id`, date: FULL_HISTORY }],
    watch: ["account_id", "currency", "amount_minor"],
  },
  {
    // While a pair is open the older card's days after its last bill have no value.
    table: "card_replacements",
    targets: (r) => [{ account: `${r}.older_account_id`, date: FULL_HISTORY }],
    watch: ["older_account_id", "newer_account_id", "newer_last4", "state"],
  },
  {
    // Inside a gap the card's days have no value.
    table: "card_statement_gaps",
    targets: (r) => [{ account: `${r}.account_id`, date: `${r}.from_day` }],
    watch: ["account_id", "currency", "from_day", "next_month", "known_from"],
  },
  {
    // From its closing a card owes nothing; until then, from its last bill on, its days have no value.
    table: "card_closed_marks",
    targets: (r) => [{ account: `${r}.account_id`, date: FULL_HISTORY }],
    watch: ["account_id", "closed_on", "contradicted_on"],
  },
  {
    table: "card_paid_in_full",
    targets: (r) => [{ account: `${r}.account_id`, date: FULL_HISTORY }],
    watch: ["account_id", "currency", "paid_on"],
  },
  {
    // A feed close's SALDO INICIAL per currency re-frames its billing month.
    table: "cc_feed_billing_close_amounts",
    targets: (r) => [
      {
        account: `(SELECT account_id FROM cc_feed_billing_closes WHERE id = ${r}.close_id)`,
        date: `(SELECT close_date FROM cc_feed_billing_closes WHERE id = ${r}.close_id)`,
      },
    ],
    watch: ["close_id", "currency", "amount_minor"],
    rule: { backDays: 45 },
  },
  {
    // An annulled card purchase moves its card's owed walk from the purchase day (the purchase, then
    // its annulment on `annulled_on`; `bank_credit` drops the annulment leg).
    table: "cc_annulled_purchases",
    targets: (r) => [{ account: `${r}.account_id`, date: `${r}.purchase_date` }],
    watch: ["account_id", "currency", "amount_minor", "purchase_date", "annulled_on", "bank_credit"],
  },
  {
    // A prepaid plan leaves its card's installment remainders and cuota schedule (from the plan's
    // purchase day on) and adds its payoff event on `paid_on`.
    table: "cc_plan_prepayments",
    targets: (r) => [
      {
        account: `${r}.account_id`,
        date: `COALESCE((SELECT p.purchase_date FROM cc_installment_purchases p WHERE p.id = ${r}.purchase_id), ${r}.paid_on)`,
      },
    ],
    watch: ["account_id", "purchase_id", "paid_on", "amount_minor", "currency"],
  },
  {
    // A stored billing month (its close; the open one as of today) states figures of its period.
    table: "cc_billing_month_metrics",
    targets: (r) => [{ account: `${r}.account_id`, date: `${r}.as_of_date` }],
    watch: ["account_id", "billing_month", "as_of_date", "as_of_kind", "metric", "currency", "amount"],
    rule: { backDays: 45 },
  },
];

/**
 * One INSERT per target. A target that names an account logs only when that account resolves:
 * a transfer row has no `account_id`, and a cascade-deleted child no longer finds its parent
 * (whose own trigger logs the account) — logging NULL there would mean "every account".
 */
function inserts(table: string, targets: LogTarget[]): string {
  return targets
    .map((t) => {
      if (t.from) {
        return `INSERT INTO mark_input_changes (source, account_id, raw_date)
    SELECT '${table}', ${t.account}, ${t.date} FROM ${t.from};`;
      }
      if (t.account === ALL) {
        return t.when
          ? `INSERT INTO mark_input_changes (source, account_id, raw_date) SELECT '${table}', NULL, ${t.date} WHERE ${t.when};`
          : `INSERT INTO mark_input_changes (source, account_id, raw_date) VALUES ('${table}', NULL, ${t.date});`;
      }
      return `INSERT INTO mark_input_changes (source, account_id, raw_date)
    SELECT '${table}', acc, d FROM (SELECT ${t.account} AS acc, ${t.date} AS d) WHERE acc IS NOT NULL${t.when ? ` AND (${t.when})` : ""};`;
    })
    .join("\n  ");
}

export function markInputTriggerSql(spec: TriggerSpec): string[] {
  const { table, targets, watch } = spec;
  const changed = watch.map((c) => `OLD.${c} IS NOT NEW.${c}`).join(" OR ");
  return [
    `CREATE TRIGGER mark_input_${table}_ai AFTER INSERT ON ${table} BEGIN
  ${inserts(table, targets("NEW"))}
END`,
    `CREATE TRIGGER mark_input_${table}_ad AFTER DELETE ON ${table} BEGIN
  ${inserts(table, targets("OLD"))}
END`,
    `CREATE TRIGGER mark_input_${table}_au AFTER UPDATE ON ${table} WHEN ${changed} BEGIN
  ${inserts(table, targets("OLD"))}
  ${inserts(table, targets("NEW"))}
END`,
  ];
}

/** The trim rule of a mark row's table; a table the newest specs do not watch throws. */
export function markInputRuleForSource(source: string): MarkInputRule {
  const spec = CURRENT_MARK_INPUT_SPECS.find((s) => s.table === source);
  if (!spec) throw new Error(`mark_input_changes: no trigger spec for source ${source}`);
  return spec.rule ?? {};
}

/**
 * Tables whose writes are not logged: the run, job and message logs, the usage log, the live quotes
 * (a live tick is its own event, `invalidateMarketDataAggregations`), the change log itself and
 * SQLite's own tables, the sync sources' failure streaks (scheduling bookkeeping like the run log),
 * the late documents already notified, the last run of a scheduled job, and the bank check log
 * (cupo and balance captures, snapshots and verdicts, written every hour; migration 420): read by
 * the ingest checks only — a cached payload that showed them would go stale, so one must log them
 * again first. Also the display settings (migration 422): a switch picks another cache variant
 * (`cacheKeyVariantSuffix`, cacheDependencies.ts) and drops nothing. And the printed carrier names
 * mapped to 17TRACK carriers (migration 427), read only by the shipments-to-track task. And the
 * «Últimos movimientos» order snapshots (migration 428), written by every served response and warm
 * step: logging them would drop the caches and rewarm, which records again. And the broker balance
 * reads and their verdicts (migration 431), the bank check log's broker twin, and the other
 * source-vs-app check logs (migrations 432, 433). And the unclassified broker mails notified (migration
 * 466), read only by the broker notifications apply. And the SP's official AFP valor cuota (migration
 * 464), read only by the AFP sync and its stale rule: the accounts read the display rows it derives
 * into `fund_unit_daily`, which log their own dated rows. And the SEC's issuer facts and the hand
 * corrections of them (migration 467), read only by the estate-tax meter and the catalog page, both
 * built on each request and cached nowhere: a cache that showed them must log them first. And the identity checks' last verdicts
 * (migration 468), read only by those checks, which run after a warm: logging them would warm again. And how each card statement was verified
 * (migration 481), read only by the statement import and its report: a payload that showed it must log it first. Every other table carries write triggers; a test fails on a table that is in
 * neither list.
 */
export const UNLOGGED_TABLES: readonly string[] = [
  // Why a pair converted by itself, and the link it replaced: written with the conversion, read by the settle and an undo.
  "automatic_mirror_rules", "movement_mirror_merge_links",
  // Which pension transfers and openings the matcher made and what a certificate says left: read by the matcher, the price sync and the position card's units, and written beside movements and prices, which are logged.
  "pension_manager_transfer_matches", "pension_arrival_openings", "pension_arrival_statements", "pension_account_stays",
  // The history gaps change only with a cartola month or a movement, both logged (bankHistoryGaps.ts).
  "bank_history_gaps", "bank_history_gap_movements",
  // A goal account born from a mail: written once with the account it names, in the apply that books its first movement (logged).
  "fintual_named_goals",
  // Which goal a printed name means: it moves no money, and the movements a mail then books are logged.
  "fintual_goal_names",
  // What a person said of an APV's deposit, a sale's day by its documents and the withdrawals a certificado prints: what is
  // booked from them is a movement (logged), and the pages that show them are built on each request.
  "state_bonus_answers", "fund_sales", "fund_sale_payments", "fintual_certificado_sales",
  // Which ticker a mail's company name is, and what waits for the answer: the same, and their page is built on each request.
  "broker_fund_names", "broker_fund_name_questions", "broker_fund_name_trades", "broker_dividend_names", "broker_listed_trades", "broker_listed_trade_reads",
  // What proved a position's earlier shares changes only with its holding row or a movement, both logged.
  "position_opening_evidence",
  // What a broker's split notice stated: read by the check that holds the ledger to it, by no payload. And since when one waits for earlier trades.
  "equity_split_notices", "equity_split_notices_waiting",
  // Which card a bank's contract number is of: read only while a card document is imported.
  "card_contracts",
  // Read only by the loan's bank-payments block, built on each request; what a confirmation moves (ledger rows, links, parts) is logged.
  "mortgage_prepayment_simulations", "loan_prepayment_ties",
  // A lender's readings no loan takes yet, and the prepayments the ledger cannot take yet: read only by payloads
  // built on each request (mortgageCompleteness.ts), and what an apply writes from them is logged.
  "mortgage_lender_readings", "loan_stated_prepayments",
  // Fintual's paid withdrawals as mailed: read only by a bank document's import, which logs the movements it pairs.
  "fintual_paid_withdrawals",
  // When a card's line was last listed, and a joined re-listing's undo: read only by the card imports, which log what they write.
  "card_line_last_listed", "cc_relisted_purchases", "card_listing_reads", "card_annulment_last_listed",
  // Read only while a lender's document looks for its loan.
  "loan_lender_credit_refusals",
  // Which mail a deposit's transfer stands for: written with the movement it names, in the same apply (logged).
  "broker_deposit_mail_claims", "broker_transfer_lines",
  // What a foreign statement's lines are in the ledger: written with the movements they name, in the same apply (logged).
  "foreign_account_statements", "foreign_account_statement_rows", "foreign_card_payments",
  // Who a bank row prints, and the brokers' and the unemployment fund's printed identities: read only while an import matches lines to transfers.
  "bank_row_counterparts", "broker_bank_identities", "unemployment_fund_bank_identities",
  // A person's acceptance of an unverified card statement: read by the import's report and by payloads built on each request.
  "cc_statement_acceptances",
  // Old dividends the ledger lacks: named by the tax pages, built on each request.
  "broker_dividend_gaps",
  "app_messages", "condition_facts", "bank_account_balance_checks", "bank_difference_notices", "bank_listing_reads", "card_payment_receipt_claims", "source_switches", "rate_row_sources", "broker_list_compares", "broker_mail_unclassified", "condition_answers", "condition_findings", "condition_fix_facts", "condition_fix_movements", "condition_fix_reviews", "condition_triage_attempts", "triage_fix_patterns", "bank_account_balance_snapshots", "broker_balance_reads", "broker_catalog_assets", "broker_holding_reads", "issuer_situs_overrides", "sec_issuers", "sec_tickers",
  "cc_bank_cupo_captures", "cc_bank_cupo_checks", "cc_statement_verifications", "merchant_receipt_coverage", "cc_bank_cupo_snapshots", "app_notifications", "display_settings", "flow_contribuciones_marks", "fintual_goal_reads", "fintual_goal_sightings", "fx_daily_yahoo_rejected", "identity_check_streaks", "ingest_documents", "ingest_runs",
  "dashboard_clocks", "jobs", "late_document_notifications", "reminders", "store_receipt_backlog_findings", "runtime_error_signatures", "mortgage_lender_balance_reads", "pension_fund_unit_official", "latest_movement_order_snapshot_rows", "latest_movement_order_snapshots", "live_market_quotes", "mark_input_changes", "market_symbol_fetch_errors", "scheduled_job_last_runs",
  "schema_migrations", "sqlite_sequence", "sync_log_entries", "sync_source_failure_streaks", "track17_printed_carriers", "unemployment_fund_verdicts", "usage_endpoint_hourly", "usage_page_views",
];

/** Tables with write triggers. */
export const WRITE_LOGGED_TABLES: readonly string[] = [
  "account_early_history", "accounts", "additional_card_plastics", "app_settings", "art107_instruments", "asset_groups",
  "bank_account_numbers",
  "bank_transfer_notices", "benchmarks", "broker_dj1929_files", "broker_dj1929_rows", "broker_read_coverage", "broker_unbooked_cash", "broker_withdrawal_requests", "buda_wallet_movement_kinds", "categories",
  "card_closed_marks", "card_paid_in_full", "card_replacements", "card_statement_gaps", "cc_expense_big_groups",
  "cc_expense_categories", "cc_expense_generic_unique_merchants", "cc_expense_line_categories",
  "cc_facturado_financing_links", "cc_feed_billing_closes", "cc_feed_installment_plans",
  "cc_header_payment_legs", "cc_installment_payments", "cc_installment_purchases", "cc_manual_payments",
  "cc_owed_anchors", "cc_planted_payment_lines", "cc_statement_lines", "cc_statements",
  "cc_traspaso_deuda_links", "checking_cartola_imports", "credit_card_account_config",
  "crypto_movement_kinds", "crypto_trade_details", "equity_daily", "equity_dividends", "equity_splits",
  "eur_daily", "expense_accounts", "expense_category_rules", "expense_entries", "expense_groups",
  "f22_settlements", "fintual_goals", "fintual_synthetic_retiro_transfers", "fund_unit_daily", "fx_daily", "fx_daily_bcentral",
  "fx_daily_bid_ask", "grocery_branch_merchants", "grocery_brands", "grocery_product_aliases",
  "grocery_products", "grocery_receipt_items", "grocery_receipts", "import_batches", "income_entries",
  "incoming_wire_booking_notices", "incoming_wire_bookings", "incoming_wire_notices", "instrument_issuers", "dj1929_interest_payers", "ipc_daily", "ipc_division_monthly",
  "ipc_official_monthly", "liability_group_items", "liability_groups", "loan_cuota_links", "loan_cuota_matchers", "loan_field_statements", "loan_lender_credits", "loan_payments",
  "market_display_series", "market_symbols", "merchant_document_sources", "merchant_receipt_items",
  "merchant_receipts", "merchant_subscription_notices", "movement_bank_postings", "movement_dividend_details", "movement_interest_parts",
  "movement_event_times", "movement_mirror_merges", "movement_mirror_pair_rejections",
  "movement_transfer_notices", "movements", "payment_processor_receipts", "payment_receipt_charges",
  "payroll_afp_rates", "payroll_parameters", "payroll_work_earnings", "payslip_advances", "payslip_lines",
  "pension_account_reads", "pension_contribution_periods", "pension_open_transfers", "pension_opening_movements",
  "portfolio_group_items", "portfolio_groups", "recurring_payment_patterns", "recurring_payments",
  "santander_synthetic_cc_payment_transfers", "sii_f22_filed", "sii_informed_dj",
  "term_deposit_certificates", "term_deposit_differences", "term_deposit_movements", "term_deposit_periods", "term_deposit_receipts", "transfer_counterparty_accounts", "transfer_notice_movements", "uf_daily", "unemployment_fund_provisional_fees", "unemployment_fund_reads",
  "utility_bills", "utility_service_accounts", "utm_daily", "valuations", "vendor_catalog",
  "watchlist_composite_holdings", "watchlist_composite_meta", "watchlist_composite_position_holdings",
  "watchlist_composite_positions", "account_roles", "owner_identity", "outside_parties", "flows",
  "flow_evidence", "flow_orphan_assignments", "flow_refunds", "flow_income_overrides", "flow_big_groups",
  "flow_parts", "flow_links", "flow_link_rejections", "flow_notes", "flow_categories",
  "sii_issued_fee_receipts", "cc_facturado_payment_charges", "us_f1040_returns", "us_f1040_filed_lines",
  "us_f1040_settlements", "option_contracts", "option_assignments", "tax_residency_periods",
  "mortgage_payment_receipts", "mortgage_lender_quotes", "flow_first_seen", "card_to_card_payments",
  "card_refund_links", "currencies", "fx_rates", "cc_billing_month_metrics", "credit_card_cupos",
  "cc_feed_billing_close_amounts", "cc_planted_charge_lines", "cc_annulled_purchases", "cc_plan_prepayments",
  "broker_instruments", "flow_event_times", "fintual_goal_navs", "income_regimes", "income_regime_lines",
  "pending_arrivals", "income_regime_us_elections", "purchase_orders", "shipments", "shipment_date_readings", "card_promotions", "holiday_calendars", "holidays", "person_holiday_calendars",
  "purchase_stores", "shipment_carriers", "markets", "market_sessions", "market_yahoo_zones", "chart_reference_lines",
  "position_opening_holdings",
  "cash_opening_balances", "flow_cash_withdrawals", "flow_withdrawal_answers",
  "unemployment_fund_statements", "unemployment_fund_statement_months", "unemployment_fund_statement_movements",
];

/**
 * Columns a row's own insert triggers fill right after the insert, with an UPDATE of the new row:
 * the flow a source row opens (`flow_id`, `flows/flowTriggerSpecs.ts`) and a card line's kind
 * (`cc_statement_lines_kind_ai`, when the writer leaves it NULL). That first assignment belongs to
 * the insert, which its own triggers already log (on a mark table as dated mark rows), so the
 * write log watches these columns only once they hold a value: a re-pointed flow or a re-kinded
 * line logs a write; the insert does not log an undated one, which would drop every valuation
 * cache whole on each new movement, card line or plan (`cacheRegistry.ts`, `dropForChanges`).
 * No write-log trigger built before migration 397 met these columns (270 ran before them, and no
 * later hook rebuilt these tables' update triggers from the builder).
 */
const INSERT_ASSIGNED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  movements: ["flow_id"],
  cc_statement_lines: ["kind", "flow_id"],
  cc_installment_purchases: ["flow_id"],
  expense_entries: ["flow_id"],
  income_entries: ["flow_id"],
};

/**
 * Columns a table's update trigger leaves out: bookkeeping no cached payload reads, written on a
 * schedule (the shipment tracker stamps `tracked_at` on every carrier read, hourly), so that write
 * drops no cache and makes no open tab refetch (migration 424). A card statement's import
 * fingerprint is read by the importer alone, and every line added to an open statement moves it
 * (migration 470). The day a loan's field was stated moves with every reading of its lender.
 */
const UNLOGGED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  shipments: ["tracked_at", "carrier_asked_at", "last_news_on", "tracking_window_passed_on", "looked_up_at"],
  cc_statements: ["import_fingerprint"],
  loan_field_statements: ["stated_on"],
};

/**
 * A table's write triggers: one row naming the table on every insert, delete and update that
 * changes a column (an upsert writing the same values logs nothing; {@link UNLOGGED_COLUMNS} left out). On a table with mark triggers
 * only the updates those leave out (no watched column changed) — the mark rows already name the
 * table for the rest. A column the row's insert triggers fill ({@link INSERT_ASSIGNED_COLUMNS})
 * counts once it holds a value. `columns`: the table's columns when the migration ran.
 */
export function writeLogTriggerSql(table: string, columns: readonly string[], markWatch: readonly string[] | null): string[] {
  const insert = `INSERT INTO mark_input_changes (source, account_id, raw_date, kind) VALUES ('${table}', NULL, NULL, 'write');`;
  const watched = new Set(markWatch ?? []);
  const assigned = new Set(INSERT_ASSIGNED_COLUMNS[table] ?? []);
  const unlogged = new Set(UNLOGGED_COLUMNS[table] ?? []);
  const changed = columns
    .filter((c) => !watched.has(c) && !unlogged.has(c))
    .map((c) => (assigned.has(c) ? `(OLD."${c}" IS NOT NULL AND OLD."${c}" IS NOT NEW."${c}")` : `OLD."${c}" IS NOT NEW."${c}"`))
    .join(" OR ");
  const unchanged = [...watched].map((c) => `OLD.${c} IS NEW.${c}`);
  const updateWhen = [...unchanged, changed ? `(${changed})` : "0"].join(" AND ");
  const update = `CREATE TRIGGER write_log_${table}_au AFTER UPDATE ON ${table} WHEN ${updateWhen} BEGIN\n  ${insert}\nEND`;
  if (markWatch) return [update];
  return [
    `CREATE TRIGGER write_log_${table}_ai AFTER INSERT ON ${table} BEGIN\n  ${insert}\nEND`,
    `CREATE TRIGGER write_log_${table}_ad AFTER DELETE ON ${table} BEGIN\n  ${insert}\nEND`,
    update,
  ];
}

/** Every trigger name the newest lists install (tests and the schema check). */
/** Every trigger name the newest lists install (tests and the schema check). */
export function markInputTriggerNames(): string[] {
  return CURRENT_MARK_INPUT_SPECS.flatMap((s) => ["ai", "ad", "au"].map((k) => `mark_input_${s.table}_${k}`));
}

export function writeLogTriggerNames(): string[] {
  const marked = new Set(CURRENT_MARK_INPUT_SPECS.map((s) => s.table));
  return WRITE_LOGGED_TABLES.flatMap((t) =>
    marked.has(t) ? [`write_log_${t}_au`] : ["ai", "ad", "au"].map((k) => `write_log_${t}_${k}`)
  );
}
