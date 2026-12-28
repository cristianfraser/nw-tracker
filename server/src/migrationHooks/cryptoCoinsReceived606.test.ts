import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { checkingAccountId } from "../checkingCartolaImport.js";
import { recordCryptoMovementKind } from "../cryptoMovementKinds.js";
import { db } from "../db.js";
import { APP_EVIDENCE } from "../flows/movementEvidence.js";
import { rolledBack } from "../ingestReceiver.js";
import { insertMovement } from "../movementWrites.js";
import { runCryptoCoinsReceived606 } from "./cryptoCoinsReceived606.js";

describe("migration 606", () => {
  it("keeps every row and the write triggers when the table is rebuilt", () => {
    const state = () => ({
      rows: db.prepare(`SELECT * FROM crypto_movement_kinds ORDER BY movement_id`).all(),
      triggers: db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'crypto_movement_kinds' ORDER BY name`).all(),
    });
    rolledBack(() => {
      const id = insertMovement({ accountId: checkingAccountId(), amount: -1_000, currency: "clp", occurredOn: "2097-03-02", note: "vitest 606", evidence: APP_EVIDENCE });
      recordCryptoMovementKind(id, "coin_out");
      const before = state();
      expect(before.rows).toContainEqual({ movement_id: id, kind: "coin_out" });
      expect(before.triggers.length).toBeGreaterThan(0);
      db.exec(fs.readFileSync(new URL("../../migrations/606_crypto_coins_received.sql", import.meta.url), "utf8"));
      runCryptoCoinsReceived606(db);
      expect(state()).toEqual(before);
      const received = insertMovement({ accountId: checkingAccountId(), amount: 1_000, currency: "clp", occurredOn: "2097-03-02", note: "vitest 606", evidence: APP_EVIDENCE });
      recordCryptoMovementKind(received, "coin_in");
      expect(state().rows).toContainEqual({ movement_id: received, kind: "coin_in" });
    });
  });
});
