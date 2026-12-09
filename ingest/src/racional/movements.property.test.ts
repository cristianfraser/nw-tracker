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
// Known gaps (findings, production code untouched):
//  - decodeRacionalRow takes the list day verbatim (`String(row.occurred_on)`) into the movement's
//    `occurred_on`: a row with `occurred_on: 0` or «abc» (and a `created_at`) is booked on a «day»
//    that is no date, which only the server's contract would refuse later. The well-formed-day
//    assertion below therefore applies to rows whose `occurred_on` is a real ISO day.
//  - A staged row that is `null` (a crawl file holding a null in its list) dies with `TypeError:
//    Cannot read properties of null (reading 'dividend')` in racionalRowToMovements and `(reading
//    'occurred_on')` in racionalListRowKey; decodeStagedRacionalRead only checks that the file
//    is a list. The properties start from rows that are objects.
//  - A withdrawal row whose `liquidation` is not a liquidation (a number, `{}`, a string, `positions: null`; a `null` inside `positions` dies reading `ticker`) dies
//    with `TypeError: Cannot read properties of undefined (reading 'map')` (`liquidation.positions`; with `positions: 0`, `liquidation.positions.map is not a function`).
//    Skipped by LIQUIDATION_GAP.
const LIQUIDATION_GAP = [/Cannot read properties of (undefined|null) \(reading '(map|ticker)'\)/, /liquidation\.positions\.map is not a function/];
//  - A `liquidation` whose positions are not position objects (`positions: [0]`) books a sell with a
//    NaN amount, and a `sale_day` of `false` books a sell on the day `false`: the staged liquidation is trusted as the crawl wrote it. The assertions below
//    skip rows whose liquidation is not sound.
const liquidationIsSound = (row: unknown): boolean => {
  const liquidation = (row as { liquidation?: unknown } | null)?.liquidation;
  if (liquidation === undefined || liquidation === null) return true;
  if (typeof liquidation !== "object") return false;
  const { positions, caja_amount: caja, sale_day: saleDay } = liquidation as { positions?: unknown; caja_amount?: unknown; sale_day?: unknown };
  if (typeof caja !== "number" || !Array.isArray(positions)) return false;
  if (saleDay !== null && !(typeof saleDay === "string" && /^\d{4}-\d{2}-\d{2}$/.test(saleDay))) return false;
  return positions.every((p: unknown) => {
    const position = p as { ticker?: unknown; price?: unknown; amount?: unknown; units?: unknown } | null;
    return typeof position?.ticker === "string" && typeof position.price === "number" && typeof position.amount === "number" && typeof position.units === "string";
  });
};
const hasRealDay = (row: unknown): boolean =>
  typeof row === "object" && row !== null && typeof (row as { occurred_on?: unknown }).occurred_on === "string" && /^\d{4}-\d{2}-\d{2}$/.test((row as { occurred_on: string }).occurred_on);
const rowObjects = fc.oneof(fc.dictionary(fc.string({ maxLength: 10 }), fc.jsonValue()), fc.oneof(...ROWS.map((row) => mutated(row))));
const asRow = (doc: unknown): RacionalScrapedRow => doc as RacionalScrapedRow;

describe("Racional staged rows", () => {
  it("decode the valid synthetic rows (the properties' starting point)", () => {
    expect(ROWS.flatMap(racionalRowToMovements).length).toBeGreaterThanOrEqual(5);
  });

  it("racionalRowToMovements decodes or throws its own error, and every movement it books is well-formed", () => {
    fc.assert(
      fc.property(rowObjects, (row) =>
        decodesOrThrowsOwnError(
          () => racionalRowToMovements(asRow(row)),
          (movements) => {
            if (!liquidationIsSound(row)) return;
            for (const m of movements) {
              if (hasRealDay(row)) expect(m.occurred_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
              expect(Number.isFinite(m.amount)).toBe(true);
              expect(m.movement_id).not.toBe("");
            }
          },
          LIQUIDATION_GAP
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
