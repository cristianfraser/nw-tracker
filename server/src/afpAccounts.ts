/**
 * The AFP UNO account the nightly read and the official sync write. Its import key names the fund
 * manager and the fund (`accountIdentityKeys.ts`); it is priced by that fund's display series
 * (`accounts.fund_series_key`, `afpUnoSeries.ts`). An earlier fund manager's account has a key of its own
 * (docs/history/afp-fund-accounts-plan.md).
 */
import { afpAccountImportKey } from "./accountIdentityKeys.js";
import { AFP_UNO_CUOTA_SERIES_KEY, AFP_UNO_FUND } from "./afpUnoSeries.js";
import { cuotaLedgerDisplayTicker } from "./cuotaLedgerAccounts.js";
import { db } from "./db.js";
import { createImportedAccount } from "./importedAccounts.js";
import { IngestRefusal } from "./ingestReceiver.js";

const AFP_UNO_ACCOUNT_IMPORT_KEY = afpAccountImportKey("uno", AFP_UNO_FUND);

/** The account, or null while no certificate has created it; throws when it is priced by another series. */
export function findAfpUnoAccountId(): number | null {
  const row = db.prepare(`SELECT id, fund_series_key FROM accounts WHERE import_key = ?`).get(AFP_UNO_ACCOUNT_IMPORT_KEY) as
    | { id: number; fund_series_key: string | null }
    | undefined;
  if (!row) return null;
  if (row.fund_series_key !== AFP_UNO_CUOTA_SERIES_KEY) {
    throw new Error(`AFP: account ${row.id} (${AFP_UNO_ACCOUNT_IMPORT_KEY}) has fund_series_key ${row.fund_series_key ?? "NULL"}, expected ${AFP_UNO_CUOTA_SERIES_KEY}`);
  }
  return row.id;
}

/** The account; throws when there is none. For what runs only while it exists. */
export function requireAfpUnoAccountId(): number {
  const id = findAfpUnoAccountId();
  if (id === null) throw new Error(`AFP: no account has the import key ${AFP_UNO_ACCOUNT_IMPORT_KEY}`);
  return id;
}

/**
 * The account, created when the fund's first certificates arrive. Another account on the fund's series, one
 * made by hand, would hold the same units twice: the read is refused until it is deleted.
 */
export function ensureAfpUnoAccount(): number {
  const found = findAfpUnoAccountId();
  if (found !== null) return found;
  const other = db.prepare(`SELECT id, name FROM accounts WHERE fund_series_key = ? LIMIT 1`).get(AFP_UNO_CUOTA_SERIES_KEY) as
    | { id: number; name: string }
    | undefined;
  if (other) {
    throw new IngestRefusal(
      "undeclared_account",
      `AFP: account ${other.id} «${other.name}» holds AFP UNO's fund ${AFP_UNO_FUND} without its import key (${AFP_UNO_ACCOUNT_IMPORT_KEY}): delete it and read again, the certificates create the account`
    );
  }
  return createImportedAccount({
    assetGroupSlug: "retirement_afp_afc__afp",
    name: cuotaLedgerDisplayTicker("afp", AFP_UNO_CUOTA_SERIES_KEY),
    importKey: AFP_UNO_ACCOUNT_IMPORT_KEY,
    fundSeriesKey: AFP_UNO_CUOTA_SERIES_KEY,
  });
}
