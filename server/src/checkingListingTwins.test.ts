import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkingAccountId, importCheckingCartola } from "./checkingCartolaImport.js";
import { importCheckingPartialMovements } from "./checkingPartialMovementsImport.js";
import { db } from "./db.js";
import { rolledBack } from "./ingestReceiver.js";
import { promoteSingleLegToTransfer } from "./movementWrites.js";

const NOW = new Date("2097-05-20T15:00:00.000Z");
const twin = { occurred_on: "2097-05-12", amount_clp: -1_234_500, description: "Transf. Internet a otro Bancos", document_no: "" };
const send = (n: number) => importCheckingPartialMovements(checkingAccountId(), Array.from({ length: n }, () => twin), { fetchedAt: NOW });
const ids = () => db.prepare(`SELECT id FROM movements WHERE occurred_on = '2097-05-12' ORDER BY id`).pluck().all() as number[];

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: NOW }));
afterEach(() => void vi.useRealTimers());

it("a second line printed like one on file is a second movement, and both listed again are the two on file", () => {
  rolledBack(() => {
    send(1);
    expect(send(2).inserted).toBe(1);
    expect(send(2).inserted).toBe(0);
    expect(ids()).toHaveLength(2);
  });
});

it("one of the two on file as a transfer is still its line", () => {
  rolledBack(() => {
    send(2);
    const [line] = ids();
    const other = db.prepare(`SELECT id FROM accounts WHERE id <> ? ORDER BY id LIMIT 1`).pluck().get(checkingAccountId()) as number;
    promoteSingleLegToTransfer(line!, { fromAccountId: checkingAccountId(), toAccountId: other, note: "vitest twins", evidence: "kept", unitsDelta: null, occurredOn: null });
    expect(send(2)).toMatchObject({ inserted: 0, skipped_duplicate: 1, skipped_superseded_by_transfer: 1 });
    expect(ids()).toHaveLength(2);
  });
});

it("two the cartola restated are not written again by a later listing", () => {
  rolledBack(() => {
    send(2);
    importCheckingCartola(checkingAccountId(), {
      source_file: "vitest-twins.xlsx", period_month: "2097-05", period_from: "2097-05-01", period_to: "2097-05-31",
      saldo_inicial_clp: 10_000_000, saldo_final_clp: 10_000_000 + 2 * twin.amount_clp, movements: [twin, twin].map((t) => ({ ...t, branch: "Principal" })), skipped: [], notes: [],
    });
    expect(ids()).toHaveLength(2);
    expect(send(2).inserted).toBe(0);
    expect(ids()).toHaveLength(2);
  });
});
