import { expect, it } from "vitest";
import { db } from "../db.js";
import { currentFlowInsertTriggerSql, MOVEMENT_EVIDENCE_TRIGGER_SQL } from "../flows/flowTriggerSpecs.js";
import { rolledBack } from "../ingestReceiver.js";
import { insertMovement } from "../movementWrites.js";
import { runMovementEvidenceStated600 } from "./movementEvidenceStated600.js";
import { APP_EVIDENCE } from "../flows/movementEvidence.js";

it("migration 600 reads each kept leg's document from its note once, and leaves the evidence and the trigger order alone", () => {
  rolledBack(() => {
    const [from, to] = db.prepare(`SELECT id FROM accounts ORDER BY id LIMIT 2`).pluck().all() as number[];
    const merge = db.prepare(
      `INSERT INTO movement_mirror_merges (transfer_movement_id, out_movement_id, out_occurred_on, out_amount_minor, out_currency, out_note,
         in_movement_id, in_statement_line_id, in_occurred_on, in_amount_minor, in_currency, in_note) VALUES (?, 1, '1809-01-02', -100, 'clp', ?, ?, ?, '1809-01-02', 100, 'clp', ?)`
    );
    const transfer = () => insertMovement({ fromAccountId: from!, toAccountId: to!, amount: 100, currency: "clp", occurredOn: "1809-01-02", note: "vitest 600", evidence: APP_EVIDENCE });
    const pair = transfer();
    merge.run(pair, "import:cartola|1809-01|CENTRO|VITEST|idx:0", 2, null, "import:bancochile-mail|1809-01-02 10:00|VITEST");
    const deposit = transfer();
    merge.run(deposit, "import:cartola-partial|1809-01-02|-100|VITEST", 3, null, "import:dap|principal|doc=1");
    const card = transfer();
    const line = db.prepare(`SELECT MIN(id) FROM cc_statement_lines`).pluck().get();
    merge.run(card, "typed by hand", null, line, "import:cartola|1809-01|a label");
    // A transfer matched to its bank line states the line, whichever document wrote it.
    const matched = transfer();
    db.prepare(
      `INSERT INTO broker_transfer_lines (movement_id, account_id, broker, mail_day, first_day, last_day, bank_day, stored_day, description, document_no)
       VALUES (?, ?, 'fintual', '1809-01-02', '1809-01-01', '1809-01-05', '1809-01-03', '1809-01-03', 'VITEST | LINE', '77')`
    ).run(matched, from);
    // A row whose note and evidence disagree keeps the evidence.
    const stated = insertMovement({ accountId: from!, amount: 1, currency: "clp", occurredOn: "1809-01-02", note: "import:cartola|x", evidence: { kind: "mail_notice", documentKey: null } });
    const evidence = () => db.prepare(`SELECT * FROM flow_evidence WHERE source_table = 'movements' AND source_row_id <> ? ORDER BY id`).all(matched);
    const triggers = () => db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'movements' ORDER BY rowid`).pluck().all();
    const before = { evidence: evidence(), triggers: triggers() };

    runMovementEvidenceStated600(db);

    const kept = (id: number) =>
      db.prepare(`SELECT out_source_kind AS o, out_document_key AS ok, in_source_kind AS i, in_document_key AS ik FROM movement_mirror_merges WHERE transfer_movement_id = ?`).get(id);
    expect(kept(pair)).toEqual({ o: "cartola", ok: "import:cartola|1809-01|CENTRO|VITEST|idx:0", i: "mail_rebuilt", ik: null });
    expect(kept(deposit)).toEqual({ o: "daily_listing", ok: "import:cartola-partial|1809-01-02|-100|VITEST", i: "legacy_import", ik: null });
    expect(kept(card)).toEqual({ o: "manual", ok: null, i: null, ik: null });
    expect({ evidence: evidence(), triggers: triggers() }).toEqual(before);
    expect(db.prepare(`SELECT source_kind FROM flow_evidence WHERE source_table = 'movements' AND source_row_id = ?`).pluck().get(stated)).toBe("mail_notice");
    expect(
      db.prepare(`SELECT source_kind, document_key, authority, stated_on, stated_amount_minor, stated_description, stated_document_no, stated_period FROM flow_evidence WHERE source_table = 'movements' AND source_row_id = ?`).get(matched)
    ).toEqual({
      source_kind: "daily_listing", document_key: "import:cartola-partial|1809-01-03|-100|VITEST / LINE|doc:77", authority: 2, stated_on: "1809-01-03",
      stated_amount_minor: -100, stated_description: "VITEST | LINE", stated_document_no: "77", stated_period: null,
    });
    const sql = (name: string) => db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).pluck().get(name);
    expect(sql("flow_movements_ai")).toBe(currentFlowInsertTriggerSql("movements"));
    expect(sql("flow_movements_evidence_au")).toBe(MOVEMENT_EVIDENCE_TRIGGER_SQL);
  });
});
