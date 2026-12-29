/**
 * The AFP fund accounts: one per fund manager and fund, whichever they are. Its import key names
 * both (`accountIdentityKeys.ts`) and that fund's display series prices it (`accounts.fund_series_key`,
 * `afpUnoSeries.ts`). A manager's documents create its accounts; nothing here lists managers or funds.
 */
import { afpAccountImportKey } from "./accountIdentityKeys.js";
import { afpDisplaySeriesKey, afpWholeHistorySeriesKey, parseAfpDisplaySeriesKey, type AfpFund } from "./afpUnoSeries.js";
import { cuotaLedgerDisplayTicker } from "./cuotaLedgerAccounts.js";
import { db } from "./db.js";
import { createImportedAccount } from "./importedAccounts.js";
import { IngestRefusal } from "./ingestReceiver.js";

/** The account of a manager's fund, or null while no certificate has created it; throws when it is priced by another series. */
export function findAfpAccountId(f: AfpFund): number | null {
  const importKey = afpAccountImportKey(f.afp, f.fund);
  const seriesKey = afpDisplaySeriesKey(f.afp, f.fund);
  const row = db.prepare(`SELECT id, fund_series_key FROM accounts WHERE import_key = ?`).get(importKey) as
    | { id: number; fund_series_key: string | null }
    | undefined;
  if (!row) return null;
  if (row.fund_series_key !== seriesKey && row.fund_series_key !== afpWholeHistorySeriesKey(f.afp, f.fund)) {
    throw new Error(`AFP: account ${row.id} (${importKey}) has fund_series_key ${row.fund_series_key ?? "NULL"}, expected ${seriesKey}`);
  }
  return row.id;
}

/**
 * The account, created when the fund's first certificates arrive. Another account on the fund's series, one
 * made by hand, would hold the same units twice: the read is refused until it is deleted.
 */
export function ensureAfpAccount(f: AfpFund): number {
  const found = findAfpAccountId(f);
  if (found !== null) return found;
  const importKey = afpAccountImportKey(f.afp, f.fund);
  const seriesKey = afpDisplaySeriesKey(f.afp, f.fund);
  const other = db.prepare(`SELECT id, name FROM accounts WHERE fund_series_key = ? LIMIT 1`).get(seriesKey) as
    | { id: number; name: string }
    | undefined;
  if (other) {
    throw new IngestRefusal(
      "undeclared_account",
      `AFP: account ${other.id} «${other.name}» holds AFP ${f.afp.toUpperCase()}'s fund ${f.fund} without its import key (${importKey}): delete it and read again, the certificates create the account`
    );
  }
  return createImportedAccount({
    assetGroupSlug: "retirement_afp_afc__afp",
    name: cuotaLedgerDisplayTicker("afp", seriesKey),
    importKey,
    fundSeriesKey: seriesKey,
  });
}

/** `seriesKey` prices the account: the fund's own series, or the account's when it holds a whole history. */
export type AfpFundAccount = AfpFund & { accountId: number; seriesKey: string };

/** Every account priced by an AFP fund's display series, imported or not, by id. */
export function listAfpFundAccounts(): AfpFundAccount[] {
  const rows = db
    .prepare(`SELECT id, fund_series_key FROM accounts WHERE fund_series_key GLOB 'afp_*_cuota_*' ORDER BY id`)
    .all() as { id: number; fund_series_key: string }[];
  return rows.map((r) => {
    const fund = parseAfpDisplaySeriesKey(r.fund_series_key);
    if (!fund) throw new Error(`AFP: account ${r.id} has fund_series_key ${r.fund_series_key}, not afp_<afp>_cuota_<fund>`);
    return { ...fund, accountId: r.id, seriesKey: r.fund_series_key };
  });
}

const stmtLedger = db.prepare(
  `SELECT COUNT(*) AS n,
          COALESCE(SUM(CASE WHEN account_id = @id THEN COALESCE(units_delta, 0)
                            WHEN from_account_id = @id THEN -ABS(COALESCE(units_delta, 0))
                            ELSE ABS(COALESCE(counter_units_delta, units_delta, 0)) END), 0) AS cuotas
     FROM movements WHERE account_id = @id OR from_account_id = @id OR to_account_id = @id`
);
const stmtLeft = db.prepare(`SELECT 1 FROM pension_open_transfers WHERE account_id = ? AND direction = 'out'`);

/**
 * The accounts whose price is still followed: all but the ones the money has left, whose series ends on
 * the day it was sold so what is in transit keeps the pesos that left (`cuotaLedgerAccounts.ts`). One
 * with no row yet is followed.
 */
export function listFollowedAfpFundAccounts(): AfpFundAccount[] {
  return listAfpFundAccounts().filter((a) => {
    const ledger = stmtLedger.get({ id: a.accountId }) as { n: number; cuotas: number };
    return (ledger.n === 0 || Math.abs(ledger.cuotas) >= 0.00005) && stmtLeft.get(a.accountId) === undefined;
  });
}
