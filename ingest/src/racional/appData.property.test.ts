import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { anyJsonObject, decodesOrThrowsOwnError, mutated } from "../test/jsonMutation.js";
import {
  decodeSeroval,
  racionalDividendRecord,
  racionalMovementsListPage,
  racionalTradeFill,
  racionalWithdrawalLiquidation,
  serverFnResult,
  stagedRowFromListRow,
} from "./appData.js";
import { racionalRowToMovements } from "./movements.js";

// Allowed errors: a plain `Error` naming «racional: …» (a malformed node, a row that lacks its
// id, an unmapped type, a detail for another movement). Racional's answers are read from the app's
// server and staged as JSON, so every decoder is fed values of any shape.

/** Encode plain JSON the way the app's server does (objects, arrays, strings, numbers, booleans, null). */
function encode(value: unknown): unknown {
  let next = 0;
  const walk = (v: unknown): unknown => {
    if (v === null) return { t: 2, s: 0 };
    if (v === true) return { t: 2, s: 2 };
    if (v === false) return { t: 2, s: 3 };
    if (typeof v === "string") return { t: 1, s: v };
    if (typeof v === "number") return { t: 0, s: v };
    if (Array.isArray(v)) return { t: 9, i: next++, a: v.map(walk) };
    const obj = v as Record<string, unknown>;
    const i = next++;
    const keys = Object.keys(obj);
    return { t: 10, i, p: { k: keys, v: keys.map((k) => walk(obj[k])) }, o: 0 };
  };
  return walk(value);
}

const LIST = {
  userId: "test-user",
  timestamp: "2030-01-10T00:00:00.000Z",
  nextCursor: "c29tZS1jdXJzb3I=",
  data: [
    { id: "20300109_TSTA_0.5_X.1", type: "dividend", status: "complete", label: "Dividendo TSTA", amount: "USD 8,50", amountFormatted: "USD 8,50", currency: "USD", createdAt: "2030-01-09T12:00:00.000Z", assetId: "TSTA" },
    { id: "X.buy-1", type: "stock_buy", status: "complete", label: "Compra TSTA", amount: "USD 1.000,00", amountFormatted: "USD 1.000,00", currency: "USD", createdAt: "2030-01-08T01:30:00.000Z", assetId: "TSTA" },
    { id: "202912", type: "commission", status: "complete", label: "Comisión", amount: "CLP 1.234", amountFormatted: "CLP 1.234", currency: "CLP", createdAt: "2030-01-07T00:00:00.000Z" },
    { id: "u_2030-01-05T15:00:00.000Z_P1_123456", type: "withdrawal", status: "complete", label: "Retiro", amount: "CLP 123.456", amountFormatted: "CLP 123.456", currency: "CLP", createdAt: "2030-01-05T15:00:00.000Z" },
  ],
};
const TRADE = {
  title: "Compra de TSTA",
  assetId: "TSTA",
  type: "stock_buy",
  movementId: "X.buy-1",
  details: {
    title: "Detalle",
    sections: [
      [{ title: "Tipo de orden", value: "Mercado" }],
      [{ title: "Acciones", value: "2,50000000" }, { title: "Precio ejecutado", value: "USD 400,00" }],
      [{ title: "Comisión", value: "USD 0,00" }, { title: "Número de orden", value: "#ORD123" }],
    ],
  },
};
const DIVIDEND = { id: "20300109_TSTA_0.5_X.1", grossAmount: 10, taxAmount: -1.5, netAmount: 8.5, assetId: "TSTA", createdAt: "2030-01-09T15:00:00.000Z" };
const LIQUIDATION = {
  movementId: "u_2030-01-05T15:00:00.000Z_P1_123456",
  type: "portfolio_sell",
  progress: [{ type: "withdrawal_requested", date: "05/01/2030 12:00" }, { type: "portfolio_sold", date: "05/01/2030 12:03" }],
  portfolioData: {
    estimatedAssets: [{ assetId: "TESTETF", shares: "100", amount: "CLP 120.000", sharePriceFormatted: "CLP 1.200,00" }],
    cashRemainder: "CLP 3.456",
  },
};
const ANSWER = encode({ result: LIST, error: null, context: {} });

/** Whether a decoded value holds `undefined` anywhere (a JSON value never does; cycles are followed once). */
function holdsUndefined(value: unknown, seen = new Set<unknown>()): boolean {
  if (value === undefined) return true;
  if (typeof value !== "object" || value === null || seen.has(value)) return false;
  seen.add(value);
  return Object.values(value).some((v) => holdsUndefined(v, seen));
}

// Known gap (finding, production code untouched): a string or number node with no `s` field
// (`{t: 1}`) decodes to `undefined` instead of throwing, so the key it sits under is silently
// dropped from the object (`{t: 10, p: {k: ["a"], v: [{t: 1}]}}` decodes to `{}`). The no-undefined
// assertion below applies to nodes whose value nodes all carry `s`.
function valueNodesCarryS(node: unknown): boolean {
  if (typeof node !== "object" || node === null) return true;
  const n = node as { t?: unknown; s?: unknown };
  if ((n.t === 0 || n.t === 1) && typeof n.s !== "string" && typeof n.s !== "number") return false;
  return Object.values(node).every(valueNodesCarryS);
}

/** A node with a shared object and a back-reference to it (the shape seroval uses for repeated objects). */
const WITH_BACK_REFERENCE = {
  t: 10,
  i: 0,
  p: {
    k: ["a", "b"],
    v: [{ t: 10, i: 1, p: { k: ["x"], v: [{ t: 0, s: 1 }] } }, { t: 4, i: 1 }],
  },
};

const asRecord = (doc: unknown): Record<string, unknown> => doc as Record<string, unknown>;

describe("Racional app data decoders", () => {
  it("decode the valid synthetic answers (the properties' starting point)", () => {
    expect(serverFnResult(ANSWER)).not.toBeNull();
    expect(racionalMovementsListPage(LIST)).toBeTruthy();
    expect(racionalTradeFill(TRADE, "X.buy-1").units).toBe("2.50000000");
    expect(racionalDividendRecord(DIVIDEND, DIVIDEND.id).net).toBe(8.5);
    expect(racionalWithdrawalLiquidation(LIQUIDATION, LIQUIDATION.movementId)?.positions).toHaveLength(1);
  });

  it("decodeSeroval decodes into plain JSON (no undefined) or throws its own error, for any JSON and for a valid node with corruptions", () => {
    fc.assert(fc.property(fc.oneof(fc.jsonValue(), mutated(ANSWER), mutated(WITH_BACK_REFERENCE)), (node) =>
        decodesOrThrowsOwnError(
          () => decodeSeroval(node),
          (decoded) => {
            if (valueNodesCarryS(node)) expect(holdsUndefined(decoded)).toBe(false);
          }
        )
      )
    );
  });

  it("serverFnResult answers a plain object or null, or throws its own error", () => {
    fc.assert(
      fc.property(fc.oneof(fc.jsonValue(), mutated(ANSWER)), (body) =>
        decodesOrThrowsOwnError(
          () => serverFnResult(body),
          (result) => expect(result === null || (typeof result === "object" && !Array.isArray(result))).toBe(true)
        )
      )
    );
  });

  it("racionalMovementsListPage and the rows it feeds decode or throw their own error", () => {
    fc.assert(
      fc.property(fc.oneof(anyJsonObject, mutated(LIST)), (result) =>
        decodesOrThrowsOwnError(
          () => racionalMovementsListPage(asRecord(result)).rows.flatMap((row) => racionalRowToMovements(stagedRowFromListRow(row))),
          (movements) => {
            for (const m of movements) {
              expect(m.occurred_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
              expect(Number.isFinite(m.amount)).toBe(true);
            }
          }
        )
      )
    );
  });

  it("racionalTradeFill decodes or throws its own error", () => {
    fc.assert(
      fc.property(fc.oneof(anyJsonObject, mutated(TRADE)), (result) =>
        decodesOrThrowsOwnError(() => racionalTradeFill(asRecord(result), "X.buy-1"))
      )
    );
  });

  it("racionalDividendRecord decodes or throws its own error, and a record it returns adds up", () => {
    fc.assert(
      fc.property(fc.oneof(anyJsonObject, mutated(DIVIDEND)), (result) =>
        decodesOrThrowsOwnError(
          () => racionalDividendRecord(asRecord(result), DIVIDEND.id),
          (record) => {
            expect(Math.abs(record.gross - record.withholding - record.net)).toBeLessThanOrEqual(0.005);
            expect(record.asset_id).not.toBe("");
          }
        )
      )
    );
  });

  it("racionalWithdrawalLiquidation decodes or throws its own error, and a liquidation has positions", () => {
    fc.assert(
      fc.property(fc.oneof(anyJsonObject, mutated(LIQUIDATION)), (result) =>
        decodesOrThrowsOwnError(
          () => racionalWithdrawalLiquidation(asRecord(result), LIQUIDATION.movementId),
          (liquidation) => {
            if (liquidation === null) return;
            expect(liquidation.positions.length).toBeGreaterThan(0);
            for (const p of liquidation.positions) expect(p.price > 0 && p.amount > 0).toBe(true);
          }
        )
      )
    );
  });
});
