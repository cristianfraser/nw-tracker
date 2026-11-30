/**
 * Chart reference lines built from `portfolio_groups` with `group_kind = 'reference'`
 * and `portfolio_group_items` with `item_kind = 'linked_group'` (weighted child groups).
 */
import { chartHostOfGroup } from "./navTreeModel.js";
import { db } from "./db.js";

/**
 * Chart host whose reference overlays belong on this group's valuation chart, or null. The
 * monthly (`appendChartHostReferenceOverlays`) and daily (`dailyReferenceLinesForChartHost`)
 * paths both resolve through here so the two can't drift into showing different overlays.
 */
export function chartHostSlugForValuationGroup(
  groupSlug: string,
  tabSubgroup?: string
): string | null {
  if (tabSubgroup) return null;
  return chartHostOfGroup(groupSlug);
}

export type ReferenceGroupDef = {
  id: number;
  slug: string;
  label: string;
  label_i18n_key: string | null;
  color_rgb: string | null;
  dataKey: string;
  chart_account_id: number;
  links: ReferenceLink[];
};

/**
 * One weighted source of a reference line. `gross`: the source's total before the linked-card
 * netting (`link_gross`) — a line set against the debts must not hold cash the cards already
 * came out of. A source that nets nothing reads the same either way.
 */
export type ReferenceLink = { source_slug: string; weight: number; gross: boolean };

/** The key a link's source totals are held under: the source, and whether it is read gross. */
export function referenceSourceKey(link: Pick<ReferenceLink, "source_slug" | "gross">): string {
  return link.gross ? `${link.source_slug}|gross` : link.source_slug;
}

const linkedGroupsStmt = db.prepare(
  `SELECT g.slug AS source_slug, i.link_weight AS weight, i.link_gross AS gross
   FROM portfolio_group_items i
   JOIN portfolio_groups g ON g.id = i.child_group_id
   WHERE i.group_id = ? AND i.item_kind = 'linked_group'
   ORDER BY i.sort_order, i.id`
);

const referenceGroupsStmt = db.prepare(
  `SELECT id, slug, label, label_i18n_key, color_rgb
   FROM portfolio_groups
   WHERE group_kind = 'reference' AND chart_host_slug = ?
   ORDER BY sort_order, id`
);

const singleSourceReferencesStmt = db.prepare(
  `SELECT r.id AS ref_id, r.chart_host_slug AS host_slug, g.slug AS source_slug,
          i.link_weight AS weight
   FROM portfolio_groups r
   JOIN portfolio_group_items i ON i.group_id = r.id AND i.item_kind = 'linked_group'
   JOIN portfolio_groups g ON g.id = i.child_group_id
   WHERE r.group_kind = 'reference' AND r.chart_host_slug IS NOT NULL
   ORDER BY r.sort_order, r.id, i.sort_order, i.id`
);

/**
 * Chart-host slug → the groups its reference overlays are a plain alias of (single link,
 * weight 1), so a host page can render those groups as sibling cards beside its own children:
 * Efectivo hosts the Pasivos credit-card group, whose balance nets into the Efectivo total.
 * Weighted or multi-source references (Pasivos «Disponible») are sums with no card of their
 * own and are excluded — nothing here knows a slug, the DB registration decides.
 */
export function listSingleSourceReferenceSlugsByChartHost(): Map<string, string[]> {
  const rows = singleSourceReferencesStmt.all() as {
    ref_id: number;
    host_slug: string;
    source_slug: string;
    weight: number;
  }[];
  const linksByRef = new Map<number, { host: string; sources: { slug: string; weight: number }[] }>();
  for (const r of rows) {
    const entry = linksByRef.get(r.ref_id) ?? { host: r.host_slug, sources: [] };
    entry.sources.push({ slug: r.source_slug, weight: r.weight });
    linksByRef.set(r.ref_id, entry);
  }
  const out = new Map<string, string[]>();
  for (const { host, sources } of linksByRef.values()) {
    if (sources.length !== 1) continue;
    const only = sources[0]!;
    if (only.weight !== 1) continue;
    const arr = out.get(host) ?? [];
    arr.push(only.slug);
    out.set(host, arr);
  }
  return out;
}

export function listReferenceGroupsForChartHost(chartHostSlug: string): ReferenceGroupDef[] {
  const rows = referenceGroupsStmt.all(chartHostSlug) as {
    id: number;
    slug: string;
    label: string;
    label_i18n_key: string | null;
    color_rgb: string | null;
  }[];
  return rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    label: r.label,
    label_i18n_key: r.label_i18n_key,
    color_rgb: r.color_rgb,
    dataKey: `ref:${r.slug}`,
    chart_account_id: -10_000 - r.id,
    links: (linkedGroupsStmt.all(r.id) as { source_slug: string; weight: number; gross: number }[]).map((l) => ({
      source_slug: l.source_slug,
      weight: l.weight,
      gross: l.gross === 1,
    })),
  }));
}

/** Compose reference series from precomputed source totals (`referenceSourceKey` → date → value). */
export function composeReferenceValuesByDate(
  defs: ReferenceGroupDef[],
  totalsBySourceSlug: Map<string, Map<string, number>>,
  datesAsc: string[]
): Map<string, Map<string, number>> {
  const valuesByDataKey = new Map<string, Map<string, number>>();
  for (const def of defs) {
    const byDate = new Map<string, number>();
    for (const d of datesAsc) byDate.set(d, 0);
    for (const link of def.links) {
      const src = totalsBySourceSlug.get(referenceSourceKey(link));
      if (!src) continue;
      const w = Number.isFinite(link.weight) ? link.weight : 1;
      for (const d of datesAsc) {
        const part = src.get(d);
        if (part != null && Number.isFinite(part)) {
          byDate.set(d, (byDate.get(d) ?? 0) + part * w);
        }
      }
    }
    valuesByDataKey.set(def.dataKey, byDate);
  }
  return valuesByDataKey;
}

export function portfolioGroupApiForValuation(slug: string): {
  groupSlug: string;
  tabSubgroup: string | undefined;
} {
  const row = db
    .prepare(
      `SELECT slug, api_group, asset_group_slug, api_subgroup FROM portfolio_groups WHERE slug = ?`
    )
    .get(slug) as
    | { slug: string; api_group: string | null; asset_group_slug: string | null; api_subgroup: string | null }
    | undefined;
  if (!row) return { groupSlug: slug, tabSubgroup: undefined };
  if (row.asset_group_slug) {
    return { groupSlug: row.asset_group_slug, tabSubgroup: undefined };
  }
  return {
    groupSlug: row.api_group ?? row.slug,
    tabSubgroup: row.api_subgroup ?? undefined,
  };
}
