import fs from "node:fs";
import { expect, it } from "vitest";
import { db } from "./db.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";
import { rolledBack } from "./ingestReceiver.js";
import { insertMovement } from "./movementWrites.js";

const SQL = fs.readFileSync(new URL("../migrations/602_generated_notes_describe_nothing.sql", import.meta.url), "utf8");

/** Each note's description after the migration; the note itself never changes. */
function described(note: string, description = note): string {
  return rolledBack(() => {
    const account = db.prepare(`SELECT MIN(id) FROM accounts`).pluck().get() as number;
    const id = insertMovement({ accountId: account, amount: 1, currency: "clp", occurredOn: "1809-02-03", note, evidence: APP_EVIDENCE });
    db.prepare(`UPDATE flow_evidence SET stated_description = ? WHERE source_table = 'movements' AND source_row_id = ?`).run(description, id);
    db.exec(SQL);
    expect(db.prepare(`SELECT note FROM movements WHERE id = ?`).pluck().get(id)).toBe(note);
    return db.prepare(`SELECT stated_description FROM flow_evidence WHERE source_table = 'movements' AND source_row_id = ?`).pluck().get(id) as string;
  });
}

it("migration 602 drops the app's own words and keeps a person's", () => {
  expect(described("import:vitest|1")).toBe("");
  expect(described("Racional e-mail: compra VITEST")).toBe("");
  expect(described("Traspaso espejo (retiro 1809-02-03 → depósito 1809-02-03)")).toBe("");
  expect(described("Typed words — orig: import:vitest|1")).toBe("Typed words");
  for (const typed of ["Regalo", "source: my uncle", "Reroute: the usual", "AFC ajuste cartola a mano", "card-to-card: typed", "Traspaso espejo", "lo del import: 3"])
    expect(described(typed)).toBe(typed);
});

it("migration 602 leaves a description the row's note does not hold", () => {
  expect(described("something else", "import:vitest|1")).toBe("import:vitest|1");
});
