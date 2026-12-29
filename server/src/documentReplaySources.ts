/** What a document replay asks a database about its sources: which it holds something of, and which are switched on. */
import type Database from "better-sqlite3";
import type { SourceId } from "nw-tracker-contracts";
import { accountKinds } from "./accountKindNames.js";

/** By its accounts. Null: the source has none of its own. */
const HOLDS: Record<SourceId, string | null> = {
  mail: null,
  // A payslip belongs to no account: any on file says that somebody's pay is read.
  buk: "SELECT 1 FROM payroll_work_earnings",
  santander: "SELECT 1 FROM bank_account_numbers WHERE issuer = 'santander' UNION ALL SELECT 1 FROM accounts WHERE import_key LIKE 'credit_card_master|santander|%'",
  lider: "SELECT 1 FROM accounts WHERE import_key LIKE 'credit_card_master|bci|%'",
  fintual: "SELECT 1 FROM account_roles WHERE role = 'fintual_goal' OR (role = 'broker_cash' AND param LIKE 'fintual|%') UNION ALL SELECT 1 FROM accounts WHERE import_key LIKE 'import:fintual|%'",
  racional: "SELECT 1 FROM account_roles WHERE role = 'broker_cash' AND param LIKE 'racional|%'",
  "afp-uno": "SELECT 1 FROM accounts WHERE import_key LIKE 'import:afp|afp=uno|%'",
  afc: "SELECT 1 FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE g.slug = 'retirement_afp_afc__afc'",
  metlife: "SELECT 1 FROM account_roles WHERE role = 'lender_pattern' AND UPPER(param) LIKE '%METLIFE%'",
  buda: "SELECT 1 FROM account_roles WHERE role = 'buda_wallet'",
};

export function sourcesOnFile(db: Database.Database): SourceId[] {
  return (Object.keys(HOLDS) as SourceId[]).filter((source) => {
    const sql = HOLDS[source];
    return sql !== null && db.prepare(`SELECT EXISTS (${sql})`).pluck().get() === 1;
  });
}

/** The switches its ingest last stated; none for a source older than its statement. */
export function sourceSwitchesOnFile(db: Database.Database): Partial<Record<SourceId, boolean>> {
  const rows = db.prepare("SELECT source, enabled FROM source_switches").all() as { source: SourceId; enabled: number }[];
  return Object.fromEntries(rows.map((r) => [r.source, r.enabled === 1]));
}

/**
 * Accounts no document of a capture makes, each a gap a replay accepts: a property and its loan are typed in,
 * and nothing reads the cards of other issuers than these, nor a cash account of another bank. The cash
 * of a broker or an exchange has a role, and the term deposits follow the checking account's documents.
 */
const WITHOUT_READER = `
  SELECT id, CASE
    WHEN id IN (SELECT account_id FROM account_roles WHERE role IN ('property', 'loan_of')) THEN 'entered_by_hand'
    WHEN import_key LIKE 'credit_card_master|%' THEN
      CASE WHEN import_key NOT LIKE 'credit_card_master|santander|%' AND import_key NOT LIKE 'credit_card_master|bci|%' THEN 'no_reader' END
    WHEN asset_group_id IN (
        WITH RECURSIVE cash (id) AS (
          SELECT id FROM asset_groups WHERE slug = 'cash_eqs'
          UNION SELECT g.id FROM asset_groups g JOIN cash c ON g.parent_id = c.id WHERE g.slug <> 'cash_eqs__dap'
        ) SELECT id FROM cash)
      AND id NOT IN (SELECT account_id FROM account_roles)
      AND id NOT IN (SELECT account_id FROM bank_account_numbers WHERE issuer = 'santander') THEN 'no_reader'
  END AS reason
  FROM accounts`;

export type AccountsWithoutReader = Partial<Record<"entered_by_hand" | "no_reader", Record<string, number>>>;

/** How many of them there are, by reason and kind of account. */
export function accountsWithoutReader(db: Database.Database): AccountsWithoutReader {
  const kinds = accountKinds(db);
  const out: AccountsWithoutReader = {};
  for (const { id, reason } of db.prepare(`SELECT id, reason FROM (${WITHOUT_READER}) WHERE reason IS NOT NULL`).all() as { id: number; reason: "entered_by_hand" | "no_reader" }[]) {
    const of = (out[reason] ??= {});
    const kind = kinds.get(id) ?? "(no kind)";
    of[kind] = (of[kind] ?? 0) + 1;
  }
  return out;
}
