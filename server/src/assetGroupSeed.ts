import type { Database as DatabaseType } from "better-sqlite3";

/**
 * The asset groups a database is created with (written by `initSchema`, db.ts, before the
 * generated schema baseline's reference rows and triggers). Pure: no `db` import (it runs while
 * `db.ts` initializes, and the baseline generator runs it on a scratch database).
 *
 * The baseline's generated rows pin one thing about these lists: a generated asset-group row
 * (`brokerage_opciones`) carries its own id, the one after the last seeded row, while its parent is
 * looked up by slug. Changing a seed list (adding, removing or reordering a row) needs
 * `scripts/regenerate-schema-baseline.ts` re-run in the same commit, or that id collides with a
 * seeded one and every new database fails to build.
 */

type SeedAssetGroupRow = {
  slug: string;
  label: string;
  parent: string | null;
  sort: number;
};

/**
 * Asset-group reference tree, dumped from the live DB (2026-07). Fresh DBs must match
 * the modern shape (flat `cash_eqs__cuenta_corriente`-style leaves plus the legacy nested
 * groups some code still walks) — the old inline seed only knew the 2023 nested layout.
 */
const SEED_ASSET_GROUPS: SeedAssetGroupRow[] = [
    { slug: "retirement", label: "Retirement", parent: null, sort: 10 },
    { slug: "brokerage", label: "Brokerage", parent: null, sort: 20 },
    { slug: "cash_eqs", label: "Cash & equivalents", parent: null, sort: 30 },
    { slug: "real_estate", label: "Real estate", parent: null, sort: 50 },
    { slug: "liabilities", label: "Liabilities", parent: null, sort: 60 },
    { slug: "credit_cards", label: "Credit cards", parent: null, sort: 55 },
    { slug: "net_worth", label: "Net worth", parent: null, sort: 5 },
    { slug: "brokerage_acciones", label: "Acciones", parent: "brokerage", sort: 10 },
    { slug: "brokerage_mutual_funds", label: "Mutual funds", parent: "brokerage", sort: 20 },
    { slug: "brokerage_crypto", label: "Crypto", parent: "brokerage", sort: 30 },
    { slug: "retirement_afp_afc", label: "AFP + AFC", parent: "retirement", sort: 10 },
    { slug: "retirement_apv", label: "APV", parent: "retirement", sort: 20 },
    { slug: "retirement_apv_a", label: "APV A", parent: "retirement_apv", sort: 10 },
    { slug: "retirement_apv_b", label: "APV B", parent: "retirement_apv", sort: 20 },
    { slug: "cash_eqs__checking_accounts", label: "Checking accounts", parent: "cash_eqs", sort: 10 },
    { slug: "cash_eqs__cuenta_corriente", label: "Cuenta corriente", parent: "cash_eqs__checking_accounts", sort: 0 },
    { slug: "credit_cards__credit_card", label: "Credit card", parent: "credit_cards", sort: 0 },
    { slug: "liabilities__credit_card", label: "Credit card", parent: "liabilities", sort: 15 },
    { slug: "cash_eqs__cuenta_vista", label: "Cuenta vista", parent: "cash_eqs__checking_accounts", sort: 4 },
    { slug: "cash_eqs__cash_savings", label: "Cash savings", parent: "cash_eqs", sort: 20 },
    { slug: "cash_eqs__fondo_reserva", label: "Fondo reserva", parent: "cash_eqs__cash_savings", sort: 1 },
    { slug: "brokerage_mutual_funds__fintual_risky_norris", label: "Fintual RN", parent: "brokerage_mutual_funds", sort: 1 },
    { slug: "retirement_apv_a__apv", label: "APV", parent: "retirement_apv_a", sort: 1 },
    { slug: "retirement_apv_b__apv", label: "APV", parent: "retirement_apv_b", sort: 1 },
    { slug: "retirement_afp_afc__afp", label: "AFP", parent: "retirement_afp_afc", sort: 0 },
    { slug: "retirement_afp_afc__afc", label: "AFC", parent: "retirement_afp_afc", sort: 2 },
    { slug: "cash_eqs__cuenta_ahorro_vivienda", label: "Cuenta de ahorro para la vivienda \u2014 BancoEstado", parent: "cash_eqs__cash_savings", sort: 2 },
    { slug: "brokerage_crypto__bitcoin", label: "Bitcoin", parent: "brokerage_crypto", sort: 0 },
    { slug: "brokerage_crypto__eth", label: "ETH", parent: "brokerage_crypto", sort: 1 },
    { slug: "real_estate__property", label: "Property", parent: "real_estate", sort: 0 },
    { slug: "liabilities__mortgage", label: "Mortgage", parent: "liabilities", sort: 0 },
    { slug: "brokerage_acciones__spy", label: "SPY", parent: "brokerage_acciones", sort: 2 },
    { slug: "brokerage_acciones__vea", label: "VEA", parent: "brokerage_acciones", sort: 3 },
    { slug: "brokerage_acciones__oilk", label: "OILK", parent: "brokerage_acciones", sort: 5 },
    { slug: "cash_eqs__usd", label: "USD", parent: "cash_eqs__cash_savings", sort: 30 },
    { slug: "cash_eqs__cash_savings__usd", label: "USD", parent: "cash_eqs__cash_savings", sort: 31 },
    { slug: "brokerage_acciones__lin", label: "Linde", parent: "brokerage_acciones", sort: 6 },
    { slug: "brokerage_acciones__ccj", label: "CCJ", parent: "brokerage_acciones", sort: 7 },
    { slug: "brokerage_crypto__buda_clp", label: "Buda CLP", parent: "brokerage_crypto", sort: 2 },
    { slug: "brokerage_acciones__slv", label: "SLV", parent: "brokerage_acciones", sort: 8 },
    { slug: "cash_eqs__dap", label: "DAP", parent: "cash_eqs__cash_savings", sort: 32 },
];

/**
 * Retirement by country (docs/history/demo-us-chapter-plan.md, phase 3): the asset groups of the Chile and
 * US sub-buckets and the US accounts' leaves, created on every database when missing (by slug).
 * Harmless without accounts: only the portfolio groups (`ensureRetirementCountrySplit` in
 * `seedNavTree.ts`, called by the demo generator) put them in the nav tree, and only that call
 * reparents the Chilean leaves under `retirement_cl`. A leaf's suffix after `__` is the account's
 * behaviour kind: `us_401k` and `hsa` are cuota ledgers priced by a fund series, `roth_ira` holds
 * shares (`accountProfile.ts`).
 */
const RETIREMENT_COUNTRY_ASSET_GROUPS: readonly SeedAssetGroupRow[] = [
  { slug: "retirement_cl", label: "Chile", parent: "retirement", sort: 5 },
  { slug: "retirement_us", label: "US", parent: "retirement", sort: 30 },
  { slug: "retirement_us_401k", label: "401(k)", parent: "retirement_us", sort: 10 },
  { slug: "retirement_us_401k__us_401k", label: "401(k)", parent: "retirement_us_401k", sort: 0 },
  { slug: "retirement_us_roth_ira", label: "Roth IRA", parent: "retirement_us", sort: 20 },
  { slug: "retirement_us_roth_ira__roth_ira", label: "Roth IRA", parent: "retirement_us_roth_ira", sort: 0 },
  { slug: "retirement_us_hsa", label: "HSA", parent: "retirement_us", sort: 30 },
  { slug: "retirement_us_hsa__hsa", label: "HSA", parent: "retirement_us_hsa", sort: 0 },
];

/** The groups every database has: a slug that is none of them was made from an account's own name, ticker or number. */
export const SEEDED_ASSET_GROUP_SLUGS: ReadonlySet<string> = new Set([...SEED_ASSET_GROUPS, ...RETIREMENT_COUNTRY_ASSET_GROUPS].map((g) => g.slug));

export function ensureRetirementCountryAssetGroups(dbi: DatabaseType): void {
  const idOf = dbi.prepare("SELECT id FROM asset_groups WHERE slug = ?");
  const ins = dbi.prepare(
    "INSERT INTO asset_groups (slug, label, sort_order, parent_id) VALUES (@slug, @label, @sort, @parent_id)"
  );
  const missing = RETIREMENT_COUNTRY_ASSET_GROUPS.filter((g) => idOf.get(g.slug) == null);
  if (missing.length === 0) return;
  dbi.transaction(() => {
    for (const g of missing) {
      const parent = g.parent ? (idOf.get(g.parent) as { id: number } | undefined) : undefined;
      if (g.parent && !parent) throw new Error(`asset groups: ${g.slug}'s parent ${g.parent} does not exist`);
      ins.run({ slug: g.slug, label: g.label, sort: g.sort, parent_id: parent?.id ?? null });
    }
  })();
}

/** The base asset-group tree, written when the table is empty (a fresh database). */
export function seedAssetGroups(dbi: DatabaseType): void {
  const ins = dbi.prepare(
    "INSERT INTO asset_groups (slug, label, sort_order, parent_id) VALUES (@slug, @label, @sort, @parent_id)"
  );
  const idBySlug = new Map<string, number>();
  const tx = dbi.transaction(() => {
    for (const g of SEED_ASSET_GROUPS) {
      const parent_id = g.parent ? (idBySlug.get(g.parent) ?? null) : null;
      const r = ins.run({ slug: g.slug, label: g.label, sort: g.sort, parent_id });
      idBySlug.set(g.slug, Number(r.lastInsertRowid));
    }
  });
  tx();
}
