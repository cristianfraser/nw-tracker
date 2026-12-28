import { portfolioGroupBySlug } from "./portfolioGroupIndex.js";
import { db } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";
import { groupAccountIds, navTreeModel, nwBucketOfGroup } from "./navTreeModel.js";

export type AssetGroupRow = {
  id: number;
  slug: string;
  label: string;
  sort_order: number;
  parent_id: number | null;
};

const groupBySlugStmt = db.prepare(
  `SELECT id, slug, label, sort_order, parent_id FROM asset_groups WHERE slug = ?`
);

const childCountStmt = db.prepare(
  `SELECT COUNT(*) AS c FROM asset_groups WHERE parent_id = ?`
);

export function assetGroupBySlug(slug: string): AssetGroupRow | null {
  return (groupBySlugStmt.get(slug) as AssetGroupRow | undefined) ?? null;
}

const leafAssetGroupForKindStmt = db.prepare(
  `SELECT id, slug FROM asset_groups
   WHERE slug = ? OR slug LIKE '%\_\_' || ? ESCAPE '\\'
   ORDER BY LENGTH(slug) DESC, id DESC
   LIMIT 1`
);

/**
 * Leaf `asset_groups.id` for a category/kind slug (e.g. `afc` → `retirement_afp_afc__afc`).
 * Uses escaped `__` in LIKE — unescaped `_` is a single-char wildcard and would match parent buckets like `retirement_afp_afc`.
 */
export function leafAssetGroupIdForKindSlug(kindSlug: string): number {
  const row = leafAssetGroupForKindStmt.get(kindSlug, kindSlug) as
    | { id: number; slug: string }
    | undefined;
  if (!row) throw new Error(`no leaf asset group for kind ${kindSlug}`);
  return row.id;
}

export function leafAssetGroupSlugForKindSlug(kindSlug: string): string {
  const row = leafAssetGroupForKindStmt.get(kindSlug, kindSlug) as
    | { id: number; slug: string }
    | undefined;
  if (!row) throw new Error(`no leaf asset group for kind ${kindSlug}`);
  return row.slug;
}

export function isLeafAssetGroupId(groupId: number): boolean {
  const row = childCountStmt.get(groupId) as { c: number };
  return row.c === 0;
}

/** All asset_group ids in the subtree rooted at `rootSlug` (includes root). */
export function assetGroupIdsInSubtree(rootSlug: string): number[] {
  const root = assetGroupBySlug(rootSlug);
  if (!root) return [];
  const rows = db
    .prepare(
      `WITH RECURSIVE tree(id) AS (
         SELECT id FROM asset_groups WHERE id = ?
         UNION ALL
         SELECT c.id FROM asset_groups c
         INNER JOIN tree t ON c.parent_id = t.id
       )
       SELECT id FROM tree`
    )
    .all(root.id) as { id: number }[];
  return rows.map((r) => r.id);
}

/** Leaf bucket ids under `rootSlug` (descendants that hold accounts). */
export function leafAssetGroupIdsUnder(rootSlug: string): number[] {
  const ids = assetGroupIdsInSubtree(rootSlug);
  return ids.filter((id) => isLeafAssetGroupId(id));
}

/** Cash & equivalents sub-buckets (migration 078). */
export const CHECKING_ACCOUNTS_BUCKET = "cash_eqs__checking_accounts";
export const CHECKING_ACCOUNTS_KIND = "checking_accounts";

/**
 * The net-worth bucket an asset group's accounts roll into: the nearest asset ancestor (itself
 * included) that backs a nav group (`portfolio_groups.asset_group_slug`, else the same slug), then that group's
 * `nw_bucket` ancestor. Null outside the net-worth buckets (liabilities, unplaced groups).
 */
function buildDashboardBucketBySlugCache(): Map<string, string | null> {
  const rows = db.prepare(`SELECT id, slug, parent_id FROM asset_groups`).all() as {
    id: number;
    slug: string;
    parent_id: number | null;
  }[];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const navGroupByAssetSlug = new Map<string, number>();
  // A nav group stands for the asset group it is backed by, and for the one sharing its slug.
  for (const g of navTreeModel().byId.values()) {
    if (g.assetGroupSlug && !navGroupByAssetSlug.has(g.assetGroupSlug)) navGroupByAssetSlug.set(g.assetGroupSlug, g.id);
  }
  for (const g of navTreeModel().byId.values()) {
    if (!navGroupByAssetSlug.has(g.slug)) navGroupByAssetSlug.set(g.slug, g.id);
  }
  const cache = new Map<string, string | null>();
  for (const row of rows) {
    let bucket: string | null = null;
    let cur: (typeof rows)[number] | undefined = row;
    const seen = new Set<number>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      const groupId = navGroupByAssetSlug.get(cur.slug);
      if (groupId != null) {
        bucket = nwBucketOfGroup(groupId);
        break;
      }
      cur = cur.parent_id != null ? byId.get(cur.parent_id) : undefined;
    }
    cache.set(row.slug, bucket);
  }
  return cache;
}

/** Memoized as database state (`dbStateMemo.ts`): an asset-group or nav write drops it. */
function dashboardBucketBySlugMap(): Map<string, string | null> {
  return dbStateMemo("dashboard_bucket_by_asset_group_slug", null, buildDashboardBucketBySlugCache);
}

/** The net-worth bucket an asset group's accounts roll into, if any. */
export function dashboardBucketForAssetGroupSlug(slug: string): string | null {
  return dashboardBucketBySlugMap().get(slug) ?? null;
}

export type BucketAccountRow = {
  account_id: number;
  name: string;
  bucket_slug: string;
  bucket_label: string;
  notes: string | null;
  exclude_from_group_totals: number;
};

const LIST_BY_BUCKET_IDS = `
  SELECT a.id AS account_id, a.name,
         g.slug AS bucket_slug, g.label AS bucket_label,
         a.notes AS notes,
         a.exclude_from_group_totals AS exclude_from_group_totals
  FROM accounts a
  INNER JOIN asset_groups g ON g.id = a.asset_group_id
  WHERE a.asset_group_id IN (__IDS__)
  ORDER BY g.sort_order, g.slug, a.name, a.import_key
`;

/**
 * Where a new bucket goes among its siblings: by slug (its ticker) in the run at the end that stands in slug order,
 * making room, so that the documents that create the accounts leave one order whichever came first. What stands before
 * that run (the seeded buckets, or an order somebody chose) keeps its place, and no two existing buckets trade places.
 */
function placeForNewChild(parentId: number, slug: string): number {
  const siblings = db.prepare(`SELECT id, slug, sort_order FROM asset_groups WHERE parent_id = ? ORDER BY sort_order, slug`).all(parentId) as {
    id: number;
    slug: string;
    sort_order: number;
  }[];
  const last = siblings.at(-1)?.sort_order ?? 0;
  const run: typeof siblings = [];
  for (const g of siblings) {
    const before = run.at(-1);
    if (before != null && before.slug > g.slug) run.length = 0;
    run.push(g);
  }
  const next = run.find((g) => g.slug > slug);
  if (next == null) return last + 1;
  // By row, not by number: a bucket before it may have the same one.
  const moveDown = db.prepare(`UPDATE asset_groups SET sort_order = sort_order + 1 WHERE id = ?`);
  for (const g of siblings.slice(siblings.indexOf(next))) moveDown.run(g.id);
  return next.sort_order;
}

/** Create or resolve a leaf bucket under a parent (e.g. ticker slug under brokerage_acciones). */
export function ensureChildAssetGroupId(
  parentSlug: string,
  childSlug: string,
  childLabel: string
): { id: number; created: boolean } {
  const parent = assetGroupBySlug(parentSlug);
  if (!parent) throw new Error(`unknown parent bucket ${parentSlug}`);
  const leafSlug = parentSlug === childSlug ? childSlug : `${parentSlug}__${childSlug}`;
  const existing = db
    .prepare(`SELECT id FROM asset_groups WHERE slug = ?`)
    .get(leafSlug) as { id: number } | undefined;
  if (existing) return { id: existing.id, created: false };
  const r = db
    .prepare(
      `INSERT INTO asset_groups (slug, label, sort_order, parent_id) VALUES (?, ?, ?, ?)`
    )
    .run(leafSlug, childLabel, placeForNewChild(parent.id, leafSlug), parent.id);
  return { id: Number(r.lastInsertRowid), created: true };
}
export function listAccountsForBucketIds(bucketIds: number[]): BucketAccountRow[] {
  if (bucketIds.length === 0) return [];
  const ph = bucketIds.map(() => "?").join(",");
  const sql = LIST_BY_BUCKET_IDS.replace("__IDS__", ph);
  return db.prepare(sql).all(...bucketIds) as BucketAccountRow[];
}

const LIST_BY_ACCOUNT_IDS = `
  SELECT a.id AS account_id, a.name,
         g.slug AS bucket_slug, g.label AS bucket_label,
         a.notes AS notes,
         a.exclude_from_group_totals AS exclude_from_group_totals
  FROM accounts a
  INNER JOIN asset_groups g ON g.id = a.asset_group_id
  WHERE a.id IN (__IDS__)
  ORDER BY g.sort_order, g.slug, a.name, a.import_key
`;

export function listAccountsForBucketSlug(bucketSlug: string): BucketAccountRow[] {
  if (portfolioGroupBySlug(bucketSlug)) {
    const ids = groupAccountIds(bucketSlug);
    if (ids.length === 0) return [];
    const ph = ids.map(() => "?").join(",");
    const sql = LIST_BY_ACCOUNT_IDS.replace("__IDS__", ph);
    return db.prepare(sql).all(...ids) as BucketAccountRow[];
  }
  const ids = assetGroupIdsInSubtree(bucketSlug);
  return listAccountsForBucketIds(ids);
}
