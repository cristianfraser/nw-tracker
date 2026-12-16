import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountValueAt } from "./accountValue.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { writeCcOwedAnchor } from "./ccCreditCardValuations.js";
import { buildCcGlanceForAccount } from "./ccGlance.js";
import { ccGroupLanesResponse } from "./ccGroupLanes.js";
import { createManualCcInstallmentPurchase } from "./ccInstallmentManual.js";
import { ccOwedByCurrencyAtYmd, ccOwedNativeValueClp } from "./ccOwedWalk.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { CREDIT_CARD_GROUP_SLUG } from "./liabilitiesGlance.js";
import { linkedCreditCardClpForCashCardAsOf } from "./liabilityTree.js";
import { latestCreditCardDisplayedBalance } from "./valuationLatest.js";
import { convertValue } from "./valueConvert.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";
import { toMinorIn } from "./displayUnits.js";

/**
 * A card's owed walk starts from zero on the eve of its opening (its first line or plan), whatever
 * its billing frame: a dollar card (`lonestar`) and a euro card (`euronova`) with a cuota plan and no
 * statement yet owe the plan from its purchase day — their value in every unit, the cash netting,
 * the glance and the group lane read it — and a first anchor dated today reads the walk, never the
 * stored row.
 */

const TODAY = chileCalendarTodayYmd();
const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const PURCHASE = addDays(TODAY, -3);
const BETWEEN = addDays(TODAY, -2);
const BEFORE = addDays(TODAY, -5);
const UNITS = ["clp", "usd", "eur"] as const;
const KEY = "vitest-walk-from-opening";

const CARDS = [
  { issuer: "lonestar" as const, currency: "usd", last4: "7721", total: 300.3, id: 0, valueBefore: 0 },
  { issuer: "euronova" as const, currency: "eur", last4: "7722", total: 240.6, id: 0, valueBefore: 0 },
];
let groupItemIds: number[] = [];

beforeAll(() => {
  const ccGroup = (db.prepare(`SELECT id FROM liability_groups WHERE slug = ?`).get(CREDIT_CARD_GROUP_SLUG) as { id: number }).id;
  // The cash netting before the cards exist (the Vitest person's own cards).
  for (const c of CARDS) c.valueBefore = linkedCreditCardClpForCashCardAsOf(BETWEEN);
  for (const c of CARDS) {
    c.id = createTempCardMaster({ issuer: c.issuer, last4: c.last4, key: `${KEY}-${c.issuer}` });
    db.prepare(`INSERT INTO credit_card_cupos (account_id, currency, amount_minor) VALUES (?, ?, ?)`).run(c.id, c.currency, toMinorIn(5000, c.currency));
    groupItemIds.push(
      Number(
        db
          .prepare(`INSERT INTO liability_group_items (group_id, item_kind, account_id, sort_order) VALUES (?, 'account', ?, 990)`)
          .run(ccGroup, c.id).lastInsertRowid
      )
    );
    createManualCcInstallmentPurchase(c.id, {
      purchase_date: PURCHASE,
      total_amount: c.total,
      currency: c.currency,
      cuotas_totales: 3,
      merchant: "VITEST WALK FROM OPENING",
    });
  }
  clearAggregationCache();
});

afterAll(() => {
  for (const id of groupItemIds) db.prepare(`DELETE FROM liability_group_items WHERE id = ?`).run(id);
  for (const c of CARDS) if (c.id) deleteTempCardMaster(c.id);
  clearAggregationCache();
});

describe("a non-peso card's walk starts from zero at its opening", () => {
  for (const c of CARDS) {
    describe(`${c.issuer} (${c.currency})`, () => {
      it("owes nothing before its first plan, the plan from its purchase day", () => {
        expect(ccOwedByCurrencyAtYmd(c.id, BEFORE)).toBeNull();
        expect(ccOwedByCurrencyAtYmd(c.id, BETWEEN)!.owed).toEqual({ [c.currency]: c.total });
      });

      it("is worth the plan in pesos, dollars and euros", () => {
        for (const unit of UNITS) {
          const expected = unit === c.currency ? c.total : convertValue(c.total, c.currency, unit, BETWEEN, "debt")!;
          expect(accountValueAt(c.id, BETWEEN, unit)!.value).toBeCloseTo(expected, unit === "clp" ? 0 : 6);
        }
      });

      it("reads the plan's debt today: glance and lane", () => {
        const glance = buildCcGlanceForAccount(c.id)!;
        expect(glance.billing_currency).toBe(c.currency);
        expect(glance.sides[0]).toMatchObject({ currency: c.currency, used: c.total });
        const lane = ccGroupLanesResponse(CREDIT_CARD_GROUP_SLUG, c.currency).cards.find((l) => l.account_id === c.id)!;
        expect(lane.owed).toEqual([{ currency: c.currency, amount: c.total }]);
      });
    });
  }

  it("nets both cards' plans from the cash bucket on a day between purchase and first close", () => {
    const owedClp = CARDS.reduce((a, c) => a + ccOwedNativeValueClp({ [c.currency]: c.total }, BETWEEN)!, 0);
    expect(linkedCreditCardClpForCashCardAsOf(BETWEEN) - CARDS[0]!.valueBefore).toBeCloseTo(owedClp, 0);
  });

  it("on a first close dated today reads the walk, not the stored row", () => {
    const c = CARDS[0]!;
    // A first anchor today (its peso row deliberately off): today is walked from the opening eve.
    writeCcOwedAnchor(c.id, TODAY, { [c.currency]: c.total });
    db.prepare(`INSERT OR REPLACE INTO valuations (account_id, as_of_date, value, currency) VALUES (?, ?, 1, 'clp')`).run(c.id, TODAY);
    clearAggregationCache();
    const shown = latestCreditCardDisplayedBalance(c.id, TODAY)!;
    expect(shown.value_clp).toBe(ccOwedNativeValueClp({ [c.currency]: c.total }, TODAY));
  });
});
