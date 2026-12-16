import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { MINOR_SCALES_V1, minorAmountColumnsSql, rebuildWithMinorColumns } from "./moneyMinorRebuild.js";

/**
 * The step-1 rebuild on a database of its own: a parent table with money, a child that cascades
 * from it and a log table whose triggers read both, so the rebuild is seen to keep rows, refuse a
 * fraction of a coin, keep the triggers in order and leave the child's rows and triggers whole.
 */
function fixture(rows: { id: number; currency: string; amount: number | null; fee?: number }[], opts: { autoincrement?: boolean } = {}) {
  const dbi = new Database(":memory:");
  const pk = opts.autoincrement ? "id INTEGER PRIMARY KEY AUTOINCREMENT" : "id INTEGER PRIMARY KEY";
  dbi.exec(`
    CREATE TABLE currencies (code TEXT PRIMARY KEY, minor_digits INTEGER NOT NULL);
    INSERT INTO currencies VALUES ('clp', 0), ('usd', 2), ('eur', 2), ('uf', 4);
    CREATE TABLE plans (
      ${pk},
      currency TEXT NOT NULL REFERENCES currencies(code),
      amount REAL,
      fee REAL NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_plans_currency ON plans(currency);
    CREATE TABLE payments (id INTEGER PRIMARY KEY, plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE);
    CREATE TABLE log (what TEXT);
    CREATE TRIGGER mark_input_plans_au AFTER UPDATE ON plans WHEN OLD.amount IS NOT NEW.amount OR OLD.currency IS NOT NEW.currency
    BEGIN INSERT INTO log VALUES ('mark'); END;
    CREATE TRIGGER flow_plans_ai AFTER INSERT ON plans BEGIN INSERT INTO log VALUES ('flow ' || NEW.amount); END;
    CREATE TRIGGER write_log_plans_au AFTER UPDATE ON plans WHEN OLD.amount IS NEW.amount AND (OLD."fee" IS NOT NEW."fee")
    BEGIN INSERT INTO log VALUES ('write'); END;
    CREATE TRIGGER plans_kind_au AFTER UPDATE OF fee, amount ON plans BEGIN INSERT INTO log VALUES ('kind ' || NEW.amount); END;
    CREATE TRIGGER payments_ai AFTER INSERT ON payments BEGIN INSERT INTO log SELECT 'paid ' || amount FROM plans WHERE id = NEW.plan_id; END;
  `);
  const insert = dbi.prepare(`INSERT INTO plans (id, currency, amount, fee) VALUES (?, ?, ?, ?)`);
  for (const r of rows) insert.run(r.id, r.currency, r.amount, r.fee ?? 0);
  const [first] = rows;
  if (first == null) throw new Error("fixture: no rows");
  dbi.prepare(`INSERT INTO payments (plan_id) VALUES (?)`).run(first.id);
  dbi.exec(`DELETE FROM log`);
  return dbi;
}

const currency = { column: "currency" };
const specFor = (opts: { autoincrement?: boolean; scales?: Readonly<Record<string, number>> } = {}) => {
  const scales = opts.scales ?? MINOR_SCALES_V1;
  return {
    table: "plans",
    label: "test",
    scales,
    columns: [{ column: "amount", currency }],
    createSql: `CREATE TABLE "plans__minor" (
  id INTEGER PRIMARY KEY${opts.autoincrement ? " AUTOINCREMENT" : ""},
  currency TEXT NOT NULL REFERENCES currencies(code),
  ${minorAmountColumnsSql("amount", currency, { scales, notNull: false })},
  fee REAL NOT NULL DEFAULT 0
)`,
  };
};

function rebuild(dbi: Database.Database, spec = specFor()) {
  dbi.pragma("foreign_keys = OFF");
  try {
    return dbi.transaction(() => rebuildWithMinorColumns(dbi, spec))();
  } finally {
    dbi.pragma("foreign_keys = ON");
  }
}

const triggersOf = (dbi: Database.Database) =>
  dbi.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'plans' ORDER BY rowid`).all() as {
    name: string;
    sql: string;
  }[];

describe("rebuildWithMinorColumns", () => {
  it("stores whole coins and reads the old amounts back through the old name", () => {
    const dbi = fixture([
      { id: 1, currency: "usd", amount: 19.99 },
      { id: 2, currency: "clp", amount: -120440 },
      { id: 3, currency: "uf", amount: 1234.5678 },
      { id: 4, currency: "usd", amount: 1680.3799999999999 },
      { id: 5, currency: "eur", amount: null },
    ]);
    const report = rebuild(dbi);
    expect(report).toEqual({ table: "plans", rows: 4, nonCanonical: { amount: 1 } });
    expect(dbi.prepare(`SELECT id, amount_minor, amount FROM plans ORDER BY id`).all()).toEqual([
      { id: 1, amount_minor: 1999, amount: 19.99 },
      { id: 2, amount_minor: -120440, amount: -120440 },
      { id: 3, amount_minor: 12345678, amount: 1234.5678 },
      { id: 4, amount_minor: 168038, amount: 1680.38 },
      { id: 5, amount_minor: null, amount: null },
    ]);
    expect(dbi.pragma("foreign_key_check")).toEqual([]);
    expect(dbi.prepare(`SELECT COUNT(*) AS n FROM payments`).get()).toEqual({ n: 1 });
  });

  it("refuses a fraction of a coin and an unknown currency, writing nothing", () => {
    const fraction = fixture([{ id: 1, currency: "usd", amount: 19.995 }]);
    expect(() => rebuild(fraction)).toThrow(/plans\.amount has 1 amount\(s\) it cannot store as coins: row 1: not a whole coin/);
    expect(fraction.prepare(`SELECT amount FROM plans`).get()).toEqual({ amount: 19.995 });

    const unknown = fixture([{ id: 1, currency: "usd", amount: 1 }]);
    unknown.pragma("foreign_keys = OFF");
    unknown.exec(`UPDATE plans SET currency = 'gbp'`);
    expect(() => rebuild(unknown)).toThrow(/currency "gbp" is not in currencies/);
  });

  it("keeps the triggers in order, the change-log ones watching the integer", () => {
    const dbi = fixture([{ id: 1, currency: "usd", amount: 10 }]);
    const before = triggersOf(dbi).map((t) => t.name);
    rebuild(dbi);
    const after = triggersOf(dbi);
    expect(after.map((t) => t.name)).toEqual(before);
    const sqlOf = (name: string) => after.find((t) => t.name === name)?.sql ?? "";
    expect(sqlOf("mark_input_plans_au")).toContain("OLD.amount_minor IS NOT NEW.amount_minor");
    expect(sqlOf("write_log_plans_au")).toContain("OLD.amount_minor IS NEW.amount_minor");
    expect(sqlOf("flow_plans_ai")).toContain("'flow ' || NEW.amount)");
    expect(sqlOf("plans_kind_au")).toContain("UPDATE OF fee, amount_minor ON plans");
    expect(sqlOf("plans_kind_au")).toContain("'kind ' || NEW.amount)");

    dbi.prepare(`INSERT INTO plans (id, currency, amount_minor) VALUES (2, 'usd', 1250)`).run();
    dbi.prepare(`UPDATE plans SET amount_minor = 1300 WHERE id = 2`).run();
    dbi.prepare(`UPDATE plans SET fee = 1 WHERE id = 2`).run();
    dbi.prepare(`INSERT INTO payments (plan_id) VALUES (2)`).run();
    const log = dbi.prepare(`SELECT what FROM log`).pluck().all() as string[];
    expect(log.filter((w) => !w.startsWith("kind"))).toEqual(["flow 12.5", "mark", "write", "paid 13.0"]);
    // A trigger keyed on the amount fires when the integer is written, as on the fee.
    expect(log.filter((w) => w.startsWith("kind"))).toEqual(["kind 13.0", "kind 13.0"]);
    expect(dbi.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'idx_plans_currency'`).get()).toEqual({ n: 1 });
  });

  it("refuses a currency the scale version does not know, though currencies has it", () => {
    const dbi = fixture([{ id: 1, currency: "eur", amount: 10 }]);
    const { eur: _eur, ...withoutEuro } = MINOR_SCALES_V1;
    expect(() => rebuild(dbi, specFor({ scales: withoutEuro }))).toThrow(/currency eur has no scale/);
  });

  it("refuses to drop a referenced table with foreign keys on", () => {
    const dbi = fixture([{ id: 1, currency: "usd", amount: 10 }]);
    dbi.pragma("foreign_keys = ON");
    expect(() => dbi.transaction(() => rebuildWithMinorColumns(dbi, specFor()))()).toThrow(/referenced by payments/);
    expect(dbi.prepare(`SELECT COUNT(*) AS n FROM payments`).get()).toEqual({ n: 1 });
  });

  it("keeps an AUTOINCREMENT table's high-water mark", () => {
    const dbi = fixture(
      [
        { id: 1, currency: "usd", amount: 10 },
        { id: 7, currency: "usd", amount: 20 },
      ],
      { autoincrement: true }
    );
    dbi.exec(`DELETE FROM plans WHERE id = 7`);
    rebuild(dbi, specFor({ autoincrement: true }));
    dbi.prepare(`INSERT INTO plans (currency, amount_minor) VALUES ('usd', 100)`).run();
    expect(dbi.prepare(`SELECT MAX(id) AS id FROM plans`).get()).toEqual({ id: 8 });
  });

  it("refuses a REAL in the integer column", () => {
    const dbi = fixture([{ id: 1, currency: "usd", amount: 10 }]);
    rebuild(dbi);
    expect(() => dbi.prepare(`INSERT INTO plans (id, currency, amount_minor) VALUES (2, 'usd', 12.5)`).run()).toThrow(/CHECK/);
  });

  describe("a column counted in its parent row's currency", () => {
    /** Parts of a plan: each part's amount is in its plan's currency, and the parts table has no currency column. */
    function partsFixture(partTrigger = "") {
      const dbi = fixture([
        { id: 1, currency: "clp", amount: 1000 },
        { id: 2, currency: "usd", amount: 12.5 },
      ]);
      dbi.exec(`
        CREATE TABLE parts (plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE, seq INTEGER NOT NULL, amount REAL NOT NULL,
          PRIMARY KEY (plan_id, seq));
        INSERT INTO parts VALUES (1, 0, 600), (1, 1, 400), (2, 0, 2.25);
        CREATE TRIGGER write_log_parts_au AFTER UPDATE ON parts WHEN OLD."amount" IS NOT NEW."amount" BEGIN INSERT INTO log VALUES ('write'); END;
        ${partTrigger}
      `);
      return dbi;
    }
    const partsSpec = (legacy: boolean | undefined) => ({
      table: "parts",
      label: "test",
      scales: MINOR_SCALES_V1,
      columns: [{ column: "amount", currency: { parent: { table: "plans", key: "plan_id", column: "currency" } }, ...(legacy == null ? {} : { legacy }) }],
      createSql: `CREATE TABLE "parts__minor" (plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE, seq INTEGER NOT NULL,
        amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer'), PRIMARY KEY (plan_id, seq))`,
    });

    it("stores each part in its parent's coins and keeps no column under the old name", () => {
      const dbi = partsFixture();
      dbi.pragma("foreign_keys = OFF");
      rebuildWithMinorColumns(dbi, partsSpec(false));
      expect(dbi.prepare(`SELECT plan_id, seq, amount_minor FROM parts ORDER BY plan_id, seq`).all()).toEqual([
        { plan_id: 1, seq: 0, amount_minor: 600 },
        { plan_id: 1, seq: 1, amount_minor: 400 },
        { plan_id: 2, seq: 0, amount_minor: 225 },
      ]);
      expect((dbi.prepare(`SELECT name FROM pragma_table_xinfo('parts')`).all() as { name: string }[]).map((c) => c.name)).not.toContain("amount");
      expect(dbi.prepare(`SELECT sql FROM sqlite_master WHERE name = 'write_log_parts_au'`).get()).toEqual({
        sql: expect.stringContaining(`OLD."amount_minor" IS NOT NEW."amount_minor"`),
      });
    });

    it("refuses to keep a legacy column, and a trigger still reading the old name", () => {
      expect(() => rebuildWithMinorColumns(partsFixture(), partsSpec(undefined))).toThrow(/keeps no legacy column/);
      const reads = partsFixture(`CREATE TRIGGER parts_ai AFTER INSERT ON parts BEGIN INSERT INTO log VALUES ('part ' || NEW.amount); END;`);
      reads.pragma("foreign_keys = OFF");
      expect(() => rebuildWithMinorColumns(reads, partsSpec(false))).toThrow(/trigger parts_ai reads parts.amount/);
    });
  });
});
