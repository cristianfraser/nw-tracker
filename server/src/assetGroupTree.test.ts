import { describe, expect, it } from "vitest";
import {
  assetGroupBySlug,
  ensureChildAssetGroupId,
  dashboardBucketForAssetGroupSlug,
  leafAssetGroupIdForKindSlug,
  leafAssetGroupIdsUnder,
  leafAssetGroupSlugForKindSlug,
  listAccountsForBucketSlug,
} from "./assetGroupTree.js";
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { db } from "./db.js";
import { rolledBack } from "./ingestReceiver.js";

describe("a bucket created for a document's account", () => {
  const PARENT = "vitest_order_parent";
  const created = (children: readonly string[], arranged: readonly string[] = []) =>
    rolledBack(() => {
      const parent = Number(db.prepare(`INSERT INTO asset_groups (slug, label, sort_order) VALUES (?, ?, 999)`).run(PARENT, PARENT).lastInsertRowid);
      arranged.forEach((c, i) => db.prepare(`INSERT INTO asset_groups (slug, label, sort_order, parent_id) VALUES (?, ?, ?, ?)`).run(`${PARENT}__${c}`, c, i + 1, parent));
      for (const c of children) ensureChildAssetGroupId(PARENT, c, c.toUpperCase());
      return db.prepare(`SELECT label FROM asset_groups WHERE parent_id = ? ORDER BY sort_order, id`).pluck().all(parent);
    });

  it("stands by its ticker among its siblings, whichever document came first", () => {
    for (const order of [["b", "a", "c"], ["c", "b", "a"], ["a", "c", "b"]]) expect(created(order)).toEqual(["A", "B", "C"]);
  });

  it("goes before the first ticker after it although the one before has the same place", () => {
    const order = rolledBack(() => {
      const parent = Number(db.prepare(`INSERT INTO asset_groups (slug, label, sort_order) VALUES (?, ?, 999)`).run(PARENT, PARENT).lastInsertRowid);
      for (const c of ["a", "c"]) db.prepare(`INSERT INTO asset_groups (slug, label, sort_order, parent_id) VALUES (?, ?, 1, ?)`).run(`${PARENT}__${c}`, c.toUpperCase(), parent);
      ensureChildAssetGroupId(PARENT, "b", "B");
      return db.prepare(`SELECT label FROM asset_groups WHERE parent_id = ? ORDER BY sort_order, slug`).pluck().all(parent);
    });
    expect(order).toEqual(["A", "B", "C"]);
  });

  it("leaves one order after seeded buckets that stand in another, whose places stay", () => {
    for (const order of [["d", "a", "z", "n"], ["z", "n", "d", "a"], ["n", "a", "d", "z"]]) {
      expect(created(order, ["s", "v", "m", "c"])).toEqual(["s", "v", "m", "A", "c", "D", "N", "Z"]);
    }
  });
});

describe("assetGroupTree", () => {
  it("has nested brokerage leaves after migration", () => {
    expect(assetGroupBySlug("brokerage_acciones")).toBeTruthy();
    const leaves = leafAssetGroupIdsUnder("brokerage");
    expect(leaves.length).toBeGreaterThanOrEqual(3);
  });

  it("walks asset_groups tree to dashboard parent buckets", () => {
    expect(dashboardBucketForAssetGroupSlug("brokerage_acciones")).toBe("brokerage");
    expect(dashboardBucketForAssetGroupSlug("retirement_apv_a")).toBe("retirement");
    expect(dashboardBucketForAssetGroupSlug("cash_eqs")).toBe("cash_eqs");
    expect(dashboardBucketForAssetGroupSlug("cash_eqs__cash_savings")).toBe("cash_eqs");
    expect(dashboardBucketForAssetGroupSlug("cash_eqs__checking_accounts")).toBe("cash_eqs");
    expect(dashboardBucketForAssetGroupSlug("cash_eqs__fondo_reserva")).toBe("cash_eqs");
    expect(dashboardBucketForAssetGroupSlug("cash_eqs__cuenta_corriente")).toBe("cash_eqs");
  });

  it("lists acciones tab accounts from portfolio brokerage_acciones group", () => {
    const rows = listAccountsForBucketSlug("brokerage_acciones");
    const slugs = new Set(rows.map((r) => r.bucket_slug));
    for (const s of slugs) {
      expect(s === "brokerage_acciones" || s.startsWith("brokerage_acciones__")).toBe(true);
    }
  });

  it("resolves afc kind to leaf bucket, not retirement_afp_afc parent", () => {
    expect(leafAssetGroupSlugForKindSlug("afc")).toBe("retirement_afp_afc__afc");
    expect(leafAssetGroupSlugForKindSlug("afp")).toBe("retirement_afp_afc__afp");
    expect(leafAssetGroupIdForKindSlug("afc")).toBeGreaterThan(0);
  });

  it("kind apv alone ties to one leaf — APV régimen uses explicit leaf slugs in fintualCertV2", () => {
    const apvLeaf = leafAssetGroupSlugForKindSlug("apv");
    expect(apvLeaf === "retirement_apv_a__apv" || apvLeaf === "retirement_apv_b__apv").toBe(
      true
    );
  });

  it("lists AFP + AFC from retirement_afp_afc portfolio group", () => {
    const rows = listAccountsForBucketSlug("retirement_afp_afc");
    const kinds = rows.map((r) => accountKindSlugForAccountId(r.account_id));
    expect(kinds).toContain("afp");
    expect(kinds).toContain("afc");
  });
});
