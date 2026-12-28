import { describe, expect, it } from "vitest";
import { checkingAccountId } from "../checkingCartolaImport.js";
import { db } from "../db.js";
import { APP_EVIDENCE } from "../flows/movementEvidence.js";
import { rolledBack } from "../ingestReceiver.js";
import { insertMovement, promoteSingleLegToTransfer, restateMovementAmount } from "../movementWrites.js";
import { runOrderOfArrival599 } from "./orderOfArrival599.js";

const brokerCash = () => db.prepare(`SELECT id FROM accounts WHERE id <> ? ORDER BY id LIMIT 1`).pluck().get(checkingAccountId()) as number;
const flowOf = (movementId: number) =>
  db.prepare(`SELECT f.kind, f.from_account_id AS f, f.to_account_id AS t, f.from_party_id AS fp, f.occurred_on AS day, f.amount_minor AS pesos, f.description FROM flows f JOIN movements m ON m.flow_id = f.id WHERE m.id = ?`).get(movementId);

/** A bank credit that turned out to come from another account, dated again. */
function promoted(): number {
  const id = insertMovement({ accountId: checkingAccountId(), amount: 1_234_500, currency: "clp", occurredOn: "2097-03-02", note: "vitest 599", evidence: APP_EVIDENCE });
  expect(promoteSingleLegToTransfer(id, { fromAccountId: brokerCash(), toAccountId: checkingAccountId(), note: "vitest 599 transfer", evidence: APP_EVIDENCE, unitsDelta: null, occurredOn: "2097-03-01" })).toBe(true);
  return id;
}
const wanted = () => ({ kind: "transfer", f: brokerCash(), t: checkingAccountId(), fp: null, day: "2097-03-01", pesos: 1_234_500, description: "vitest 599" });

describe("a movement restated in place", () => {
  it("takes its flow along: accounts, day and pesos, not its description", () => {
    rolledBack(() => {
      const id = promoted();
      expect(flowOf(id)).toEqual(wanted());
      const single = insertMovement({ accountId: checkingAccountId(), amount: -500, currency: "clp", occurredOn: "2097-03-02", note: "vitest 599", evidence: APP_EVIDENCE });
      restateMovementAmount(single, { amount: 700, currency: "clp", occurredOn: "2097-03-03", note: "vitest 599" });
      expect(flowOf(single)).toMatchObject({ kind: "deposit", f: null, t: checkingAccountId(), day: "2097-03-03", pesos: 700 });
    });
  });
});

describe("migration 599", () => {
  it("brings stale flows up to date and gives a transfer the counterpart of its bank line", () => {
    rolledBack(() => {
      const id = promoted();
      db.prepare(`UPDATE flows SET from_account_id = NULL, from_party_id = 1, occurred_on = '2097-03-09', amount_minor = 1 WHERE id = (SELECT flow_id FROM movements WHERE id = ?)`).run(id);
      db.prepare(
        `INSERT INTO broker_transfer_lines (movement_id, account_id, broker, mail_day, first_day, last_day, bank_day, stored_day, description, document_no)
         VALUES (?, ?, 'fintual', '2097-03-01', '2097-03-01', '2097-03-03', '2097-03-02', '2097-03-01', '0111111111 Transf. de Fondos Ejemplo', '')`
      ).run(id, checkingAccountId());
      runOrderOfArrival599(db);
      expect(flowOf(id)).toEqual(wanted());
      expect(db.prepare(`SELECT rut, name FROM bank_row_counterparts WHERE movement_id = ?`).get(id)).toEqual({ rut: "111111111", name: "Fondos Ejemplo" });
      const changes = db.prepare(`SELECT total_changes()`).pluck();
      const before = changes.get();
      runOrderOfArrival599(db);
      expect(changes.get()).toBe(before);
    });
  });
});
