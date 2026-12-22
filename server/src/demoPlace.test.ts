import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { placeDemoDb } from "./demoPlace.js";
import { DEMO_RESET_KEPT_TABLES } from "./demoRestore.js";
import { readDemoStory, writeDemoBuild } from "./demoStory.js";

describe("placeDemoDb", () => {
  let dir: string;
  let build: string;
  let disk: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-place-"));
    build = path.join(dir, "build.db");
    disk = path.join(dir, "disk", "demo.db");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** A build that generated a story whose one edit row reads `v`. */
  const generate = (id: string, v: string, fingerprint = "f1") => {
    fs.rmSync(`${build}.pristine`, { force: true });
    const db = new Database(`${build}.pristine`);
    for (const t of [...DEMO_RESET_KEPT_TABLES, "equity_splits"]) db.exec(`CREATE TABLE ${t} (id INTEGER PRIMARY KEY)`);
    db.exec(`CREATE TABLE schema_migrations (id TEXT PRIMARY KEY); INSERT INTO schema_migrations VALUES ('1');
             CREATE TABLE edits (id INTEGER PRIMARY KEY, v TEXT)`);
    db.prepare(`INSERT INTO edits (v) VALUES (?)`).run(v);
    db.close();
    fs.mkdirSync(`${build}.triage`, { recursive: true });
    fs.writeFileSync(path.join(`${build}.triage`, "shadow"), v);
    writeDemoBuild(build, { fingerprint, generated: { id, fingerprint, generated_on: "2026-12-21" } });
  };
  const keep = (fingerprint = "f1") => writeDemoBuild(build, { fingerprint, generated: null });
  const onDisk = <T>(fn: (db: Database.Database) => T): T => {
    const db = new Database(disk);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const edits = () => onDisk((db) => db.prepare(`SELECT v FROM edits`).pluck().all());

  it("places a generated database once: a restart of that deploy keeps it, prices included", () => {
    generate("g1", "first");
    expect(placeDemoDb(build, disk)).toMatch(/placed/);
    onDisk((db) => db.exec(`INSERT INTO edits (v) VALUES ('visitor'); INSERT INTO equity_daily VALUES (7)`));
    fs.writeFileSync(path.join(`${disk}.sync`, "state"), "synced");
    expect(placeDemoDb(build, disk)).toMatch(/kept .* 1 rows taken back/);
    expect(edits()).toEqual(["first"]);
    expect(onDisk((db) => db.prepare(`SELECT id FROM equity_daily`).pluck().all())).toEqual([7]);
    expect(fs.readdirSync(`${disk}.sync`)).toEqual(["state"]);
  });

  it("replaces the database, its copy and the triage folder with a newer one, never replaying the old WAL", () => {
    generate("g1", "first");
    placeDemoDb(build, disk);
    // A killed server leaves its WAL behind: copied while the connection holds it.
    const killed = new Database(disk);
    killed.pragma("journal_mode = WAL");
    killed.exec(`INSERT INTO edits (v) VALUES ('in the WAL')`);
    fs.copyFileSync(`${disk}-wal`, `${disk}-wal.left`);
    killed.close();
    fs.renameSync(`${disk}-wal.left`, `${disk}-wal`);
    fs.writeFileSync(path.join(`${disk}.sync`, "state"), "synced");
    generate("g2", "second", "f2");
    expect(placeDemoDb(build, disk)).toMatch(/placed/);
    expect(edits()).toEqual(["second"]);
    expect(fs.readFileSync(`${disk}.pristine`).equals(fs.readFileSync(`${build}.pristine`))).toBe(true);
    expect(fs.readFileSync(path.join(`${disk}.triage`, "shadow"), "utf8")).toBe("second");
    expect(fs.readdirSync(`${disk}.sync`)).toEqual([]);
    expect(readDemoStory(disk)?.id).toBe("g2");
  });

  it("leaves a database a stopped boot had migrated for the next boot to finish", () => {
    generate("g1", "first");
    placeDemoDb(build, disk);
    onDisk((db) => db.exec(`INSERT INTO schema_migrations VALUES ('2'); CREATE TABLE added (id INTEGER PRIMARY KEY)`));
    keep();
    expect(placeDemoDb(build, disk)).toMatch(/already migrated/);
    expect(onDisk((db) => db.prepare(`SELECT COUNT(*) FROM schema_migrations`).pluck().get())).toBe(2);
  });

  it("refuses to serve when the build relied on a database the disk does not hold", () => {
    keep();
    expect(() => placeDemoDb(build, disk)).toThrow(/holds no story.*DEMO_REGENERATE/);
    generate("g1", "first");
    placeDemoDb(build, disk);
    keep("f2");
    expect(() => placeDemoDb(build, disk)).toThrow(/another story/);
  });
});
