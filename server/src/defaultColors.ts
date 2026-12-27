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
 *   follows its largest member, so it names no hue). Which shade is the account's identity's to say
 *   ({@link accountShade}), never its siblings': the documents of an install arrive in any order, and
 *   each account must get the same colour in all of them. A document that changes the identity or the
 *   bucket later takes the colour along ({@link keepingDefaultAccountColor}). The cost is that two accounts of one bucket
 *   may share a shade; a person changes one from the control panel.
 * - `accounts.default_color_rgb` keeps the colour the app gave by this rule. NULL: an account from before the rule, or one
 *   a person has coloured. A bucket has some 40 shades, so such a colour is now and then this rule's by chance.
 *
 * No `db` import: a migration hook runs this on the connection it is given.
 */
import crypto from "node:crypto";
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

type AccountRow = { id: number; asset_group_id: number; name: string; import_key: string | null; color_rgb: string | null };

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

/** Shades nearer than this (RGB distance) are not told apart on a chart. */
const MIN_SHADE_DISTANCE = 12;
/** How much of the shade sequence accounts draw from: further down it holds tints that no longer read as the bucket's. */
const ACCOUNT_SHADES = 48;

function rgbDistance(a: string, b: string): number {
  const other = b.split(",").map(Number);
  return Math.hypot(...a.split(",").map((v, i) => Number(v) - (other[i] ?? 0)));
}

/** The shades of `base` an account may take, any two of them told apart: two accounts share one or differ visibly. */
export function accountShadesOf(base: string): string[] {
  const kept: string[] = [];
  for (let n = 0; n < ACCOUNT_SHADES; n++) {
    const shade = paletteShadeRgb(base, n);
    if (kept.every((other) => rgbDistance(shade, other) > MIN_SHADE_DISTANCE)) kept.push(shade);
  }
  return kept;
}

/** The shade of `base` that `identity` draws: a function of the two alone. */
function accountShade(base: string, identity: string): string {
  const shades = accountShadesOf(base);
  const shade = shades[crypto.createHash("sha256").update(identity).digest().readUInt32BE(0) % shades.length];
  if (shade === undefined) throw new Error(`default colours: no shade of ${base}`);
  return shade;
}

function accountColorIn(dbi: DatabaseType, assetGroups: ReadonlyMap<number, TreeRow>, account: AccountRow): string | null {
  const bucket = accountBucket(assetGroups, account.asset_group_id);
  if (!bucket) return null;
  const stored = dbi.prepare(`SELECT color_rgb FROM ${bucket.table} WHERE slug = ?`).get(bucket.slug) as
    | { color_rgb: string | null }
    | undefined;
  // Only an account typed through the bare route has no key: it is known by where it was put and its name.
  const identity = account.import_key ?? `${assetGroups.get(account.asset_group_id)?.slug}|${account.name}`;
  return accountShade(stored?.color_rgb ?? bucket.paletteRgb, identity);
}

/** Stores a new account's colour and returns it. Throws for an account on a tree the palette does not cover. */
export function assignDefaultAccountColor(dbi: DatabaseType, accountId: number): string {
  const account = dbi.prepare(`SELECT id, asset_group_id, name, import_key, color_rgb FROM accounts WHERE id = ?`).get(accountId) as AccountRow | undefined;
  if (!account) throw new Error(`default colours: no account ${accountId}`);
  const assetGroups = treeById(dbi, "asset_groups");
  const color = accountColorIn(dbi, assetGroups, account);
  if (!color) {
    throw new Error(
      `default colours: account ${accountId} sits under no asset group of the default palette (${slugChain(assetGroups, account.asset_group_id).join(" < ")})`
    );
  }
  dbi.prepare(`UPDATE accounts SET color_rgb = ?, default_color_rgb = ? WHERE id = ?`).run(color, color, accountId);
  return color;
}

/**
 * Runs a change of an account's `import_key` or asset group that a document asks for (an older plastic of
 * its card, the id of a goal known by name). An account still on the default colour it was given takes the default of
 * what it became, as if created so: which document came first must not show. Any other colour stays, also one
 * stored before accounts kept their default (`default_color_rgb` NULL) that happens to equal it.
 */
export function keepingDefaultAccountColor<T>(dbi: DatabaseType, accountId: number, change: () => T): T {
  const read = () => {
    const account = dbi.prepare(`SELECT id, asset_group_id, name, import_key, color_rgb, default_color_rgb FROM accounts WHERE id = ?`).get(accountId) as
      | (AccountRow & { default_color_rgb: string | null })
      | undefined;
    if (!account) throw new Error(`default colours: no account ${accountId}`);
    return { stored: account.color_rgb, given: account.default_color_rgb, byDefault: accountColorIn(dbi, treeById(dbi, "asset_groups"), account) };
  };
  const before = read();
  const result = change();
  const onDefault = before.stored !== null && before.stored === before.given && before.stored === before.byDefault;
  if (onDefault && read().byDefault !== before.byDefault) assignDefaultAccountColor(dbi, accountId);
  return result;
}

/** The groups whose stored colour says somebody has coloured this install. */
const NET_WORTH_ROOT_SLUGS = ["net_worth", "cash_eqs", "liabilities", "real_estate", "inversiones", "brokerage", "retirement"] as const;

/**
 * Migration 479: an install built before the palette, on which nobody chose a colour, takes the
 * defaults a new one is created with. «Nobody chose» is stored state: none of the net-worth roots
 * has a colour (they were created with none, and a person's first choice is one of them). On such
 * a database every group without a colour gets its default, and every account still on its
 * generated colour (or on none) gets the shade a new one gets. A database with a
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
  const accounts = dbi.prepare(`SELECT id, asset_group_id, name, import_key, color_rgb FROM accounts ORDER BY id`).all() as AccountRow[];
  const pending = accounts.filter((a) => a.color_rgb == null || a.color_rgb === prettyRgbTripletForAccountId(a.id));
  const setAccount = dbi.prepare(`UPDATE accounts SET color_rgb = ? WHERE id = ?`);
  for (const a of pending) {
    const color = accountColorIn(dbi, assetGroups, a);
    if (color) setAccount.run(color, a.id);
  }
}
