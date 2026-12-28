/**
 * The net-worth tree as the default colours see it: the buckets, the groups in them and the accounts of each group, with
 * their stored colours. An account's place is read off its asset group, so it has one from the moment
 * it is created (`placeAccount` comes after). The cards and loans stand under the Pasivos
 * groups (`liability_groups`); reference groups and pages are no part of it.
 *
 * No `db` import: migration hooks read it on the connection they are given.
 */
import type { Database as DatabaseType } from "better-sqlite3";
import { DEFAULT_PALETTE_RGB, type HarmonyBucket, type HarmonyGroup } from "nw-tracker-contracts/defaultPalette";

/** The colour accounts were created with before the palette; a row left without one still reads as it. */
export function prettyRgbTripletForAccountId(accountId: number): string {
  return `${72 + ((accountId * 73) % 156)},${72 + ((accountId * 47) % 156)},${72 + ((accountId * 91) % 156)}`;
}

/** The groups each account is ranked and coloured within. */
const BUCKET_SLUGS = ["cash_eqs", "real_estate", "brokerage", "retirement", "liabilities"] as const;
const CARDS_SLUG = "liabilities_credit_card";
/** Positions live here, by the dozen. */
const MANY_HUES_BUCKET = "brokerage";
/** The cards and loans are coloured as Pasivos groups, under other slugs than their asset groups'. */
const LIABILITY_GROUP_OF_ASSET_SLUG: Readonly<Record<string, string>> = {
  credit_cards: CARDS_SLUG,
  liabilities__credit_card: CARDS_SLUG,
  liabilities__mortgage: "liabilities_mortgage",
};

export type ColorTreeAccount = {
  id: number;
  name: string;
  color_rgb: string | null;
  /** The default the app gave it; NULL for a picked colour and for one from before defaults were kept. */
  default_color_rgb: string | null;
  /** What names it on every install: its `import_key`, else where it was put and its name. */
  identity: string;
  group: ColorTreeGroup;
};
export type ColorTreeGroup = {
  table: "portfolio_groups" | "liability_groups";
  id: number;
  slug: string;
  label: string;
  label_i18n_key: string | null;
  color_rgb: string | null;
  default_color_rgb: string | null;
  parent: ColorTreeGroup | null;
  groups: ColorTreeGroup[];
  accounts: ColorTreeAccount[];
};
export type ColorTree = { buckets: ColorTreeGroup[]; groups: ColorTreeGroup[]; accountById: Map<number, ColorTreeAccount>; inversionesRgb: string };

type ColoredRow = { id: number; slug: string; label: string; label_i18n_key: string | null; color_rgb: string | null; default_color_rgb: string | null };
type GroupRow = ColoredRow & { parent_id: number | null; asset_group_slug: string | null };
type AccountRow = { id: number; name: string; asset_group_id: number; import_key: string | null; color_rgb: string | null; default_color_rgb: string | null };

/** `defaults: false`: a database from before the `default_color_rgb` columns (migration 479). */
export function loadColorTree(dbi: DatabaseType, opts: { defaults: boolean } = { defaults: true }): ColorTree {
  const given = opts.defaults ? "default_color_rgb" : "NULL AS default_color_rgb";
  const rows = dbi
    .prepare(
      `SELECT id, slug, label, label_i18n_key, parent_id, asset_group_slug, color_rgb, ${given} FROM portfolio_groups WHERE group_kind <> 'reference' ORDER BY id`
    )
    .all() as GroupRow[];
  const buckets: ColorTreeGroup[] = [];
  const groups: ColorTreeGroup[] = [];
  const bySlug = new Map<string, ColorTreeGroup>();
  const byAssetSlug = new Map<string, ColorTreeGroup>();
  const add = (table: ColorTreeGroup["table"], row: ColoredRow, parent: ColorTreeGroup | null): ColorTreeGroup => {
    const { id, slug, label, label_i18n_key, color_rgb, default_color_rgb } = row;
    const node: ColorTreeGroup = { table, id, slug, label, label_i18n_key, color_rgb, default_color_rgb, parent, groups: [], accounts: [] };
    (parent?.groups ?? buckets).push(node);
    groups.push(node);
    bySlug.set(slug, node);
    return node;
  };
  const addUnder = (row: GroupRow, parent: ColorTreeGroup | null): void => {
    const node = add("portfolio_groups", row, parent);
    if (row.asset_group_slug != null && !byAssetSlug.has(row.asset_group_slug)) byAssetSlug.set(row.asset_group_slug, node);
    // Pasivos' own groups are the `liability_groups`; the portfolio rows of the same slugs are their pages.
    if (row.slug === "liabilities") return;
    for (const child of rows) if (child.parent_id === row.id && !bySlug.has(child.slug)) addUnder(child, node);
  };
  for (const slug of BUCKET_SLUGS) {
    const row = rows.find((r) => r.slug === slug);
    if (row) addUnder(row, null);
  }
  const liabilities = bySlug.get("liabilities");
  if (liabilities) {
    const own = dbi.prepare(`SELECT id, slug, label, label_i18n_key, color_rgb, ${given} FROM liability_groups ORDER BY id`).all() as ColoredRow[];
    for (const row of own) add("liability_groups", row, liabilities);
  }

  const assets = new Map(
    (dbi.prepare(`SELECT id, slug, parent_id FROM asset_groups`).all() as { id: number; slug: string; parent_id: number | null }[]).map((a) => [a.id, a])
  );
  const groupOfAsset = (assetGroupId: number): ColorTreeGroup | null => {
    const seen = new Set<number>();
    for (let a = assets.get(assetGroupId); a && !seen.has(a.id); a = a.parent_id == null ? undefined : assets.get(a.parent_id)) {
      seen.add(a.id);
      const group = bySlug.get(LIABILITY_GROUP_OF_ASSET_SLUG[a.slug] ?? a.slug) ?? byAssetSlug.get(a.slug);
      if (group) return group;
    }
    return null;
  };
  const accountById = new Map<number, ColorTreeAccount>();
  const accounts = dbi.prepare(`SELECT id, name, asset_group_id, import_key, color_rgb, ${given} FROM accounts ORDER BY id`).all() as AccountRow[];
  for (const { asset_group_id, import_key, ...a } of accounts) {
    const group = groupOfAsset(asset_group_id);
    if (!group) continue;
    const account: ColorTreeAccount = { ...a, identity: import_key ?? `${assets.get(asset_group_id)?.slug}|${a.name}`, group };
    group.accounts.push(account);
    accountById.set(a.id, account);
  }
  const inversiones = rows.find((r) => r.slug === "inversiones")?.color_rgb;
  return { buckets, groups, accountById, inversionesRgb: inversiones ?? paletteRgb("inversiones") };
}

function paletteRgb(slug: string): string {
  const rgb = DEFAULT_PALETTE_RGB[slug];
  if (rgb === undefined) throw new Error(`default colours: no palette entry for ${slug}`);
  return rgb;
}

/** Every account under a group, its sub-groups' too. */
export function accountsUnder(group: ColorTreeGroup): ColorTreeAccount[] {
  return [...group.accounts, ...group.groups.flatMap(accountsUnder)];
}

export function bucketOf(group: ColorTreeGroup): ColorTreeGroup {
  return group.parent ? bucketOf(group.parent) : group;
}

/**
 * The colour a group's accounts take their tones from: its stored one. A group with none follows
 * its largest member and so names no hue: the palette's entry for it does, else its parent's colour.
 */
export function groupHueRgb(group: ColorTreeGroup): string {
  return group.color_rgb ?? DEFAULT_PALETTE_RGB[group.slug] ?? (group.parent ? groupHueRgb(group.parent) : paletteRgb(group.slug));
}

/** What names a node in the colours `harmonyColors` returns. */
export const accountNodeId = (a: ColorTreeAccount): string => `account:${a.identity}`;
export const groupNodeId = (g: ColorTreeGroup): string => `group:${g.slug}`;

/**
 * A bucket as `harmonyColors` takes it: what `pending` names gets a colour, everything else keeps
 * its own. A group with a palette entry (crypto, the cards, the mortgages) always has that one.
 */
export function harmonyBucketOf(
  tree: ColorTree,
  bucket: ColorTreeGroup,
  pending: { account: (a: ColorTreeAccount) => boolean; group: (g: ColorTreeGroup) => boolean }
): HarmonyBucket {
  const colorOf = (g: ColorTreeGroup): HarmonyGroup["rgb"] => {
    const entry = DEFAULT_PALETTE_RGB[g.slug];
    if (pending.group(g)) return entry ?? null;
    return g.color_rgb ?? entry ?? "follows";
  };
  const accountsOf = (g: ColorTreeGroup) =>
    g.accounts.map((a) => ({ id: accountNodeId(a), rgb: pending.account(a) ? null : (a.color_rgb ?? prettyRgbTripletForAccountId(a.id)) }));
  const groupOf = (g: ColorTreeGroup): HarmonyGroup => ({ id: groupNodeId(g), rgb: colorOf(g), accounts: accountsOf(g), groups: g.groups.map(groupOf) });
  // One that is dealt in the same pass counts as what it becomes, or the next pass would deal around another colour.
  const hueAfter = (g: ColorTreeGroup): string => (pending.group(g) ? paletteRgb(g.slug) : groupHueRgb(g));
  const others = tree.buckets.filter((b) => b !== bucket).map(hueAfter);
  const cards = tree.groups.find((g) => g.slug === CARDS_SLUG);
  if (cards && bucketOf(cards) !== bucket) others.push(hueAfter(cards));
  return {
    id: groupNodeId(bucket),
    rgb: hueAfter(bucket),
    accounts: accountsOf(bucket),
    groups: bucket.groups.map(groupOf),
    foreign: [...others, tree.inversionesRgb],
    manyHues: bucket.slug === MANY_HUES_BUCKET,
  };
}
