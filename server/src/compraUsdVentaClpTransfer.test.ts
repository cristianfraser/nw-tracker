import { foreignCashBalanceAt } from "./foreignCashAccounts.js";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { toMinorIn } from "./displayUnits.js";
import { db } from "./db.js";
import { ensureChildAssetGroupId } from "./assetGroupTree.js";
import { overrideFxDaily } from "./test/fxDailyFixture.js";
import { validateMovementCreate, type AccountRow } from "./movementUnitsPolicy.js";
import { getMergedDepositInflowEventsForAccount } from "./accountDeposits.js";
import { clpCashBalanceClpAt } from "./clpCashAccounts.js";

const FIXTURE_USD = "vitest-compra-usd";
const FIXTURE_CLP = "vitest-compra-clp";
const FIXTURE_NOTE = "vitest-compra-transfer";
const CLP_LEAF_SLUG = "cash_eqs__cash_savings__vitest_compra_clp__clp";

const DATE = "2026-07-01";
const CLP_SPENT = 5_000_000;
const USD_BOUGHT = 5848.04;

function insertTransfer(v: {
  from_account_id: number;
  to_account_id: number;
  amount: number;
  currency: string;
  counter_amount: number | null;
  counter_currency: string | null;
  occurred_on: string;
  flow_kind: string | null;
}): number {
  return Number(
    db
      .prepare(
        `INSERT INTO movements (
           account_id, from_account_id, to_account_id, amount_minor, currency,
           counter_amount_minor, counter_currency, occurred_on, note,
           units_delta, flow_kind
         ) VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
      )
      .run(
        v.from_account_id,
        v.to_account_id,
        toMinorIn(v.amount, v.currency),
        v.currency,
        v.counter_amount == null ? null : toMinorIn(v.counter_amount, v.counter_currency!),
        v.counter_currency,
        v.occurred_on,
        FIXTURE_NOTE,
        v.flow_kind
      ).lastInsertRowid
  );
}

let restoreFx: (() => void) | null = null;

describe("fx_exchange with a CLP source counterpart", () => {
  let usdId = 0;
  let clpId = 0;
  let usdAccountRow: AccountRow;
  let clpAccountRow: AccountRow;

  beforeAll(() => {
    const usdLeaf = db
      .prepare(`SELECT id, slug FROM asset_groups WHERE slug = 'cash_eqs__cash_savings__usd'`)
      .get() as { id: number; slug: string } | undefined;
    if (!usdLeaf) return;
    // A prefixed CLP cash leaf (kind = last slug segment) under Efectivo › Cash savings.
    const clpLeaf = {
      id: ensureChildAssetGroupId("cash_eqs__cash_savings", "vitest_compra_clp__clp", "Vitest compra clp").id,
      slug: CLP_LEAF_SLUG,
    };

    db.prepare(`DELETE FROM movements WHERE note = ?`).run(FIXTURE_NOTE);
    db.prepare(`DELETE FROM accounts WHERE name IN (?, ?)`).run(FIXTURE_USD, FIXTURE_CLP);

    const ins = db.prepare(`INSERT INTO accounts (asset_group_id, name) VALUES (?, ?)`);
    usdId = Number(ins.run(usdLeaf.id, FIXTURE_USD).lastInsertRowid);
    clpId = Number(ins.run(clpLeaf.id, FIXTURE_CLP).lastInsertRowid);
    usdAccountRow = { bucket_slug: usdLeaf.slug, group_slug: usdLeaf.slug };
    clpAccountRow = { bucket_slug: clpLeaf.slug, group_slug: clpLeaf.slug };

    restoreFx = overrideFxDaily([[DATE, 935]]);

    // Seed the CLP account with an opening balance so it has funds to spend.
    db.prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, ?, 'clp', '2026-06-01', ?)`
    ).run(clpId, 8_000_000, FIXTURE_NOTE);
  });

  afterAll(() => {
    restoreFx?.();
    db.prepare(`DELETE FROM movements WHERE note = ?`).run(FIXTURE_NOTE);
    db.prepare(`DELETE FROM accounts WHERE name IN (?, ?)`).run(FIXTURE_USD, FIXTURE_CLP);
    db.prepare(`DELETE FROM asset_groups WHERE slug = ?`).run(CLP_LEAF_SLUG);
  });

  it("validates as a from-CLP → to-USD-cash transfer with both amounts", () => {
    if (!usdId || !clpId) return;
    const v = validateMovementCreate(
      usdAccountRow,
      {
        occurred_on: DATE,
        flow_kind: "fx_exchange",
        amount: -CLP_SPENT,
        currency: "clp",
        counter_amount: USD_BOUGHT,
        counter_currency: "usd",
        counterpart_account_id: clpId,
        counterpart_role: "from",
      },
      usdId
    );
    expect(v.ok).toBe(true);
    if (!v.ok || v.mode !== "transfer") return;
    expect(v.from_account_id).toBe(clpId);
    expect(v.to_account_id).toBe(usdId);
    expect(v.flow_kind).toBe("fx_exchange");
    expect(v.amount).toBe(CLP_SPENT);
    expect(v.currency).toBe("clp");
    expect(v.counter_amount).toBe(USD_BOUGHT);
    expect(v.counter_currency).toBe("usd");
  });

  it("rejects when the destination is not a USD cash account", () => {
    if (!usdId || !clpId) return;
    // current = CLP account, counterpart = USD/from → from=USD, to=CLP → to not USD cash → reject.
    const v = validateMovementCreate(
      clpAccountRow,
      {
        occurred_on: DATE,
        flow_kind: "fx_exchange",
        amount: -CLP_SPENT,
        currency: "clp",
        counter_amount: USD_BOUGHT,
        counter_currency: "usd",
        counterpart_account_id: usdId,
        counterpart_role: "from",
      },
      clpId
    );
    expect(v.ok).toBe(false);
  });

  it("debits CLP source, credits USD cash, keeps CLP deposited in step with balance", () => {
    if (!usdId || !clpId) return;

    const clpBalBefore = clpCashBalanceClpAt(clpId, "2026-12-31");
    const clpDepBefore = getMergedDepositInflowEventsForAccount(clpId).reduce((s, e) => s + e.amt, 0);
    const usdBefore = foreignCashBalanceAt(usdId, "2026-12-31");

    const v = validateMovementCreate(
      usdAccountRow,
      {
        occurred_on: DATE,
        flow_kind: "fx_exchange",
        amount: -CLP_SPENT,
        currency: "clp",
        counter_amount: USD_BOUGHT,
        counter_currency: "usd",
        counterpart_account_id: clpId,
        counterpart_role: "from",
      },
      usdId
    );
    expect(v.ok).toBe(true);
    if (!v.ok || v.mode !== "transfer") return;
    insertTransfer({
      from_account_id: v.from_account_id,
      to_account_id: v.to_account_id,
      amount: v.amount,
      currency: v.currency,
      counter_amount: v.counter_amount,
      counter_currency: v.counter_currency,
      occurred_on: v.occurred_on,
      flow_kind: v.flow_kind,
    });

    // CLP source balance drops by the pesos spent.
    expect(clpCashBalanceClpAt(clpId, "2026-12-31")).toBeCloseTo(clpBalBefore - CLP_SPENT, 0);
    // USD cash balance rises by the USD bought.
    expect(foreignCashBalanceAt(usdId, "2026-12-31") - usdBefore).toBeCloseTo(USD_BOUGHT, 6);
    // CLP deposited line drops in step with the balance — an internal conversion, not a loss.
    const clpDepAfter = getMergedDepositInflowEventsForAccount(clpId).reduce((s, e) => s + e.amt, 0);
    expect(clpDepBefore - clpDepAfter).toBeCloseTo(CLP_SPENT, 0);
  });
});
