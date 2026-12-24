import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toMinorIn } from "./displayUnits.js";
import { db } from "./db.js";
import { buildDashboardNavContext, buildDashboardNavSnapshot } from "./dashboardAccounts.js";
import { buildDashboardPagePayload } from "./dashboardPagePayload.js";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import type { NavValueMapNodeDto } from "./navValueMap.js";
import { priorYearEndYmd } from "./periodAnchorDates.js";
import { withPortfolioGroupIndex } from "./portfolioGroupTree.js";

/**
 * The home page's payloads when net worth is below zero: the Vitest person plus one checking
 * account overdrawn by far more than everything they hold. Net worth is then a debt, which is a
 * state like any other: `page-bundle` and `nav-snapshot` build, the map's root carries the
 * headline's negative figure, and what is still worth more than 0 is drawn.
 */
const PREFIX = "vitest_negative_nw";
const SLUG = `${PREFIX}_g`;
const OVERDRAFT_CLP = 100_000_000_000;
const created = { account: 0, movement: 0, group: 0 };

/** A day before last year-end, inside the test person's market window. */
const overdrawnOn = chileCalendarAddDays(priorYearEndYmd(chileCalendarTodayYmd()), -30);

beforeAll(() => {
  const leaf = db.prepare(`SELECT id FROM asset_groups WHERE slug LIKE '%broker_clp__clp' ORDER BY slug LIMIT 1`).get() as
    | { id: number }
    | undefined;
  if (!leaf) throw new Error("no peso cash leaf in the test DB");
  created.account = Number(
    db.prepare(`INSERT INTO accounts (asset_group_id, name) VALUES (?, ?)`).run(leaf.id, "Vitest negative net worth").lastInsertRowid
  );
  created.movement = Number(
    db
      .prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, flow_kind) VALUES (?, ?, 'clp', ?, 'withdrawal')`)
      .run(created.account, toMinorIn(-OVERDRAFT_CLP, "clp"), overdrawnOn).lastInsertRowid
  );
  const checking = db.prepare(`SELECT id FROM portfolio_groups WHERE slug = 'checking_accounts'`).get() as { id: number };
  created.group = Number(
    db
      .prepare(
        `INSERT INTO portfolio_groups (parent_id, slug, label, sort_order, group_kind, kind_slug, route_path, basket)
         VALUES (?, ?, 'Vitest overdrawn group', 9999, 'bucket', ?, ?, 0)`
      )
      .run(checking.id, SLUG, SLUG, `/cash_eqs/checking/${SLUG}`).lastInsertRowid
  );
  db.prepare(`INSERT INTO portfolio_group_items (group_id, item_kind, child_group_id, sort_order) VALUES (?, 'group', ?, 9999)`).run(
    checking.id,
    created.group
  );
  db.prepare(`INSERT INTO portfolio_group_items (group_id, item_kind, account_id, sort_order) VALUES (?, 'account', ?, 0)`).run(
    created.group,
    created.account
  );
});

afterAll(() => {
  db.prepare(`DELETE FROM movements WHERE id = ?`).run(created.movement);
  db.prepare(`DELETE FROM portfolio_group_items WHERE group_id = ? OR child_group_id = ?`).run(created.group, created.group);
  db.prepare(`DELETE FROM portfolio_groups WHERE id = ?`).run(created.group);
  db.prepare(`DELETE FROM accounts WHERE id = ?`).run(created.account);
});

function everyNode(n: NavValueMapNodeDto): NavValueMapNodeDto[] {
  return [n, ...(n.children ?? []).flatMap(everyNode), ...(n.leaf_accounts ?? []).flatMap(everyNode)];
}

describe("net worth below zero", () => {
  for (const unit of ["clp", "usd"] as const) {
    it(`page-bundle and nav-snapshot build, and the map's root is the negative headline (${unit})`, async () => {
      const page = await withPortfolioGroupIndex(() => buildDashboardPagePayload(unit));
      const nav = await withPortfolioGroupIndex(() => buildDashboardNavSnapshot(unit));
      const netWorth = page.totals.net_worth;
      expect(netWorth).not.toBeNull();
      expect(netWorth!).toBeLessThan(0);
      expect(nav.nw_bucket_totals.net_worth).toBe(netWorth);
      expect(page.totals.buckets.cash_eqs!).toBeLessThan(0);

      for (const map of [page.value_map, nav.value_map]) {
        expect(map).toMatchObject({ kind: "group", slug: "net_worth", frame: true, value: netWorth });
        expect(map.empty).toBeUndefined();
        // Net worth is a debt: the map is what is owed. The cash bucket is drawn at what it nets
        // to, down to the overdrawn account; the investments, worth more than 0, are not.
        expect(map.children!.map((c) => c.slug)).toContain("cash_eqs");
        const below = everyNode(map).filter((n) => n !== map);
        expect(below.every((n) => n.value != null && n.value < 0)).toBe(true);
        expect(below.some((n) => n.account_id === created.account)).toBe(true);
      }

      // No figure of the headline's card is a broken number: a % with no positive base is null.
      const card = page.card_metrics_by_slug.net_worth!;
      expect(card.value.parent).toBe(netWorth);
      for (const k of ["day", "month", "year"] as const) {
        const pct = card.parent_pct[k].value;
        expect(pct == null || Number.isFinite(pct)).toBe(true);
      }
    });
  }

  it("the page of a group that nets to a debt draws the debts inside it, under its true value", async () => {
    const ctx = await buildDashboardNavContext("clp", "cash_eqs");
    const map = ctx.value_map!;
    expect(map).toMatchObject({ kind: "group", slug: "cash_eqs" });
    expect(map.value!).toBeLessThan(0);
    expect(map.value).toBe(ctx.card_metrics_by_slug.cash_eqs!.value.parent);
    const below = everyNode(map).filter((n) => n !== map);
    expect(below.length).toBeGreaterThan(0);
    expect(below.every((n) => n.value != null && n.value < 0)).toBe(true);
  });

  it("a group holding only the overdrawn account draws it as a debt; its weights are not stated", async () => {
    const ctx = await buildDashboardNavContext("clp", SLUG);
    expect(ctx.value_map).toMatchObject({ slug: SLUG, value: -OVERDRAFT_CLP });
    expect(ctx.value_map!.empty).toBeUndefined();
    expect(ctx.value_map!.leaf_accounts!.map((a) => [a.account_id, a.value])).toEqual([[created.account, -OVERDRAFT_CLP]]);
    const glance = ctx.group_glance!;
    expect(glance.kind).toBe("cash");
    expect(glance.value.value).toBe(-OVERDRAFT_CLP);
    expect(glance.total.share).toBeNull();
    expect(glance.rows.map((r) => r.share)).toEqual([null]);
  });
});
