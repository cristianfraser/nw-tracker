import { afterAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { cardIdleSettled } from "./cards/idleSettled.js";
import { cardStoppedBilling } from "./cards/lifecycle.js";
import { ccGroupLanesResponse } from "./ccGroupLanes.js";
import { getLiabilitiesNavChildren, type NavTreeNodeDto } from "./liabilityTree.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { getNetWorthNavGroupNodeWithLiabilities } from "./navTree.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";

const CREDIT_CARD_GROUP = "liabilities_credit_card";
const MORTGAGE_GROUP = "liabilities_mortgage";

function groupNode(slug: string): NavTreeNodeDto {
  const node = getLiabilitiesNavChildren().find((n) => n.slug === slug);
  if (node == null) throw new Error(`no ${slug} nav node`);
  return node;
}

function leaves(node: NavTreeNodeDto): NavTreeNodeDto[] {
  return node.account_id != null ? [node] : node.children.flatMap(leaves);
}

function leafOf(accountId: number): NavTreeNodeDto | undefined {
  return leaves(groupNode(CREDIT_CARD_GROUP)).find((l) => l.account_id === accountId);
}

const created: number[] = [];

afterAll(() => {
  for (const id of created) deleteTempCardMaster(id);
});

/** A last statement long before today's facturación: the card stopped billing (no plan outstanding). */
function lastStatementLongAgo(accountId: number, pdf: string): void {
  db.prepare(
    `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, currency)
     VALUES (?, 'santander', ?, '20/02/2024', '21/01/2024', '20/02/2024', 'clp')`
  ).run(accountId, pdf);
}

function panelLeafOf(accountId: number): NavTreeNodeDto | undefined {
  const root = getNetWorthNavGroupNodeWithLiabilities({ includeChartInactiveAccounts: true });
  if (root == null) throw new Error("no panel tree");
  const group = (function find(n: NavTreeNodeDto): NavTreeNodeDto | null {
    if (n.slug === CREDIT_CARD_GROUP) return n;
    for (const c of n.children) {
      const hit = find(c);
      if (hit) return hit;
    }
    return null;
  })(root);
  if (group == null) throw new Error(`no ${CREDIT_CARD_GROUP} in the panel tree`);
  return leaves(group).find((l) => l.account_id === accountId);
}

function cardInGroup(key: string, last4: string): number {
  const id = createTempCardMaster({ issuer: "santander", last4, key });
  created.push(id);
  const group = db.prepare(`SELECT id FROM liability_groups WHERE slug = ?`).get(CREDIT_CARD_GROUP) as { id: number };
  db.prepare(
    `INSERT INTO liability_group_items (group_id, item_kind, account_id, sort_order) VALUES (?, 'account', ?, 99)`
  ).run(group.id, id);
  return id;
}

describe("the nav's credit-card leaves state whether the group page's lanes draw them", () => {
  it("the Vitest person's flagged leaves are the lanes' cards the nav lists", () => {
    const navLeaves = leaves(groupNode(CREDIT_CARD_GROUP));
    expect(navLeaves.length).toBeGreaterThan(0);
    const laneIds = new Set(ccGroupLanesResponse(CREDIT_CARD_GROUP, "clp").cards.map((c) => c.account_id));
    for (const leaf of navLeaves) {
      expect(typeof leaf.has_cc_lane).toBe("boolean");
      expect(leaf.has_cc_lane).toBe(laneIds.has(leaf.account_id!));
    }
  });

  it("a card that bills is true, a card that stopped billing but still owes is false", () => {
    const billing = cardInGroup("vitest-cc-lane-billing", "0961");
    const owing = cardInGroup("vitest-cc-lane-owing", "0962");
    lastStatementLongAgo(owing, "vitest-cc-lane-owing.pdf");
    // A revolving balance on its last close: the card still owes it.
    db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, '2024-02-20', 150000, 'clp')`).run(
      owing
    );
    clearAggregationCache();
    expect(cardStoppedBilling(billing)).toBe(false);
    expect(cardStoppedBilling(owing)).toBe(true);
    expect(cardIdleSettled(owing)).toBe(false);

    expect(leafOf(billing)?.has_cc_lane).toBe(true);
    // Stopped by the statement-age rule but owing: in the nav, without a lane.
    expect(leafOf(owing)?.has_cc_lane).toBe(false);
  });

  it("a node that is not a credit-card leaf carries no flag", () => {
    const card = groupNode(CREDIT_CARD_GROUP);
    expect(card).not.toHaveProperty("has_cc_lane");
    const mortgage = groupNode(MORTGAGE_GROUP);
    for (const node of [mortgage, ...leaves(mortgage)]) expect(node).not.toHaveProperty("has_cc_lane");
  });
});

describe("a card leaves the nav when retired, or when it stopped billing and owes nothing; the panel keeps it", () => {
  it("a card that bills is in the nav and the panel tree", () => {
    const billing = cardInGroup("vitest-cc-nav-billing", "0971");
    clearAggregationCache();
    expect(leafOf(billing)).toBeDefined();
    expect(panelLeafOf(billing)).toBeDefined();
  });

  it("a card that stopped billing and owes nothing leaves the nav, stays a member, shows in the panel tree", () => {
    const idle = cardInGroup("vitest-cc-nav-idle", "0972");
    lastStatementLongAgo(idle, "vitest-cc-nav-idle.pdf");
    db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, '2024-02-20', 0, 'clp')`).run(idle);
    clearAggregationCache();
    expect(cardStoppedBilling(idle)).toBe(true);
    expect(cardIdleSettled(idle)).toBe(true);
    expect(leafOf(idle)).toBeUndefined();
    expect(groupNode(CREDIT_CARD_GROUP).member_account_ids).toContain(idle);
    expect(panelLeafOf(idle)).toBeDefined();
  });

  it("a retired card leaves the nav and shows in the panel tree", () => {
    const retired = cardInGroup("vitest-cc-nav-retired", "0973");
    db.prepare(`UPDATE credit_card_account_config SET nav_retired = 1 WHERE account_id = ?`).run(retired);
    clearAggregationCache();
    expect(leafOf(retired)).toBeUndefined();
    expect(groupNode(CREDIT_CARD_GROUP).member_account_ids).toContain(retired);
    expect(panelLeafOf(retired)).toBeDefined();
  });

  it("a superseded card (no group item) shows in the panel tree, under its successor's group, once", () => {
    const successor = cardInGroup("vitest-cc-nav-successor", "0974");
    const superseded = createTempCardMaster({ issuer: "santander", last4: "0975", key: "vitest-cc-nav-superseded" });
    created.push(superseded);
    db.prepare(`UPDATE credit_card_account_config SET superseded_target_last4 = '0974' WHERE account_id = ?`).run(superseded);
    clearAggregationCache();
    expect(leafOf(successor)).toBeDefined();
    expect(leafOf(superseded)).toBeUndefined();
    const root = getNetWorthNavGroupNodeWithLiabilities({ includeChartInactiveAccounts: true })!;
    const hits = leaves(root).filter((l) => l.account_id === superseded);
    expect(hits).toHaveLength(1);
    expect(panelLeafOf(superseded)).toBeDefined();
  });
});
