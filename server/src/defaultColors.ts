/**
 * The colour a group or an account is created with: stored in `color_rgb` by the code that creates
 * the row, and a choice like any other from then on. The default palette
 * (`nw-tracker-contracts/defaultPalette`) colours the groups and says which group an account takes
 * its hue from.
 *
 * - A group with a palette entry takes it; any other takes a shade of its nearest ancestor's, the
 *   first one no other group has. A node under no entry (a page) gets none.
 * - An account takes a shade of its bucket: the group of the palette entry nearest its asset group.
 *   The base is that group's stored colour, the palette entry when it has none (NULL: the group
 *   follows its largest member, so it names no hue). The bucket's own colour first, then its shades
 *   in order, passing over any a sibling already has or comes too close to.
 *
 * No `db` import: a migration hook runs this on the connection it is given.
 */
import type { Database as DatabaseType } from "better-sqlite3";
import { DEFAULT_PALETTE_RGB, defaultPaletteFamilyRgb, defaultPaletteFamilySlug, paletteShadeRgb } from "nw-tracker-contracts/defaultPalette";

/** The colour accounts were created with before the palette; a row left without one still reads as it. */
export function prettyRgbTripletForAccountId(accountId: number): string {
  return `${72 + ((accountId * 73) % 156)},${72 + ((accountId * 47) % 156)},${72 + ((accountId * 91) % 156)}`;
}

type TreeRow = { id: number; slug: string; parent_id: number | null };

/** A node's slug and its ancestors', nearest first. */
function slugChain(byId: ReadonlyMap<number, TreeRow>, id: number | null): string[] {
  const chain: string[] = [];
  const seen = new Set<number>();
  for (let row = id == null ? undefined : byId.get(id); row && !seen.has(row.id); row = row.parent_id == null ? undefined : byId.get(row.parent_id)) {
    seen.add(row.id);
    chain.push(row.slug);
  }
  return chain;
}

function treeById(dbi: DatabaseType, table: "asset_groups" | "portfolio_groups"): Map<number, TreeRow> {
  const rows = dbi.prepare(`SELECT id, slug, parent_id FROM ${table}`).all() as TreeRow[];
  return new Map(rows.map((r) => [r.id, r]));
}

/** The first shade of `base`, from `from` on, that `taken` does not hold. */
function firstFreeShade(base: string, from: number, taken: ReadonlySet<string>): string {
  for (let n = from; n < from + 256; n++) {
    const shade = paletteShadeRgb(base, n);
    if (!taken.has(shade)) return shade;
  }
  throw new Error(`default colours: no free shade of ${base}`);
}

/** The palette entry a portfolio group's place stands under (its own or an ancestor's), or null. */
export function portfolioGroupFamilyRgb(dbi: DatabaseType, groupId: number): string | null {
  return defaultPaletteFamilyRgb(slugChain(treeById(dbi, "portfolio_groups"), groupId));
}

/**
 * The colour of a portfolio group about to be created under `parentId`, or null for a node under
 * no palette entry.
 */
export function defaultPortfolioGroupColorRgb(dbi: DatabaseType, slug: string, parentId: number | null): string | null {
  const own = defaultPaletteFamilyRgb([slug]);
  if (own) return own;
  const base = defaultPaletteFamilyRgb(slugChain(treeById(dbi, "portfolio_groups"), parentId));
  if (!base) return null;
  const taken = new Set(
    (dbi.prepare(`SELECT color_rgb FROM portfolio_groups WHERE color_rgb IS NOT NULL AND slug <> ?`).all(slug) as { color_rgb: string }[]).map(
      (r) => r.color_rgb
    )
  );
  return firstFreeShade(base, 1, taken);
}

type AccountRow = { id: number; asset_group_id: number; color_rgb: string | null };

/** The cards and loans are coloured as Pasivos groups (`liability_groups`), under other slugs. */
const LIABILITY_GROUP_OF_PALETTE_SLUG: Readonly<Record<string, string>> = {
  credit_cards: "liabilities_credit_card",
  liabilities__credit_card: "liabilities_credit_card",
  liabilities__mortgage: "liabilities_mortgage",
};

/** The group an account takes its hue from, and the palette's colour for it. */
function accountBucket(assetGroups: ReadonlyMap<number, TreeRow>, assetGroupId: number) {
  const slug = defaultPaletteFamilySlug(slugChain(assetGroups, assetGroupId));
  const paletteRgb = slug === null ? undefined : DEFAULT_PALETTE_RGB[slug];
  if (slug === null || paletteRgb === undefined) return null;
  const liabilityGroup = LIABILITY_GROUP_OF_PALETTE_SLUG[slug];
  return {
    table: liabilityGroup === undefined ? ("portfolio_groups" as const) : ("liability_groups" as const),
    slug: liabilityGroup ?? slug,
    paletteRgb,
  };
}

/** Siblings nearer than this (RGB distance) are not told apart on a chart. */
const MIN_SIBLING_DISTANCE = 12;
/** How far down the shade sequence a free one is looked for. */
const SHADE_SEARCH_LIMIT = 96;

function rgbDistance(a: string, b: string): number {
  const other = b.split(",").map(Number);
  return Math.hypot(...a.split(",").map((v, i) => Number(v) - (other[i] ?? 0)));
}

/**
 * The first shade of `base` that stands apart from every sibling's colour. A crowded bucket settles
 * for one nobody has exactly, then repeats: an account is never refused over its colour.
 */
function accountShade(base: string, siblings: readonly string[]): string {
  const shades = Array.from({ length: SHADE_SEARCH_LIMIT }, (_, n) => paletteShadeRgb(base, n));
  return (
    shades.find((shade) => siblings.every((other) => rgbDistance(shade, other) > MIN_SIBLING_DISTANCE)) ??
    shades.find((shade) => !siblings.includes(shade)) ??
    paletteShadeRgb(base, siblings.length % SHADE_SEARCH_LIMIT)
  );
}

function accountColorIn(
  dbi: DatabaseType,
  assetGroups: ReadonlyMap<number, TreeRow>,
  accounts: readonly AccountRow[],
  account: AccountRow
): string | null {
  const bucket = accountBucket(assetGroups, account.asset_group_id);
  if (!bucket) return null;
  const stored = dbi.prepare(`SELECT color_rgb FROM ${bucket.table} WHERE slug = ?`).get(bucket.slug) as
    | { color_rgb: string | null }
    | undefined;
  const siblings: string[] = [];
  for (const other of accounts) {
    if (other.id === account.id || other.color_rgb == null) continue;
    if (accountBucket(assetGroups, other.asset_group_id)?.slug === bucket.slug) siblings.push(other.color_rgb);
  }
  return accountShade(stored?.color_rgb ?? bucket.paletteRgb, siblings);
}

/** Stores a new account's colour and returns it. Throws for an account on a tree the palette does not cover. */
export function assignDefaultAccountColor(dbi: DatabaseType, accountId: number): string {
  const accounts = dbi.prepare(`SELECT id, asset_group_id, color_rgb FROM accounts`).all() as AccountRow[];
  const account = accounts.find((a) => a.id === accountId);
  if (!account) throw new Error(`default colours: no account ${accountId}`);
  const assetGroups = treeById(dbi, "asset_groups");
  const color = accountColorIn(dbi, assetGroups, accounts, account);
  if (!color) {
    throw new Error(
      `default colours: account ${accountId} sits under no asset group of the default palette (${slugChain(assetGroups, account.asset_group_id).join(" < ")})`
    );
  }
  dbi.prepare(`UPDATE accounts SET color_rgb = ? WHERE id = ?`).run(color, accountId);
  return color;
}

/** The groups whose stored colour says somebody has coloured this install. */
const NET_WORTH_ROOT_SLUGS = ["net_worth", "cash_eqs", "liabilities", "real_estate", "inversiones", "brokerage", "retirement"] as const;

/**
 * Migration 479: an install built before the palette, on which nobody chose a colour, takes the
 * defaults a new one is created with. «Nobody chose» is stored state: none of the net-worth roots
 * has a colour (they were created with none, and a person's first choice is one of them). On such
 * a database every group without a colour gets its default, and every account still on its
 * generated colour (or on none) gets its bucket's shade, in creation order. A database with a
 * coloured root is left exactly as it is.
 */
export function applyDefaultColorsToUncolouredInstall(dbi: DatabaseType): void {
  const marks = NET_WORTH_ROOT_SLUGS.map(() => "?").join(",");
  const coloured = dbi
    .prepare(`SELECT 1 FROM portfolio_groups WHERE slug IN (${marks}) AND color_rgb IS NOT NULL LIMIT 1`)
    .get(...NET_WORTH_ROOT_SLUGS);
  if (coloured) return;

  const setGroup = dbi.prepare(`UPDATE portfolio_groups SET color_rgb = ? WHERE id = ?`);
  const groups = dbi.prepare(`SELECT id, slug, parent_id FROM portfolio_groups WHERE color_rgb IS NULL ORDER BY id`).all() as TreeRow[];
  for (const g of groups) {
    const color = defaultPortfolioGroupColorRgb(dbi, g.slug, g.parent_id);
    if (color) setGroup.run(color, g.id);
  }

  const setLiabilityGroup = dbi.prepare(`UPDATE liability_groups SET color_rgb = ? WHERE id = ?`);
  for (const g of dbi.prepare(`SELECT id, slug FROM liability_groups WHERE color_rgb IS NULL`).all() as { id: number; slug: string }[]) {
    const color = defaultPaletteFamilyRgb([g.slug]);
    if (color) setLiabilityGroup.run(color, g.id);
  }

  const assetGroups = treeById(dbi, "asset_groups");
  const accounts = dbi.prepare(`SELECT id, asset_group_id, color_rgb FROM accounts ORDER BY id`).all() as AccountRow[];
  const pending = accounts.filter((a) => a.color_rgb == null || a.color_rgb === prettyRgbTripletForAccountId(a.id));
  for (const a of pending) a.color_rgb = null;
  const setAccount = dbi.prepare(`UPDATE accounts SET color_rgb = ? WHERE id = ?`);
  for (const a of pending) {
    const color = accountColorIn(dbi, assetGroups, accounts, a);
    if (!color) continue;
    a.color_rgb = color;
    setAccount.run(color, a.id);
  }
}
