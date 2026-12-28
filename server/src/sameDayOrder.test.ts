import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { allAccountsFlowRows } from "./flowsApi.js";
import { APP_EVIDENCE, GENERATED_EVIDENCE } from "./flows/movementEvidence.js";
import { cartolaListingFacts, stateBankLineOnRow } from "./movementListingFacts.js";
import { deleteMovements, insertMovement } from "./movementWrites.js";
import { compareSameDay } from "./sameDayOrder.js";

const DAY = "2097-05-04";
let a = 0;
let b = 0;

beforeAll(() => {
  const { id } = db.prepare(`SELECT id FROM asset_groups WHERE slug LIKE '%cuenta_vista%' ORDER BY id LIMIT 1`).get() as { id: number };
  const add = db.prepare(`INSERT INTO accounts (asset_group_id, name, notes) VALUES (?, ?, 'vitest:same-day-order')`);
  a = Number(add.run(id, "Vitest · same day A").lastInsertRowid);
  b = Number(add.run(id, "Vitest · same day B").lastInsertRowid);
});

afterAll(() => {
  db.prepare(`DELETE FROM accounts WHERE id IN (?, ?)`).run(a, b);
});

type Fixture = { name: string; add: () => number };
const row = (name: string, amount: number, note: string): Fixture => ({
  name,
  add: () => insertMovement({ accountId: a, amount, currency: "clp", occurredOn: DAY, note, evidence: APP_EVIDENCE }),
});
const listed = (name: string, amount: number, position: number): Fixture => ({
  name,
  add: () => {
    const id = insertMovement({ accountId: a, amount, currency: "clp", occurredOn: DAY, note: name, evidence: APP_EVIDENCE });
    stateBankLineOnRow(id, { documentKey: `vitest-same-day-${position}`, listed: cartolaListingFacts("2097-05", { occurred_on: DAY, amount_clp: amount, description: name, document_no: "", branch: "" } as never, position) }, db);
    return id;
  },
});

/** The names of the day's rows, first of the day first, after writing them in the order given. */
function namesInOrder(fixtures: readonly Fixture[]): string[] {
  const written = fixtures.map((f) => ({ name: f.name, id: f.add() }));
  try {
    return written.sort((x, y) => compareSameDay(x.id, y.id, a)).map((w) => w.name);
  } finally {
    deleteMovements(written.map((w) => w.id));
  }
}

describe("the order of the movements of one day", () => {
  const fixtures = [row("small in", 100, "x"), listed("second line", 900, 7), row("out", -50, "y"), listed("first line", -900, 6), row("large in", 300, "z")];

  it("is the bank's own for its lines, then what the rows state, whichever was written first", () => {
    const expected = ["first line", "second line", "large in", "small in", "out"];
    expect(namesInOrder(fixtures)).toEqual(expected);
    expect(namesInOrder([...fixtures].reverse())).toEqual(expected);
  });

  it("falls back on the id only between rows that state nothing different", () => {
    expect(namesInOrder([row("one", 100, "same"), row("two", 100, "same")])).toEqual(["one", "two"]);
  });
});

describe("a movement's name in the flows table", () => {
  const rowOf = (id: number) => allAccountsFlowRows().find((r) => r.id === id);

  it("is never the app's own words for it, which stay its note", () => {
    const id = insertMovement({ fromAccountId: a, toAccountId: b, amount: 100, currency: "clp", occurredOn: DAY, note: "Vitest generated 123", evidence: GENERATED_EVIDENCE });
    try {
      expect(rowOf(id)).toMatchObject({ name: null, note: "Vitest generated 123" });
    } finally {
      deleteMovements([id]);
    }
  });

  it("is what a person wrote, as they wrote it", () => {
    const id = insertMovement({ fromAccountId: a, toAccountId: b, amount: 100, currency: "clp", occurredOn: DAY, note: "Vitest cena", evidence: APP_EVIDENCE });
    try {
      expect(rowOf(id)?.name).toEqual({ kind: "text", text: "Vitest cena" });
      db.prepare(`UPDATE movements SET note = 'Vitest almuerzo' WHERE id = ?`).run(id);
      expect(rowOf(id)?.name).toEqual({ kind: "text", text: "Vitest almuerzo" });
    } finally {
      deleteMovements([id]);
    }
  });
});
