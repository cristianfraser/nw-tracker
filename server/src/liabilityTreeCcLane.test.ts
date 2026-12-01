import { afterAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { cardStoppedBilling } from "./cards/lifecycle.js";
import { ccGroupLanesResponse } from "./ccGroupLanes.js";
import { getLiabilitiesNavChildren, type NavTreeNodeDto } from "./liabilityTree.js";
import { clearAggregationCache } from "./cacheRegistry.js";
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

  it("a card that bills is true, a card that stopped billing is false", () => {
    const billing = cardInGroup("vitest-cc-lane-billing", "0961");
    const stopped = cardInGroup("vitest-cc-lane-stopped", "0962");
    // A last statement long before today's facturación and nothing owed: the card stopped billing.
    db.prepare(
      `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, currency)
       VALUES (?, 'santander', 'vitest-cc-lane-stopped.pdf', '20/02/2024', '21/01/2024', '20/02/2024', 'clp')`
    ).run(stopped);
    clearAggregationCache();
    expect(cardStoppedBilling(billing)).toBe(false);
    expect(cardStoppedBilling(stopped)).toBe(true);

    expect(leafOf(billing)?.has_cc_lane).toBe(true);
    expect(leafOf(stopped)?.has_cc_lane).toBe(false);
  });

  it("a node that is not a credit-card leaf carries no flag", () => {
    const card = groupNode(CREDIT_CARD_GROUP);
    expect(card).not.toHaveProperty("has_cc_lane");
    const mortgage = groupNode(MORTGAGE_GROUP);
    for (const node of [mortgage, ...leaves(mortgage)]) expect(node).not.toHaveProperty("has_cc_lane");
  });
});
