import { expect, it } from "vitest";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { db } from "./db.js";
import { rolledBack } from "./ingestReceiver.js";
import { insertMovement, restateMovementUnits } from "./movementWrites.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

it("a units row restated as a fee has the flow of one written as a fee", () =>
  rolledBack(() => {
    const row = { accountId: checkingAccountId(), amount: -1500, currency: "clp", occurredOn: "2097-05-05", unitsDelta: -0.5, note: "vitest kind" };
    const flowKind = db.prepare(`SELECT f.kind FROM flows f JOIN movements m ON m.flow_id = f.id WHERE m.id = ?`).pluck();
    const written = insertMovement({ ...row, flowKind: "cash_fee", evidence: APP_EVIDENCE });
    const restated = insertMovement({ ...row, flowKind: "savings_earnings", evidence: APP_EVIDENCE });
    expect(flowKind.get(restated)).not.toBe(flowKind.get(written));
    restateMovementUnits(restated, { amount: -1500, unitsDelta: -0.5, flowKind: "cash_fee", note: "vitest kind" });
    expect(flowKind.get(restated)).toBe(flowKind.get(written));
  }));
