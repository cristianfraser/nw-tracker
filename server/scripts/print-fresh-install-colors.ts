/**
 * Prints the colours a new install is created with, as JSON: builds the database the environment
 * names (`NW_TRACKER_TEST_DB`, a file that does not exist yet), seeds the net-worth tree as boot
 * does, and creates a few accounts through the importers' own path. `defaultColors.test.ts` runs it
 * on two scratch files and compares them; it is of no use on a database that holds anything.
 */
import { db } from "../src/db.js";
import { applyDefaultColors } from "../src/defaultColors.js";
import { createImportedAccount, insertImportedAccount } from "../src/importedAccounts.js";
import { seedNavTree } from "../src/seedNavTree.js";

if ((db.prepare(`SELECT COUNT(*) AS c FROM accounts`).get() as { c: number }).c > 0) {
  throw new Error("print-fresh-install-colors: the database already holds accounts");
}
seedNavTree();
type Coloured = { slug: string; color_rgb: string | null; default_color_rgb: string | null };
const ACCOUNTS: readonly { assetGroupSlug: string; placed: boolean }[] = [
  { assetGroupSlug: "cash_eqs__cuenta_corriente", placed: true },
  { assetGroupSlug: "cash_eqs__cuenta_vista", placed: true },
  { assetGroupSlug: "cash_eqs__dap", placed: true },
  { assetGroupSlug: "retirement_afp_afc__afp", placed: true },
  { assetGroupSlug: "retirement_afp_afc__afc", placed: true },
  { assetGroupSlug: "credit_cards__credit_card", placed: false },
  { assetGroupSlug: "credit_cards__credit_card", placed: false },
  { assetGroupSlug: "liabilities__mortgage", placed: false },
];
const accounts = ACCOUNTS.map(({ assetGroupSlug, placed }, i) => {
  const spec = { assetGroupSlug, name: `Synthetic ${i}`, importKey: `import:synthetic|n=${i}` };
  return { assetGroupSlug, id: placed ? createImportedAccount(spec) : insertImportedAccount(spec) };
}).map(({ assetGroupSlug, id }) => {
  const row = db.prepare(`SELECT color_rgb FROM accounts WHERE id = ?`).get(id) as { color_rgb: string | null };
  return { assetGroupSlug, color_rgb: row.color_rgb };
});
// As the end of an ingest run does.
const recoloured = applyDefaultColors(db);
const groups = db.prepare(`SELECT slug, color_rgb, default_color_rgb FROM portfolio_groups ORDER BY id`).all() as Coloured[];
const liabilityGroups = db.prepare(`SELECT slug, color_rgb, default_color_rgb FROM liability_groups ORDER BY id`).all() as Coloured[];
console.log(`COLORS ${JSON.stringify({ groups, liabilityGroups, accounts, recoloured, afterPass: applyDefaultColors(db) })}`);
