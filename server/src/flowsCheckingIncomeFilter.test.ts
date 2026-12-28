import { describe, expect, it } from "vitest";
import { db } from "./db.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import {
  checkingCreditLooksLikeFintualIncomingWire,
  checkingCreditLooksLikeMonthBucketCashReturn,
  checkingCreditMayAutoMatchNetWorthCapitalReturn,
} from "./checkingDescriptionPredicates.js";
import { buildFlowsCheckingIncomePayload } from "./flowsCheckingInflows.js";
import {
  upsertCheckingIncomeMovementOverride,
  deleteCheckingIncomeMovementOverride,
} from "./flowsCheckingIncomeOverrides.js";
import { stateFixtureDocuments } from "./test/dailyListingFacts.js";

function insertCartolaLine(
  accountId: number,
  occurredOn: string,
  amountClp: number,
  description: string,
  idx: number
): number {
  const note =
    `import:cartola|${occurredOn.slice(0, 7)}|Principal|${description}|` +
    `on:${occurredOn}|amt:${amountClp}|idx:${idx}`;
  const ins = db
    .prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, units_delta)
       VALUES (?, ?, 'clp', ?, ?, NULL)`
    )
    .run(accountId, amountClp, occurredOn, note);
  stateFixtureDocuments();
  return Number(ins.lastInsertRowid);
}

describe("checkingCreditLooksLikeMonthBucketCashReturn", () => {
  it("recognises cash, voucher and cheque deposits, never a transfer", () => {
    expect(checkingCreditLooksLikeMonthBucketCashReturn("Depósito en Efectivo")).toBe(true);
    expect(checkingCreditLooksLikeMonthBucketCashReturn("Depósito con Vales Vista")).toBe(true);
    expect(checkingCreditLooksLikeMonthBucketCashReturn("Depósito con Vale Vista")).toBe(true);
    expect(checkingCreditLooksLikeMonthBucketCashReturn("Depósito con Cheque")).toBe(true);
    expect(checkingCreditLooksLikeMonthBucketCashReturn("0768106274 Transf.")).toBe(false);
  });
});

describe("checkingCreditLooksLikeFintualIncomingWire", () => {
  it("matches truncated Fintual wires but not named person transfers", () => {
    expect(checkingCreditLooksLikeFintualIncomingWire("0768106274 Transf.")).toBe(true);
    expect(checkingCreditLooksLikeFintualIncomingWire("0768106274 Transf. Fintual AGF")).toBe(
      true
    );
    expect(
      checkingCreditLooksLikeFintualIncomingWire("0012345678 Transf. Pedro Pablo Perez")
    ).toBe(false);
  });
});

describe("checkingCreditMayAutoMatchNetWorthCapitalReturn", () => {
  it("allows generic electronic abonos but not named person transfers", () => {
    expect(checkingCreditMayAutoMatchNetWorthCapitalReturn("ABONO TRANSFERENCIA ELECTRONICA")).toBe(
      true
    );
    expect(
      checkingCreditMayAutoMatchNetWorthCapitalReturn(
        "0012345678 Transf. Pedro Pablo Perez"
      )
    ).toBe(false);
  });
});

describe("income force_include", () => {
  it("includes a cartola credit filtered by description when force_include is set", () => {
    const accountId = checkingAccountId();
    const movementId = insertCartolaLine(
      accountId,
      "2099-03-11",
      120_000,
      "Traspaso Internet de Cuenta Vista",
      991301
    );
    try {
      const before = buildFlowsCheckingIncomePayload();
      expect(before.lines.some((l) => l.movement_id === movementId)).toBe(false);
      expect(before.filtered_lines.some((l) => l.movement_id === movementId)).toBe(true);

      upsertCheckingIncomeMovementOverride(movementId, { force_include: true });
      const after = buildFlowsCheckingIncomePayload();
      expect(after.lines.some((l) => l.movement_id === movementId)).toBe(true);
      expect(after.filtered_lines.some((l) => l.movement_id === movementId)).toBe(false);
    } finally {
      deleteCheckingIncomeMovementOverride(movementId);
      db.prepare(`DELETE FROM movements WHERE id = ?`).run(movementId);
    }
  });
});
