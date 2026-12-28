import { accountRowColorFields } from "./accountDrawnColors.js";
import { db } from "./db.js";
import { leafPortfolioGroupSlugByAccountIds } from "./portfolioGroupTree.js";
import { listAccountsForGroupTab } from "./valuationTimeseries.js";

/**
 * `GET /api/accounts?portfolio_group=…` — all group members for charts/tables (includes `chart_inactive`).
 */
export async function listPortfolioGroupAccountsForApi(
  portfolioGroupSlug: string
): Promise<Record<string, unknown>[]> {
  const tabRows = listAccountsForGroupTab(portfolioGroupSlug);
  if (!tabRows.length) return [];

  const inactiveById = new Map(tabRows.map((r) => [r.account_id, r.chart_inactive === true]));
  const leafGroupSlugById = leafPortfolioGroupSlugByAccountIds(tabRows.map((r) => r.account_id));

  const ph = tabRows.map(() => "?").join(",");
  const fetched = db
    .prepare(
      `SELECT a.id, a.name, a.notes, a.created_at, a.exclude_from_group_totals, a.color_rgb,
              g.slug AS bucket_slug, g.label AS bucket_label
       FROM accounts a
       INNER JOIN asset_groups g ON g.id = a.asset_group_id
       WHERE a.id IN (${ph})`
    )
    .all(...tabRows.map((r) => r.account_id)) as Record<string, unknown>[];

  // Preserve the group-tab ordering (bucket-major, valuation desc) — the single ordering authority.
  const byId = new Map(fetched.map((row) => [row.id as number, row]));
  const rows = tabRows
    .map((r) => byId.get(r.account_id))
    .filter((row): row is Record<string, unknown> => row != null);

  return rows.map((row) => ({
    ...row,
    ...accountRowColorFields(row.id as number, row.color_rgb as string | null),
    group_slug: leafGroupSlugById.get(row.id as number) ?? row.bucket_slug,
    chart_inactive: inactiveById.get(row.id as number) ?? false,
  }));
}
