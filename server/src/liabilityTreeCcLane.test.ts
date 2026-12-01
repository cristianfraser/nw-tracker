import { addCalendarMonths } from "nw-tracker-contracts";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { cardIdleSettled } from "./cards/idleSettled.js";
import { cardStoppedBilling } from "./cards/lifecycle.js";
import { ccGroupLanesResponse } from "./ccGroupLanes.js";
import { getLiabilitiesNavChildren, type NavTreeNodeDto } from "./liabilityTree.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { coverageDebtBuckets } from "./coverageDebtBuckets.js";
import { pageChartPlan } from "./groupChartBuckets.js";
import { orderGroupTabRowsBucketMajor } from "./groupTabOrdering.js";
import { liveCreditCardOutstandingClp } from "./ccInstallmentLedgerDb.js";
import { getLiabilitiesNavRootNode, getNavChartGroupNodeBySlug, getNetWorthNavGroupNodeWithLiabilities } from "./navTree.js";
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

/** A stopped card (last statement long ago) with no other evidence: what each test adds decides the verdict. */
function stoppedCard(key: string, last4: string): number {
  const id = cardInGroup(key, last4);
  lastStatementLongAgo(id, `${key}.pdf`);
  return id;
}

function valuation(accountId: number, ymd: string, value: number): void {
  db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, ?, ?, 'clp')`).run(
    accountId,
    ymd,
    value
  );
}

function ownedAnchor(accountId: number, ymd: string, currency: "clp" | "usd", amount: number): void {
  db.prepare(`INSERT INTO cc_owed_anchors (account_id, as_of_date, currency, amount) VALUES (?, ?, ?, ?)`).run(
    accountId,
    ymd,
    currency,
    amount
  );
}

describe("«owes nothing» is a positive finding of the owed walk", () => {
  it("a stopped card with statements but no anchor and no valuation stays in the nav", () => {
    const unknown = stoppedCard("vitest-cc-idle-unknown", "0981");
    clearAggregationCache();
    expect(cardStoppedBilling(unknown)).toBe(true);
    expect(cardIdleSettled(unknown)).toBe(false);
    expect(leafOf(unknown)).toBeDefined();
  });

  it("a stopped card in credit stays in the nav", () => {
    const inCredit = stoppedCard("vitest-cc-idle-credit", "0982");
    valuation(inCredit, "2024-02-20", -5_000);
    clearAggregationCache();
    expect(cardIdleSettled(inCredit)).toBe(false);
    expect(leafOf(inCredit)).toBeDefined();
  });

  it("a stopped card whose frame and foreign sub-balances are both zero leaves the nav", () => {
    const settled = stoppedCard("vitest-cc-idle-both-zero", "0983");
    ownedAnchor(settled, "2024-02-20", "clp", 0);
    ownedAnchor(settled, "2024-02-20", "usd", 0);
    clearAggregationCache();
    expect(cardIdleSettled(settled)).toBe(true);
    expect(leafOf(settled)).toBeUndefined();
  });

  it("a stopped card that owes nothing in its frame but owes dollars stays in the nav", () => {
    const owesUsd = stoppedCard("vitest-cc-idle-usd-owed", "0984");
    ownedAnchor(owesUsd, "2024-02-20", "clp", 0);
    ownedAnchor(owesUsd, "2024-02-20", "usd", 12.5);
    clearAggregationCache();
    expect(cardIdleSettled(owesUsd)).toBe(false);
    expect(leafOf(owesUsd)).toBeDefined();
  });

  it("a stopped card with settled plans whose only anchor is today reads the walk, never a live input", () => {
    const today = chileCalendarTodayYmd();
    // Dated inside the Vitest person's market window: the last statement four months back.
    const month = (back: number) => addCalendarMonths(today.slice(0, 7), -back);
    const ddmm = (ym: string, day: string) => `${day}/${ym.slice(5, 7)}/${ym.slice(0, 4)}`;
    const settled = cardInGroup("vitest-cc-idle-today-anchor", "0985");
    const statement = db.prepare(
      `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, pay_by, currency)
       VALUES (?, 'santander', ?, ?, ?, ?, ?, ?)`
    );
    // Its last facturación, in pesos and in dollars, states a pay-by still ahead: the billing bundle
    // prices its dollars at today's live rate (the input `dbStateMemo` refuses).
    const payByAhead = ddmm(addCalendarMonths(today.slice(0, 7), 1), "15");
    for (const currency of ["clp", "usd"]) {
      statement.run(
        settled,
        `vitest-cc-idle-today-${currency}.pdf`,
        ddmm(month(4), "20"),
        ddmm(month(5), "21"),
        ddmm(month(4), "20"),
        payByAhead,
        currency
      );
    }
    db.prepare(
      `INSERT INTO cc_installment_purchases (
         account_id, card_group, canonical_row_id, dedupe_key, parser_row_id_sample, source_pdf_sample,
         purchase_date, total_amount, currency, cuotas_totales, merchant, description_merged, matched_baseline_purchase_id, source
       ) VALUES (?, 'A', 'vitest-cc-idle-today-plan', NULL, NULL, NULL, ?, 30000, 'clp', 3, 'VITEST IDLE', 'VITEST IDLE', NULL, 'pdf')`
    ).run(settled, `${month(8)}-01`);
    const pid = (
      db.prepare(`SELECT id FROM cc_installment_purchases WHERE account_id = ?`).get(settled) as { id: number }
    ).id;
    const pay = db.prepare(
      `INSERT INTO cc_installment_payments (
         purchase_id, pay_by_date, statement_date, statement_period_month, source_pdf, amount, currency, cuota_current, cuota_total, parser_row_id
       ) VALUES (?, ?, ?, ?, 'vitest-cc-idle-today.pdf', 10000, 'clp', ?, 3, NULL)`
    );
    for (const [i, back] of [7, 6, 5].entries()) {
      pay.run(pid, `${month(back - 1)}-10`, ddmm(month(back), "20"), month(back), i + 1);
    }
    valuation(settled, today, 0);
    clearAggregationCache();
    expect(liveCreditCardOutstandingClp(settled, "clp")).toBe(0);
    expect(cardStoppedBilling(settled)).toBe(true);
    // Memoized under `dbStateMemo`, which throws if the build reads a live input.
    expect(() => cardIdleSettled(settled)).not.toThrow();
    expect(cardIdleSettled(settled)).toBe(true);
    expect(() => getLiabilitiesNavRootNode()).not.toThrow();
    expect(leafOf(settled)).toBeUndefined();
  });
});

describe("an idle card leaves the sidebar only: the chart tree and its readers keep it", () => {
  function chartView(memberIds: readonly number[]) {
    const node = getNavChartGroupNodeBySlug(CREDIT_CARD_GROUP);
    if (node == null) throw new Error("no chart node");
    const plan = pageChartPlan(node);
    if (plan?.kind !== "liabilities") throw new Error("the credit-card group has no liabilities chart plan");
    const p = plan.plan;
    const rootNode = getNavChartGroupNodeBySlug("liabilities")!;
    const rootIds = rootNode.member_account_ids ?? [];
    const rows = memberIds.map((id) => ({ account_id: id, name: `#${id}` }));
    return {
      leaves: leaves(node).map((l) => l.account_id),
      members: node.member_account_ids,
      keys: p.orderedKeys,
      meta: p.meta,
      buckets: memberIds.map((id) => p.idToBucket(id)),
      coverage: coverageDebtBuckets("liabilities", rootIds).map((b) => [b.meta.dataKey, b.accountIds]),
      groupCoverage: coverageDebtBuckets(CREDIT_CARD_GROUP, memberIds).map((b) => [b.meta.dataKey, b.accountIds]),
      order: orderGroupTabRowsBucketMajor(rows, CREDIT_CARD_GROUP).map((r) => r.account_id),
    };
  }

  it("chart buckets and coverage buckets are the same before and after a card becomes idle", () => {
    const today = chileCalendarTodayYmd();
    const [y, m, d] = today.split("-");
    const card = cardInGroup("vitest-cc-chart-idle", "0991");
    // Owes nothing throughout (a walk anchor, not a valuation: a zero valuation tail would stop it
    // billing by itself); a statement closing today keeps it billing.
    ownedAnchor(card, "2024-02-20", "clp", 0);
    lastStatementLongAgo(card, "vitest-cc-chart-idle-old.pdf");
    db.prepare(
      `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, currency)
       VALUES (?, 'santander', 'vitest-cc-chart-idle-recent.pdf', ?, ?, ?, 'clp')`
    ).run(card, `${d}/${m}/${y}`, `${d}/${m}/${y}`, `${d}/${m}/${y}`);
    clearAggregationCache();
    expect(cardIdleSettled(card)).toBe(false);
    expect(leafOf(card)).toBeDefined();
    const members = groupNode(CREDIT_CARD_GROUP).member_account_ids ?? [];
    const before = chartView(members);
    expect(before.leaves).toContain(card);

    db.prepare(`DELETE FROM cc_statements WHERE account_id = ? AND source_pdf = 'vitest-cc-chart-idle-recent.pdf'`).run(card);
    clearAggregationCache();
    expect(cardIdleSettled(card)).toBe(true);
    expect(leafOf(card)).toBeUndefined();
    expect(chartView(members)).toEqual(before);
  });
});

describe("the panel tree survives a superseded card with no credit-card group to sit in", () => {
  it("leaves the card out of the tree (the panel lists it under «Not in the tree») instead of throwing", () => {
    const rollback = new Error("rollback");
    let leafIds: (number | null)[] = [];
    let superseded = 0;
    expect(() =>
      db.transaction(() => {
        superseded = createTempCardMaster({ issuer: "santander", last4: "0995", key: "vitest-cc-nav-no-group" });
        db.prepare(`UPDATE credit_card_account_config SET superseded_target_last4 = '0996' WHERE account_id = ?`).run(
          superseded
        );
        const cardGroups = `SELECT id FROM liability_groups WHERE liability_kind = 'credit_card'`;
        db.prepare(`DELETE FROM liability_group_items WHERE group_id IN (${cardGroups}) OR child_group_id IN (${cardGroups})`).run();
        db.prepare(`DELETE FROM liability_groups WHERE liability_kind = 'credit_card'`).run();
        const root = getNetWorthNavGroupNodeWithLiabilities({ includeChartInactiveAccounts: true });
        if (root == null) throw new Error("no panel tree");
        leafIds = leaves(root).map((l) => l.account_id);
        throw rollback;
      })()
    ).toThrow(rollback);
    expect(superseded).toBeGreaterThan(0);
    expect(leafIds.length).toBeGreaterThan(0);
    expect(leafIds).not.toContain(superseded);
    clearAggregationCache();
    expect(groupNode(CREDIT_CARD_GROUP)).toBeDefined();
  });
});
