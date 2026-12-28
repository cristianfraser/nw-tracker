import { describe, expect, it } from "vitest";
import { db } from "../db.js";
import { rolledBack } from "../ingestReceiver.js";
import { cartolaListingFacts } from "../movementListingFacts.js";
import { insertBankPesoMovement, insertMovement, restateMovementAmount, type MovementInsert } from "../movementWrites.js";
import { APP_EVIDENCE, movementEvidenceOf } from "./movementEvidence.js";

const accountId = () => db.prepare(`SELECT id FROM accounts ORDER BY id LIMIT 1`).pluck().get() as number;
const DAY = "1809-02-03";
const evidenceRow = (id: number) =>
  db.prepare(`SELECT source_kind, document_key, authority, stated_description, stated_position FROM flow_evidence WHERE source_table = 'movements' AND source_row_id = ?`).get(id);

describe("a movement's document is what its writer states", () => {
  it("a note that reads like an import key states no document", () => {
    rolledBack(() => {
      const id = insertMovement({ accountId: accountId(), amount: 10, currency: "clp", occurredOn: DAY, note: "import:cartola|1809-02|typed by hand", evidence: APP_EVIDENCE });
      expect(movementEvidenceOf(id, db)).toEqual({ kind: "manual", documentKey: null });
    });
  });

  it("a writer that states no document is refused, not taken for a hand entry", () => {
    rolledBack(() => {
      const row = { accountId: accountId(), amount: 10, currency: "clp", occurredOn: DAY, note: "typed" } as unknown as MovementInsert;
      expect(() => insertMovement(row)).toThrow(/states no evidence/);
    });
  });

  it("a rewritten note changes a hand row's description and nothing of a bank row", () => {
    rolledBack(() => {
      const note = "import:cartola|1809-02|CENTRO|VITEST COMPRA|idx:4";
      const listed = cartolaListingFacts("1809-02", { occurred_on: DAY, description: "VITEST COMPRA", document_no: "", branch: "CENTRO", amount_clp: -10 } as never, 4);
      const bank = insertBankPesoMovement({ accountId: accountId(), amount: -10, occurredOn: DAY, note, flowKind: null, listed });
      const hand = insertMovement({ accountId: accountId(), amount: -11, currency: "clp", occurredOn: DAY, note: "before", evidence: APP_EVIDENCE });
      const was = evidenceRow(bank);
      expect(was).toEqual({ source_kind: "cartola", document_key: note, authority: 3, stated_description: "VITEST COMPRA", stated_position: 4 });
      for (const [id, amount] of [[bank, -10], [hand, -11]] as const) restateMovementAmount(id, { amount, currency: "clp", occurredOn: DAY, note: "after" });
      expect(evidenceRow(bank)).toEqual(was);
      expect(evidenceRow(hand)).toMatchObject({ source_kind: "manual", stated_description: "after" });
    });
  });
});
