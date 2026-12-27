/**
 * What a database holds, as counts by kind: how two document replays, or a replay and the
 * installation its documents came from, are compared (`scripts/document-replay-summary.ts`,
 * ingest's `documentReplay/`). It carries no name, amount, date, ticker or subject, so it can be
 * kept and sent.
 */
import crypto from "node:crypto";
import type Database from "better-sqlite3";
import { triageFamilyOf } from "nw-tracker-contracts/requests/conditionFindings";
import { SEEDED_ASSET_GROUP_SLUGS } from "./assetGroupSeed.js";
import { countAllTables, DEMO_MARKET_TABLES } from "./demoData/demoMarketArtifact.js";
import type { OwnMoneyPairing } from "./ownMoneyPairing.js";

/**
 * Tables that follow the runs, the clock or the public sources and not the documents: a second run
 * over the same documents adds to them, and two installations differ in them.
 */
const NOT_FROM_DOCUMENTS: ReadonlySet<string> = new Set([
  "app_messages", "condition_facts", "import_batches", "ingest_documents", "ingest_runs", "jobs", "schema_migrations", "mark_input_changes", "scheduled_job_last_runs", "source_switches",
  "usage_endpoint_hourly", "usage_visits", "dashboard_clocks", "identity_check_streaks", "runtime_error_signatures", "latest_movement_order_snapshots", "latest_movement_order_snapshot_rows",
  "live_market_quotes", "market_symbols", "market_yahoo_zones", "fx_daily_yahoo_rejected", "rate_row_sources", "watchlist_composite_positions", "watchlist_composite_position_holdings",
  // One row each time a site's figure is compared with the ledger, and every poll of a replay sends the kept ones again.
  "broker_balance_reads", "broker_holding_reads", "broker_list_compares", "pension_account_reads", "unemployment_fund_reads", "unemployment_fund_verdicts", "mortgage_lender_balance_reads",
  ...DEMO_MARKET_TABLES, "equity_splits", "fx_daily_bid_ask", "holidays", "holiday_calendars", "market_sessions",
]);

export type DocumentReplaySummary = {
  accounts: Record<string, number>;
  /** A transfer counts once for each of its two accounts. */
  movements_by_account_kind: Record<string, number>;
  movements_by_flow_kind: Record<string, number>;
  flows_by_kind: Record<string, number>;
  flow_evidence_by_source: Record<string, number>;
  flow_links_by_kind: Record<string, number>;
  /** The owner's own money between two accounts, by family: paired, waiting for a person, or alone. */
  own_money_pairing: OwnMoneyPairing;
  statements: Record<string, number>;
  /** Open «Needs attention» conditions by family. */
  open_conditions: Record<string, number>;
  /** Jobs not finished: queued or running. */
  open_jobs: number;
  tables: Record<string, number>;
};

/**
 * What an account is: the nearest group every database has. A group below it is named after the
 * account (its name, ticker or last digits), and a brokerage's leaf says what the person owns.
 */
export function accountKinds(db: Database.Database): Map<number, string> {
  const groups = new Map((db.prepare("SELECT id, slug, parent_id FROM asset_groups").all() as { id: number; slug: string; parent_id: number | null }[]).map((g) => [g.id, g]));
  const kindOf = (groupId: number): string => {
    for (let g = groups.get(groupId); g !== undefined; g = g.parent_id === null ? undefined : groups.get(g.parent_id)) {
      if (SEEDED_ASSET_GROUP_SLUGS.has(g.slug) && !/^brokerage_.*__/.test(g.slug)) return g.slug;
    }
    return "(other)";
  };
  return new Map((db.prepare("SELECT id, asset_group_id FROM accounts").all() as { id: number; asset_group_id: number }[]).map((a) => [a.id, kindOf(a.asset_group_id)]));
}

/** A condition's family, and for the two families the ingest names its own checks in, the check: never the subject. */
export function conditionFamilyLabel(key: string): string {
  if (key.startsWith("ingest-unit:")) return key;
  if (key.startsWith("ingest-notice:")) return key.split(":").slice(0, 2).join(":");
  return triageFamilyOf(key) ?? key.split(":")[0]!;
}

function tally(labels: Iterable<string>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const l of labels) out[l] = (out[l] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

function grouped(db: Database.Database, sql: string): Record<string, number> {
  const rows = db.prepare(sql).all() as { label: string | null; n: number }[];
  return Object.fromEntries(rows.map((r) => [r.label ?? "(none)", r.n]));
}

function documentTables(db: Database.Database): string[] {
  return [...countAllTables(db).keys()].filter((t) => !NOT_FROM_DOCUMENTS.has(t));
}

/** `pairing`: `ownMoneyPairing`'s, which reads the app's own database and so is counted apart (`scripts/document-replay-summary.ts`). */
export function documentReplaySummary(db: Database.Database, pairing: OwnMoneyPairing): DocumentReplaySummary {
  const kinds = accountKinds(db);
  const legs = db
    .prepare(
      `SELECT account_id AS id FROM movements WHERE account_id IS NOT NULL
       UNION ALL SELECT from_account_id FROM movements WHERE from_account_id IS NOT NULL
       UNION ALL SELECT to_account_id FROM movements WHERE to_account_id IS NOT NULL`
    )
    .all() as { id: number }[];
  const open = db.prepare("SELECT condition_key AS key FROM app_messages WHERE condition_key IS NOT NULL AND resolved_at IS NULL").all() as { key: string }[];
  const counts = countAllTables(db);
  return {
    accounts: tally(kinds.values()),
    movements_by_account_kind: tally(legs.map((l) => kinds.get(l.id) ?? "(no account)")),
    movements_by_flow_kind: grouped(db, "SELECT flow_kind AS label, COUNT(*) AS n FROM movements GROUP BY 1 ORDER BY 1"),
    flows_by_kind: grouped(db, "SELECT kind AS label, COUNT(*) AS n FROM flows WHERE retired_on IS NULL GROUP BY 1 ORDER BY 1"),
    flow_evidence_by_source: grouped(db, "SELECT source_kind AS label, COUNT(*) AS n FROM flow_evidence GROUP BY 1 ORDER BY 1"),
    flow_links_by_kind: grouped(db, "SELECT kind AS label, COUNT(*) AS n FROM flow_links GROUP BY 1 ORDER BY 1"),
    own_money_pairing: pairing,
    statements: grouped(db, "SELECT 'card ' || currency AS label, COUNT(*) AS n FROM cc_statements GROUP BY 1 ORDER BY 1"),
    open_conditions: tally(open.map((o) => conditionFamilyLabel(o.key))),
    open_jobs: (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued', 'running')").get() as { n: number }).n,
    tables: Object.fromEntries(documentTables(db).flatMap((t) => (counts.get(t)! > 0 ? [[t, counts.get(t)!]] : []))),
  };
}

/**
 * A digest per document table, whatever the order of its rows; the instants a row was written or
 * checked at are left out. Compared inside one replay only (`--twice`, «did this pass change
 * anything»), never kept: a digest of a small table could be guessed back.
 */
export function documentTableDigests(db: Database.Database): Record<string, string> {
  const out: Record<string, string> = {};
  for (const table of documentTables(db)) {
    const columns = (db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name).filter((c) => !c.endsWith("_at"));
    if (columns.length === 0) continue;
    const rows = db.prepare(`SELECT ${columns.map((c) => `"${c}"`).join(", ")} FROM "${table}"`).raw().all() as unknown[][];
    const hash = crypto.createHash("sha256");
    for (const r of rows.map((row) => JSON.stringify(row)).sort()) hash.update(r).update("\n");
    out[table] = `${rows.length}:${hash.digest("hex")}`;
  }
  return out;
}
