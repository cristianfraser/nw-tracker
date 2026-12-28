/**
 * Accounts an importer creates from the document that names them, so an empty database fills itself
 * from its sources with no account set up by hand.
 */
import { placeAccount } from "./accountPlacement.js";
import { db } from "./db.js";
import { assignDefaultAccountColor } from "./defaultColors.js";

type ImportedAccountSpec = {
  assetGroupSlug: string;
  name: string;
  importKey: string;
  /** The unit-value series of an account that holds a fund's units (`accounts.fund_series_key`). */
  fundSeriesKey?: string;
  /** The registered instrument an account holds units of (`accounts.equity_ticker`). */
  equityTicker?: string;
};

/**
 * Creates an account on a seeded asset group, with its colour and its place in the net-worth tree,
 * and returns its id. Call it in the document's transaction, once the importer has looked for the
 * account it already has: a second one under the same import key throws.
 */
export function createImportedAccount(spec: ImportedAccountSpec): number {
  return db.transaction(() => {
    const id = insertImportedAccount(spec);
    placeAccount(id);
    return id;
  })();
}

/** {@link createImportedAccount} for an account no bucket holds (a card): its caller puts it in its own tree. */
export function insertImportedAccount(spec: ImportedAccountSpec): number {
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(spec.assetGroupSlug) as { id: number } | undefined;
  if (!group) throw new Error(`imported account «${spec.name}»: no asset group ${spec.assetGroupSlug}`);
  const twin = db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(spec.importKey) as { id: number } | undefined;
  if (twin) throw new Error(`imported account «${spec.name}»: account ${twin.id} already has the import key ${spec.importKey}`);
  return db.transaction(() => {
    const id = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key, fund_series_key, equity_ticker) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(group.id, spec.name, spec.importKey, spec.importKey, spec.fundSeriesKey ?? null, spec.equityTicker ?? null).lastInsertRowid
    );
    assignDefaultAccountColor(db, id);
    return id;
  })();
}
