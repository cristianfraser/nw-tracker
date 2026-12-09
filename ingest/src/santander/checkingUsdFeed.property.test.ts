import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodesOrThrowsOwnError, mutated } from "../test/jsonMutation.js";
import { decodeCurrentAccountTransactions, parseImpliedCentsAmount, type DecodedUsdMovement } from "./checkingUsdFeed.js";

// Allowed errors: a plain `Error` naming the row and field («movements[1].newBalance …»).

// Synthetic: a wire in, then a withdrawal that emptied the account (balances chain, newest first).
const VALID_ANSWER = {
  additionalInfo: [
    { key: "code-ms", value: "00" },
    { key: "message-ms", value: "" },
  ],
  movements: [
    {
      accountingDate: "2026-10-09",
      transactionDate: "2026-10-09",
      operationTime: "1314",
      newBalance: "000000",
      codeOperationMovement: "2590",
      movementAmount: "00000000113853-",
      observation: " ",
      expandedCode: "Giro en Efectivo por Caja",
      movementNumber: "000000003",
      chargePaymentFlag: "D",
    },
    {
      accountingDate: "2026-10-08",
      transactionDate: "2026-10-08",
      operationTime: "1246",
      newBalance: "000000000113853",
      codeOperationMovement: "2241",
      movementAmount: "000000000113853",
      observation: "REC OR DE PAGO 202600000042",
      expandedCode: "Rec Or de Pago",
      movementNumber: "000000002",
      chargePaymentFlag: "H",
    },
  ],
};
const NO_DATA_ANSWER = { additionalInfo: [{ key: "code-ms", value: "0002" }, { key: "message-ms", value: "Sin datos" }] };

function assertWellFormed(rows: DecodedUsdMovement[]): void {
  for (const r of rows) {
    expect(r.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(r.currency).toBe("usd");
    expect(Number.isFinite(r.amount) && r.amount !== 0).toBe(true);
    expect(Number.isSafeInteger(r.balance_cents)).toBe(true);
    expect(r.operation_time).toMatch(/^\d{2}:\d{2}$/);
    expect(r.occurred_at_chile).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  }
}

describe("decodeCurrentAccountTransactions", () => {
  it("decodes the valid synthetic answer (the property's starting point)", () => {
    expect(decodeCurrentAccountTransactions(VALID_ANSWER)).toHaveLength(2);
  });

  it("decodes or throws its own error for any JSON value", () => {
    fc.assert(fc.property(fc.jsonValue(), (doc) => decodesOrThrowsOwnError(() => decodeCurrentAccountTransactions(doc), assertWellFormed)));
  });

  it("decodes or throws its own error for a valid answer with random corruptions", () => {
    fc.assert(
      fc.property(fc.oneof(mutated(VALID_ANSWER), mutated(NO_DATA_ANSWER)), (doc) =>
        decodesOrThrowsOwnError(() => decodeCurrentAccountTransactions(doc), assertWellFormed)
      )
    );
  });

  it("returns rows whose balances chain and whose order is oldest first", () => {
    fc.assert(
      fc.property(mutated(VALID_ANSWER), (doc) =>
        decodesOrThrowsOwnError(
          () => decodeCurrentAccountTransactions(doc),
          (rows) => {
            for (let i = 0; i + 1 < rows.length; i++) {
              const older = rows[i]!;
              const newer = rows[i + 1]!;
              expect(newer.movement_number).toBeGreaterThan(older.movement_number);
              expect(older.balance_cents + Math.round(newer.amount * 100)).toBe(newer.balance_cents);
            }
          }
        )
      )
    );
  });
});

describe("parseImpliedCentsAmount", () => {
  it("answers a safe integer of cents or throws its own error for any text", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.stringMatching(/^\d{0,22}-?$/)), (text) =>
        decodesOrThrowsOwnError(
          () => parseImpliedCentsAmount(text, "field"),
          (cents) => expect(Number.isSafeInteger(cents)).toBe(true)
        )
      )
    );
  });
});
