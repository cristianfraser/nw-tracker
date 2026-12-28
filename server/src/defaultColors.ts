/**
 * The colour a group or an account is created with: stored in `color_rgb`, with `default_color_rgb` saying that the app
 * gave it. A colour a person picks has no `default_color_rgb`, and neither has one from before the app kept
 * them: nothing here ever changes those.
 *
 * - The buckets and a few groups have a palette entry (`nw-tracker-contracts/defaultPalette`); every other
 *   group and every account gets a colour in harmony with its bucket's (`harmonyColors`).
 * - An account takes a free colour the moment it is created and moves no other one
 *   ({@link assignDefaultAccountColor}). {@link applyDefaultColors}, at the end of each ingest run, then deals the
 *   colours of everything still on its default over the whole tree. The documents of an install
 *   arrive in any order, so its result depends on the set of accounts and never on which came first.
 * - An install built before this keeps its colours until a person asks for new ones (`recolorDefaults.ts`).
 *
 * No `db` import: a migration hook runs this on the connection it is given.
 */
import type { Database as DatabaseType } from "better-sqlite3";
import { DEFAULT_PALETTE_RGB, defaultPaletteFamilyRgb, harmonyColors } from "nw-tracker-contracts/defaultPalette";
import {
  accountNodeId,
  type ColorTree,
  type ColorTreeAccount,
  type ColorTreeGroup,
  groupNodeId,
  harmonyBucketOf,
  loadColorTree,
  prettyRgbTripletForAccountId,
} from "./colorTree.js";

type TreeRow = { id: number; slug: string; parent_id: number | null; color_rgb: string | null };

/** A portfolio group and its ancestors, nearest first. */
function groupChain(dbi: DatabaseType, groupId: number | null): TreeRow[] {
  const read = dbi.prepare(`SELECT id, slug, parent_id, color_rgb FROM portfolio_groups WHERE id = ?`);
  const chain: TreeRow[] = [];
  let id = groupId;
  while (id != null && !chain.some((g) => g.id === id)) {
    const row = read.get(id) as TreeRow | undefined;
    if (!row) break;
    chain.push(row);
    id = row.parent_id;
  }
  return chain;
}

/** The palette entry a portfolio group's place stands under (its own or an ancestor's), or null. */
export function portfolioGroupFamilyRgb(dbi: DatabaseType, groupId: number): string | null {
  return defaultPaletteFamilyRgb(groupChain(dbi, groupId).map((g) => g.slug));
}

/**
 * The colour of a portfolio group about to be created under `parentId`: its palette entry, else its parent's until it
 * holds an account ({@link applyDefaultColors}). Null for a node under no palette entry (a page).
 */
export function defaultPortfolioGroupColorRgb(dbi: DatabaseType, slug: string, parentId: number | null): string | null {
  const own = DEFAULT_PALETTE_RGB[slug];
  if (own !== undefined) return own;
  const chain = groupChain(dbi, parentId);
  if (defaultPaletteFamilyRgb(chain.map((g) => g.slug)) === null) return null;
  for (const g of chain) {
    const rgb = g.color_rgb ?? DEFAULT_PALETTE_RGB[g.slug];
    if (rgb !== undefined) return rgb;
  }
  return null;
}

type Pending = Parameters<typeof harmonyBucketOf>[2];
export type DefaultColorChange = { node: ColorTreeAccount | ColorTreeGroup; color_rgb: string };

/** Whether a node's colour is still the default the app gave it. */
export const onDefaultColor = (node: { color_rgb: string | null; default_color_rgb: string | null }): boolean =>
  node.default_color_rgb !== null && node.color_rgb === node.default_color_rgb;

/** The default colour of each node `pending` names, given every other one's colour. */
export function defaultColorsFor(tree: ColorTree, pending: Pending): DefaultColorChange[] {
  const anyIn = (g: ColorTreeGroup): boolean => pending.group(g) || g.accounts.some(pending.account) || g.groups.some(anyIn);
  return tree.buckets.filter(anyIn).flatMap((bucket) => {
    const colors = harmonyColors(harmonyBucketOf(tree, bucket, pending));
    const of = (id: string): string => {
      const rgb = colors.get(id);
      if (rgb === undefined) throw new Error(`default colours: none for ${id}`);
      return rgb;
    };
    const inBucket = (g: ColorTreeGroup): DefaultColorChange[] => [
      ...(pending.group(g) ? [{ node: g, color_rgb: of(groupNodeId(g)) }] : []),
      ...g.accounts.filter(pending.account).map((a) => ({ node: a, color_rgb: of(accountNodeId(a)) })),
      ...g.groups.flatMap(inBucket),
    ];
    return inBucket(bucket);
  });
}

const tableOf = (node: DefaultColorChange["node"]) => ("table" in node ? node.table : "accounts");

/** Stores defaults where they differ from what is stored. Returns how many rows changed. */
export function storeDefaultColors(dbi: DatabaseType, changes: readonly DefaultColorChange[]): number {
  const moved = changes.filter(({ node, color_rgb }) => node.color_rgb !== color_rgb || node.default_color_rgb !== color_rgb);
  for (const { node, color_rgb } of moved) {
    dbi.prepare(`UPDATE ${tableOf(node)} SET color_rgb = ?, default_color_rgb = ? WHERE id = ?`).run(color_rgb, color_rgb, node.id);
  }
  return moved.length;
}

/** Deals the colours of every group and account still on its default, over the whole tree. */
export function applyDefaultColors(dbi: DatabaseType): number {
  return storeDefaultColors(dbi, defaultColorsFor(loadColorTree(dbi), { account: onDefaultColor, group: onDefaultColor }));
}

/** Stores a new account's colour, a free one beside all the others', and returns it. Throws for an account on a tree the palette does not cover. */
export function assignDefaultAccountColor(dbi: DatabaseType, accountId: number): string {
  const tree = loadColorTree(dbi);
  const account = tree.accountById.get(accountId);
  if (!account) throw new Error(`default colours: account ${accountId} sits under no asset group of the default palette, or does not exist`);
  const own = defaultColorsFor(tree, { account: (a) => a === account, group: () => false });
  const [change] = own;
  if (!change) throw new Error(`default colours: none for account ${accountId}`);
  storeDefaultColors(dbi, own);
  return change.color_rgb;
}

/**
 * Runs a change of an account's `import_key` or asset group that a document asks for (an older plastic of
 * its card, the id of a goal known by name). An account still on the default colour it was given takes the default of
 * what it became, as if created so: which document came first must not show. Any other colour stays.
 */
export function keepingDefaultAccountColor<T>(dbi: DatabaseType, accountId: number, change: () => T): T {
  const read = () => loadColorTree(dbi).accountById.get(accountId);
  const before = read();
  const result = change();
  const after = read();
  if (before && after && onDefaultColor(before) && (after.identity !== before.identity || after.group.slug !== before.group.slug)) {
    assignDefaultAccountColor(dbi, accountId);
  }
  return result;
}

/** The groups whose stored colour says somebody has coloured this install. */
const NET_WORTH_ROOT_SLUGS = ["net_worth", "cash_eqs", "liabilities", "real_estate", "inversiones", "brokerage", "retirement"] as const;

/**
 * Migration 479: an install built before the palette, on which nobody chose a colour, takes the
 * defaults. «Nobody chose» is stored state: none of the net-worth roots
 * has a colour (they were created with none, and a person's first choice is one of them). On such
 * a database every group without a colour gets its default, and every account still on its
 * generated colour (or on none) gets one too. A database with a
 * coloured root is left exactly as it is.
 */
export function applyDefaultColorsToUncolouredInstall(dbi: DatabaseType): void {
  const marks = NET_WORTH_ROOT_SLUGS.map(() => "?").join(",");
  const coloured = dbi
    .prepare(`SELECT 1 FROM portfolio_groups WHERE slug IN (${marks}) AND color_rgb IS NOT NULL LIMIT 1`)
    .get(...NET_WORTH_ROOT_SLUGS);
  if (coloured) return;

  const uncoloured = new Set<string>();
  const setGroup = dbi.prepare(`UPDATE portfolio_groups SET color_rgb = ? WHERE id = ?`);
  for (const g of dbi.prepare(`SELECT id, slug, parent_id, color_rgb FROM portfolio_groups WHERE color_rgb IS NULL ORDER BY id`).all() as TreeRow[]) {
    const color = defaultPortfolioGroupColorRgb(dbi, g.slug, g.parent_id);
    if (!color) continue;
    setGroup.run(color, g.id);
    uncoloured.add(g.slug);
  }
  for (const g of dbi.prepare(`SELECT slug FROM liability_groups WHERE color_rgb IS NULL`).all() as { slug: string }[]) uncoloured.add(g.slug);

  // The columns that keep a default come later (migrations 595 and 603).
  const tree = loadColorTree(dbi, { defaults: false });
  const changes = defaultColorsFor(tree, {
    account: (a) => a.color_rgb === null || a.color_rgb === prettyRgbTripletForAccountId(a.id),
    group: (g) => uncoloured.has(g.slug),
  });
  for (const { node, color_rgb } of changes) dbi.prepare(`UPDATE ${tableOf(node)} SET color_rgb = ? WHERE id = ?`).run(color_rgb, node.id);
}
