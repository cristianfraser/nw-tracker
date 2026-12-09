import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodesOrThrowsOwnError, mutated } from "../test/jsonMutation.js";
import { racionalDividendRecord, racionalMovementsListPage, racionalTradeFill, racionalWithdrawalLiquidation, stagedRowFromListRow } from "./appData.js";
import { normalizeRacionalListRowKey, racionalListRowKey, racionalRowToMovements, type RacionalScrapedRow } from "./movements.js";

// Allowed errors: a plain `Error` naming «Racional …» (a row with no list identity, an unmapped
// kind, an unreadable amount). A staged crawl file (`movements-<stamp>.json`) is read with a bare
// `JSON.parse` (JSON_PARSE_PENDING), so each row is fed values of any shape.

const LIST = {
  userId: "test-user",
  nextCursor: null,
  data: [
    { id: "20300109_TSTA_0.5_X.1", type: "dividend", status: "complete", label: "Dividendo TSTA", amountFormatted: "USD 8,50", currency: "USD", createdAt: "2030-01-09T12:00:00.000Z", assetId: "TSTA" },
    { id: "X.buy-1", type: "stock_buy", status: "complete", label: "Compra TSTA", amountFormatted: "USD 1.000,00", currency: "USD", createdAt: "2030-01-08T01:30:00.000Z", assetId: "TSTA" },
    { id: "u_2030-01-05T15:00:00.000Z_P1_123456", type: "withdrawal", status: "complete", label: "Retiro", amountFormatted: "CLP 123.456", currency: "CLP", createdAt: "2030-01-05T15:00:00.000Z" },
    { id: "202912", type: "commission", status: "complete", label: "Comisión", amountFormatted: "CLP 1.234", currency: "CLP", createdAt: "2030-01-07T00:00:00.000Z" },
  ],
};
const DIVIDEND = { id: "20300109_TSTA_0.5_X.1", grossAmount: 10, taxAmount: -1.5, netAmount: 8.5, assetId: "TSTA", createdAt: "2030-01-09T15:00:00.000Z" };
const TRADE = {
  movementId: "X.buy-1",
  assetId: "TSTA",
  details: { sections: [[{ title: "Acciones", value: "2,50000000" }, { title: "Precio ejecutado", value: "USD 400,00" }, { title: "Comisión", value: "USD 0,00" }]] },
};
const LIQUIDATION = {
  movementId: "u_2030-01-05T15:00:00.000Z_P1_123456",
  type: "portfolio_sell",
  progress: [{ type: "portfolio_sold", date: "05/01/2030 12:03" }],
  portfolioData: { estimatedAssets: [{ assetId: "TESTETF", shares: "100", amount: "CLP 120.000", sharePriceFormatted: "CLP 1.200,00" }], cashRemainder: "CLP 3.456" },
};

/** The rows the crawl stages: list rows with the detail answer's reading attached. */
function stagedRows(): RacionalScrapedRow[] {
  const [dividend, buy, retiro, commission] = racionalMovementsListPage(LIST).rows.map(stagedRowFromListRow);
  return [
    { ...dividend!, detail_status: "opened", dividend: racionalDividendRecord(DIVIDEND, DIVIDEND.id) },
    { ...buy!, detail_status: "opened", fill: racionalTradeFill(TRADE, "X.buy-1") },
    { ...retiro!, detail_status: "opened", liquidation: racionalWithdrawalLiquidation(LIQUIDATION, LIQUIDATION.movementId) },
    commission!,
  ];
}
const ROWS = stagedRows();
// The rule: a staged row (or a liquidation inside it) either decodes into well-formed movements or
// throws «Racional …». Never a NaN amount, never a day that is no YYYY-MM-DD string.
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const stagedValues = fc.oneof(fc.jsonValue(), fc.constantFrom(null, false, 0, NaN));
const rowObjects = fc.oneof(
  stagedValues,
  fc.dictionary(fc.string({ maxLength: 10 }), fc.jsonValue()),
  fc.oneof(...ROWS.map((row) => mutated(row)))
);
/** The withdrawal row of the fixtures with its liquidation replaced by any value. */
const liquidationRows = fc.oneof(stagedValues, mutated(ROWS[2]?.liquidation)).map((liquidation) => ({ ...ROWS[2], liquidation }));
/** Rows whose list day is any value: a day string or not. */
const dayRows = fc.oneof(stagedValues, fc.constantFrom("2030-01-05", "abc", "05/01", "")).map((occurred_on) => ({ ...ROWS[1], occurred_on }));
const asRow = (doc: unknown): RacionalScrapedRow => doc as RacionalScrapedRow;

describe("Racional staged rows", () => {
  it("decode the valid synthetic rows (the properties' starting point)", () => {
    expect(ROWS.flatMap(racionalRowToMovements).length).toBeGreaterThanOrEqual(5);
  });

  it("racionalRowToMovements decodes or throws its own error, and every movement it books is well-formed", () => {
    fc.assert(
      fc.property(fc.oneof(rowObjects, liquidationRows, dayRows), (row) =>
        decodesOrThrowsOwnError(
          () => racionalRowToMovements(asRow(row)),
          (movements) => {
            for (const m of movements) {
              expect(typeof m.occurred_on).toBe("string");
              expect(m.occurred_on).toMatch(ISO_DAY);
              expect(Number.isFinite(m.amount)).toBe(true);
              expect(m.price == null || Number.isFinite(m.price)).toBe(true);
              expect(m.movement_id).not.toBe("");
            }
          }
        )
      )
    );
  });

  it("racionalListRowKey decodes or throws its own error", () => {
    fc.assert(
      fc.property(rowObjects, (row) =>
        decodesOrThrowsOwnError(
          () => racionalListRowKey(asRow(row)),
          (key) => expect(typeof key).toBe("string")
        )
      )
    );
  });

  it("normalizeRacionalListRowKey answers text for any stored key", () => {
    // A stored cursor is text; an object key with its own `toString` («{"toString": ""}») would die
    // with `Cannot convert object to primitive value`, which no cursor file holds, so scalars only.
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null)), (key) => {
        expect(typeof normalizeRacionalListRowKey(key as string)).toBe("string");
      })
    );
  });
});
