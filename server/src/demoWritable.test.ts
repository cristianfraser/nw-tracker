import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import {
  DEMO_WRITES_PER_VISITOR_PER_DAY,
  demoResetDue,
  demoWriteQuotaMiddleware,
  markDemoWritten,
  resetDemoDatabaseToPristine,
  resetDemoDatabaseToPristineInPieces,
  resetDemoWritableStateForTest,
  saveDemoPristineCopy,
  takeDemoWrite,
} from "./demoWritable.js";
import { db } from "./db.js";
import { DEMO_RESET_KEPT_TABLES } from "./demoRestore.js";
import { assertDemoManualExpenseDescription, demoWriteAllowedByPolicy } from "./demoWritePolicy.js";

afterEach(() => resetDemoWritableStateForTest());

describe("demo write policy", () => {
  it("opens the edits without free text", () => {
    expect(demoWriteAllowedByPolicy("PATCH", "/api/flows/expenses/lines/412/category")).toBe(true);
    expect(demoWriteAllowedByPolicy("PATCH", "/api/flows/expenses/lines/-7/category")).toBe(true);
    expect(demoWriteAllowedByPolicy("PUT", "/api/flows/expenses/purchase-big-group")).toBe(true);
    expect(demoWriteAllowedByPolicy("POST", "/api/income/movements/12/refund")).toBe(true);
    expect(demoWriteAllowedByPolicy("DELETE", "/api/income/movements/12/refund")).toBe(true);
    expect(demoWriteAllowedByPolicy("PUT", "/api/accounts/3/cc-statement-lines/88/cuotas")).toBe(true);
    expect(demoWriteAllowedByPolicy("PUT", "/api/flows/expenses/line-pieces")).toBe(true);
    expect(demoWriteAllowedByPolicy("POST", "/api/flows/expenses/manual")).toBe(true);
    expect(demoWriteAllowedByPolicy("PATCH", "/api/flows/expenses/manual/5")).toBe(true);
    expect(demoWriteAllowedByPolicy("DELETE", "/api/flows/expenses/manual/5")).toBe(true);
    expect(demoWriteAllowedByPolicy("POST", "/api/conditions/findings/9/apply")).toBe(true);
    expect(demoWriteAllowedByPolicy("POST", "/api/conditions/findings/9/undo")).toBe(true);
    expect(demoWriteAllowedByPolicy("POST", "/api/conditions/findings/9/dismiss")).toBe(true);
  });

  it("keeps free text, creation and deletes of imported data closed", () => {
    expect(demoWriteAllowedByPolicy("PATCH", "/api/flows/expenses/purchase-notes")).toBe(false);
    expect(demoWriteAllowedByPolicy("POST", "/api/flows/expenses/big-groups")).toBe(false);
    expect(demoWriteAllowedByPolicy("DELETE", "/api/accounts/3/cc-statement-lines/88")).toBe(false);
    expect(demoWriteAllowedByPolicy("POST", "/api/movements")).toBe(false);
    expect(demoWriteAllowedByPolicy("GET", "/api/flows/expenses/manual")).toBe(false);
    expect(demoWriteAllowedByPolicy("PATCH", "/api/income/movements/12")).toBe(false);
    // The triage's free-text and switches: answers, investigating, the disclosure, the fix-kind mode, builds.
    expect(demoWriteAllowedByPolicy("POST", "/api/conditions/answers")).toBe(false);
    expect(demoWriteAllowedByPolicy("POST", "/api/conditions/triage")).toBe(false);
    expect(demoWriteAllowedByPolicy("POST", "/api/conditions/findings/9/disclosure")).toBe(false);
    expect(demoWriteAllowedByPolicy("PATCH", "/api/conditions/fix-patterns/broker.listed_missing")).toBe(false);
    expect(demoWriteAllowedByPolicy("POST", "/api/conditions/findings/9/review")).toBe(false);
  });

  it("checks a manual expense's description only in demo mode", () => {
    const prev = process.env.DEMO_MODE;
    try {
      delete process.env.DEMO_MODE;
      expect(() => assertDemoManualExpenseDescription("anything at all")).not.toThrow();
      process.env.DEMO_MODE = "1";
      expect(() => assertDemoManualExpenseDescription("Coffee")).not.toThrow();
      expect(() => assertDemoManualExpenseDescription(" Taxi ")).not.toThrow();
      expect(() => assertDemoManualExpenseDescription("visit my site")).toThrow(/must be one of/);
      expect(() => assertDemoManualExpenseDescription(undefined)).toThrow();
    } finally {
      if (prev === undefined) delete process.env.DEMO_MODE;
      else process.env.DEMO_MODE = prev;
    }
  });
});

describe("demo write quota", () => {
  it("allows a fixed number of writes per visitor and day", () => {
    for (let i = 0; i < DEMO_WRITES_PER_VISITOR_PER_DAY; i++) expect(takeDemoWrite("a", "2026-11-07")).toBe(true);
    expect(takeDemoWrite("a", "2026-11-07")).toBe(false);
    expect(takeDemoWrite("b", "2026-11-07")).toBe(true);
    expect(takeDemoWrite("a", "2026-11-08")).toBe(true);
  });

  function run(method: string, p: string, userAgent = "Mozilla/5.0 test") {
    const guard = demoWriteQuotaMiddleware();
    let nexted = false;
    let statusCode: number | null = null;
    let body: unknown = null;
    const res = {
      status(code: number) {
        statusCode = code;
        return { json: (payload: unknown) => void (body = payload) };
      },
    };
    const req = { method, path: p, headers: { "user-agent": userAgent, "cf-connecting-ip": "203.0.113.9" }, ip: "" };
    guard(req as any, res as any, () => void (nexted = true));
    return { nexted, statusCode, body };
  }

  it("answers 429 demo_write_limit once the allowance is spent, and refuses bots", () => {
    const prevSalt = process.env.DEMO_ANALYTICS_SALT;
    process.env.DEMO_ANALYTICS_SALT = "test-salt";
    try {
      const writePath = "/api/flows/expenses/line-pieces";
      expect(run("GET", "/api/dashboard/page-bundle").nexted).toBe(true);
      expect(run("PUT", writePath, "curl/8.0").statusCode).toBe(403);
      for (let i = 0; i < DEMO_WRITES_PER_VISITOR_PER_DAY; i++) expect(run("PUT", writePath).nexted).toBe(true);
      const over = run("PUT", writePath);
      expect(over.statusCode).toBe(429);
      expect(over.body).toEqual({ error: "demo_write_limit" });
    } finally {
      if (prevSalt === undefined) delete process.env.DEMO_ANALYTICS_SALT;
      else process.env.DEMO_ANALYTICS_SALT = prevSalt;
    }
  });
});

describe("demoResetDue", () => {
  const base = { written: true, awake: true, chileYmd: "2026-11-07", chileHour: 12, nightlyDoneFor: "2026-11-07" };

  it("resets when idle after a write", () => {
    expect(demoResetDue({ ...base, awake: false }).reset).toBe(true);
    expect(demoResetDue({ ...base, awake: true }).reset).toBe(false);
  });

  it("resets at 04:00 Chile once a day, even while awake", () => {
    expect(demoResetDue({ ...base, chileYmd: "2026-11-08", chileHour: 3 })).toEqual({ reset: false, nightly: false });
    expect(demoResetDue({ ...base, chileYmd: "2026-11-08", chileHour: 4 })).toEqual({ reset: true, nightly: true });
    expect(demoResetDue({ ...base, chileYmd: "2026-11-08", chileHour: 4, nightlyDoneFor: "2026-11-08" }).reset).toBe(false);
  });

  it("skips when nothing was written (the nightly slot still counts as done)", () => {
    expect(demoResetDue({ ...base, written: false, awake: false, chileYmd: "2026-11-08", chileHour: 5 })).toEqual({
      reset: false,
      nightly: true,
    });
  });
});

describe("resetDemoDatabaseToPristine", () => {
  // A scratch database of its own: restoring the shared test DB would undo the fixtures of any
  // other suite running against it at the same time.
  it("restores the saved state, foreign keys and sequences included, and does nothing without a write", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-pristine-"));
    const scratch = new Database(path.join(dir, "demo.db"));
    const pristine = path.join(dir, "demo.db.pristine");
    try {
      scratch.pragma("foreign_keys = ON");
      scratch.exec(`
        CREATE TABLE parent (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
        CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id) ON DELETE CASCADE);
        CREATE TABLE mark_input_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT);
        INSERT INTO parent (name) VALUES ('a'), ('b');
        INSERT INTO child (parent_id) VALUES (1), (2);
      `);
      saveDemoPristineCopy(pristine, scratch);
      const count = (t: string) => (scratch.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number }).c;
      expect(resetDemoDatabaseToPristine({ pristinePath: pristine, database: scratch })).toBeNull();

      scratch.exec(`
        INSERT INTO parent (name) VALUES ('visitor');
        DELETE FROM parent WHERE id = 1;
        INSERT INTO mark_input_changes (source) VALUES ('movements');
      `);
      expect(count("child")).toBe(1);
      markDemoWritten();
      expect(resetDemoDatabaseToPristine({ pristinePath: pristine, database: scratch })).not.toBeNull();
      expect(scratch.prepare(`SELECT name FROM parent ORDER BY id`).pluck().all()).toEqual(["a", "b"]);
      expect(count("child")).toBe(2);
      expect(count("mark_input_changes")).toBe(0);
      expect(scratch.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'parent'`).pluck().get()).toBe(2);
      // The change log's sequence is not rewound: the next row's id is above every id this process applied.
      expect(scratch.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'mark_input_changes'`).pluck().get()).toBe(1);
      expect(scratch.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(resetDemoDatabaseToPristine({ pristinePath: pristine, database: scratch })).toBeNull();
    } finally {
      scratch.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // A movement's delete trigger removes its evidence; `evidence` sorts before `movements`, so a
  // refill with triggers live would empty the evidence it had just restored.
  it("fires no trigger while refilling, and keeps the triggers afterwards", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-pristine-"));
    const scratch = new Database(path.join(dir, "demo.db"));
    const pristine = path.join(dir, "demo.db.pristine");
    try {
      scratch.exec(`
        CREATE TABLE evidence (id INTEGER PRIMARY KEY, movement_id INTEGER NOT NULL);
        CREATE TABLE movements (id INTEGER PRIMARY KEY, amount INTEGER NOT NULL);
        CREATE TRIGGER movements_ad AFTER DELETE ON movements BEGIN
          DELETE FROM evidence WHERE movement_id = OLD.id;
        END;
        CREATE TRIGGER movements_ai AFTER INSERT ON movements BEGIN
          INSERT INTO evidence (movement_id) VALUES (NEW.id);
        END;
        INSERT INTO movements (id, amount) VALUES (1, 100), (2, 200);
      `);
      saveDemoPristineCopy(pristine, scratch);
      scratch.exec(`INSERT INTO movements (id, amount) VALUES (3, 300)`);
      markDemoWritten();
      expect(resetDemoDatabaseToPristine({ pristinePath: pristine, database: scratch })).not.toBeNull();
      expect(scratch.prepare(`SELECT movement_id FROM evidence ORDER BY movement_id`).pluck().all()).toEqual([1, 2]);
      scratch.exec(`DELETE FROM movements WHERE id = 2`);
      expect(scratch.prepare(`SELECT movement_id FROM evidence ORDER BY movement_id`).pluck().all()).toEqual([1]);
    } finally {
      scratch.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes only the rows that differ, a row changed in place included", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-pristine-"));
    const scratch = new Database(path.join(dir, "demo.db"));
    const pristine = path.join(dir, "demo.db.pristine");
    try {
      scratch.exec(`
        CREATE TABLE prices (ticker TEXT NOT NULL, day TEXT NOT NULL, close REAL, PRIMARY KEY (ticker, day));
        INSERT INTO prices VALUES ('A', '2026-01-01', 1), ('A', '2026-01-02', NULL), ('B', '2026-01-01', 3);
      `);
      for (let i = 0; i < 200; i++) scratch.prepare(`INSERT INTO prices VALUES ('C', ?, ?)`).run(`d${i}`, i);
      saveDemoPristineCopy(pristine, scratch);
      scratch.exec(`
        UPDATE prices SET close = 9 WHERE ticker = 'A' AND day = '2026-01-01';
        DELETE FROM prices WHERE ticker = 'B';
        INSERT INTO prices VALUES ('Z', '2026-01-03', 5);
      `);
      const result = resetDemoDatabaseToPristine({ force: true, pristinePath: pristine, database: scratch });
      // The changed row out and back, B back, Z out; the NULL row and the 200 others untouched.
      expect(result?.rowsWritten).toBe(4);
      expect(scratch.prepare(`SELECT ticker || ':' || day || ':' || ifnull(close, 'null') FROM prices WHERE ticker <> 'C' ORDER BY 1`).pluck().all()).toEqual([
        "A:2026-01-01:1.0",
        "A:2026-01-02:null",
        "B:2026-01-01:3.0",
      ]);
      expect(resetDemoDatabaseToPristine({ force: true, pristinePath: pristine, database: scratch })?.rowsWritten).toBe(0);
    } finally {
      scratch.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("in pieces: finds the diff again when a write lands between its steps", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-pristine-"));
    const scratch = new Database(path.join(dir, "demo.db"));
    const pristine = path.join(dir, "demo.db.pristine");
    try {
      scratch.exec(`
        CREATE TABLE a (id INTEGER PRIMARY KEY, v TEXT);
        CREATE TABLE b (id INTEGER PRIMARY KEY, v TEXT);
        INSERT INTO a VALUES (1, 'x'); INSERT INTO b VALUES (1, 'y');
      `);
      saveDemoPristineCopy(pristine, scratch);
      scratch.exec(`UPDATE a SET v = 'visitor'`);
      markDemoWritten();
      let writes = 0;
      let wroteInGap = false;
      // The first diff pass sees one write land after it read `b`'s diff (a visitor's edit).
      const writeCount = () => {
        if (!wroteInGap && writes === 1) {
          scratch.exec(`UPDATE b SET v = 'late'`);
          wroteInGap = true;
          writes += 1;
        } else if (!wroteInGap) writes += 1;
        return writes;
      };
      const result = await resetDemoDatabaseToPristineInPieces({ pristinePath: pristine, database: scratch, writeCount });
      expect(result?.rowsWritten).toBe(4);
      expect(scratch.prepare(`SELECT v FROM a UNION ALL SELECT v FROM b`).pluck().all()).toEqual(["x", "y"]);
      expect(await resetDemoDatabaseToPristineInPieces({ pristinePath: pristine, database: scratch, writeCount })).toBeNull();
    } finally {
      scratch.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("the tables it keeps", () => {
    const withScratch = async (run: (scratch: Database.Database, reset: () => Promise<unknown>) => Promise<void>) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-pristine-"));
      const scratch = new Database(path.join(dir, "demo.db"));
      const pristine = path.join(dir, "demo.db.pristine");
      try {
        scratch.exec(`
          CREATE TABLE prices (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, close REAL NOT NULL);
          CREATE TABLE equity_splits (ticker TEXT NOT NULL, ex_date TEXT NOT NULL, PRIMARY KEY (ticker, ex_date));
          CREATE TABLE edits (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT NOT NULL);
          INSERT INTO prices (day, close) VALUES ('2026-01-01', 90);
          INSERT INTO edits (v) VALUES ('generated');
        `);
        saveDemoPristineCopy(pristine, scratch);
        // A visit: the syncs append a day, a visitor edits.
        scratch.exec(`
          INSERT INTO prices (day, close) VALUES ('2026-01-02', 93);
          INSERT INTO edits (v) VALUES ('visitor');
        `);
        await run(scratch, () =>
          resetDemoDatabaseToPristineInPieces({
            force: true,
            pristinePath: pristine,
            database: scratch,
            writeCount: () => 0,
            keep: ["prices"],
          })
        );
      } finally {
        scratch.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };

    it("takes a visitor's edit back and leaves the synced prices and their sequence", () =>
      withScratch(async (scratch, reset) => {
        await reset();
        expect(scratch.prepare(`SELECT v FROM edits`).pluck().all()).toEqual(["generated"]);
        expect(scratch.prepare(`SELECT day FROM prices ORDER BY day`).pluck().all()).toEqual(["2026-01-01", "2026-01-02"]);
        expect(scratch.prepare(`SELECT name, seq FROM sqlite_sequence ORDER BY name`).raw().all()).toEqual([
          ["edits", 1],
          ["prices", 2],
        ]);
      }));

    it("takes the prices back too once a split was recorded, whose share movements go back", () =>
      withScratch(async (scratch, reset) => {
        scratch.exec(`INSERT INTO equity_splits VALUES ('DEMO', '2026-01-02'); UPDATE prices SET close = close / 3;`);
        await reset();
        expect(scratch.prepare(`SELECT day, close FROM prices`).raw().all()).toEqual([["2026-01-01", 90]]);
        expect(scratch.prepare(`SELECT COUNT(*) FROM equity_splits`).pluck().get()).toBe(0);
      }));

    it("are tables of the app's schema", () => {
      const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).pluck().all();
      expect(tables).toEqual(expect.arrayContaining([...DEMO_RESET_KEPT_TABLES, "equity_splits"]));
    });
  });
});
