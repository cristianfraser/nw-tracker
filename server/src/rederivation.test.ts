import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { withoutChurn } from "./rederivation.js";

const TABLE = "vitest_without_churn_rows";

describe("withoutChurn", () => {
  const rows = () => (db.prepare(`SELECT n FROM ${TABLE} ORDER BY n`).all() as { n: number }[]).map((r) => r.n);

  beforeAll(() => {
    db.exec(`CREATE TABLE ${TABLE} (n INTEGER PRIMARY KEY, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
    db.exec(`INSERT INTO ${TABLE} (n) VALUES (1), (2), (3)`);
  });

  afterAll(() => {
    db.exec(`DROP TABLE IF EXISTS ${TABLE}`);
  });

  it("a re-derivation that throws after clearing leaves the rows as they were, outside a transaction too", () => {
    expect(db.inTransaction).toBe(false);
    expect(() =>
      withoutChurn([TABLE], ["created_at"], () => {
        db.exec(`DELETE FROM ${TABLE}`);
        db.exec(`INSERT INTO ${TABLE} (n) VALUES (1)`);
        throw new Error("vitest: the rebuild broke");
      })
    ).toThrow("vitest: the rebuild broke");
    expect(rows()).toEqual([1, 2, 3]);
    expect(db.inTransaction).toBe(false);
  });

  it("a throw of one that reads its own writes is the error that comes out, outside a transaction too", () => {
    expect(() =>
      withoutChurn(
        [TABLE],
        ["created_at"],
        () => {
          db.exec(`DELETE FROM ${TABLE}`);
          throw new Error("vitest: the rebuild broke");
        },
        { readsOwnWrites: true }
      )
    ).toThrow("vitest: the rebuild broke");
    expect(rows()).toEqual([1, 2, 3]);
    expect(db.inTransaction).toBe(false);
  });

  it("inside a transaction a throw undoes only the re-derivation", () => {
    db.transaction(() => {
      db.exec(`INSERT INTO ${TABLE} (n) VALUES (4)`);
      expect(() =>
        withoutChurn([TABLE], ["created_at"], () => {
          db.exec(`DELETE FROM ${TABLE}`);
          throw new Error("vitest: the rebuild broke");
        })
      ).toThrow("vitest: the rebuild broke");
      expect(rows()).toEqual([1, 2, 3, 4]);
      db.exec(`DELETE FROM ${TABLE} WHERE n = 4`);
    })();
    expect(rows()).toEqual([1, 2, 3]);
  });

  it("keeps a re-derivation that changed the rows and returns its value", () => {
    const value = withoutChurn([TABLE], ["created_at"], () => {
      db.exec(`DELETE FROM ${TABLE} WHERE n = 3`);
      return "done";
    });
    expect(value).toBe("done");
    expect(rows()).toEqual([1, 2]);
  });
});
