/** What a new install's database starts with: reference rows, and none of the owner's merchants. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";

const serverDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-fresh-rows-"));

/** Built by the server's own database module (baseline, then every migration) in a process of its own. */
function freshDatabase(): Database.Database {
  const { VITEST: _vitest, ...parent } = process.env;
  const file = path.join(scratchDir, "fresh.db");
  execFileSync(process.execPath, ["--import", "tsx", "src/db.ts"], { cwd: serverDir, env: { ...parent, NW_TRACKER_TEST_DB: file }, encoding: "utf8" });
  return new Database(file);
}

describe("a new database", () => {
  const fresh = freshDatabase();
  afterAll(() => {
    fresh.close();
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });
  const column = (sql: string): unknown[] => fresh.prepare(sql).pluck().all();

  it("knows no merchant, employer or payee", () => {
    expect(column(`SELECT COUNT(*) FROM vendor_catalog`)).toEqual([0]);
    expect(column(`SELECT COUNT(*) FROM expense_category_rules`)).toEqual([0]);
    expect(column(`SELECT name_key FROM outside_parties ORDER BY name_key`)).toEqual(["unknown", "unrecorded account"]);
  });

  it("files a first income under the system parties the flow triggers look up", () => {
    fresh.prepare(`INSERT INTO income_entries (received_on, source, amount_minor, currency) VALUES ('2099-01-05', 'Vitest fresh', 1000, 'clp')`).run();
    expect(
      column(`SELECT p.name_key FROM income_entries e JOIN flows f ON f.id = e.flow_id JOIN outside_parties p ON p.id = f.from_party_id`)
    ).toEqual(["unknown"]);
  });

  it("holds the reference rows code looks up", () => {
    expect(column(`SELECT code FROM currencies`)).toEqual(expect.arrayContaining(["clp", "usd", "eur", "uf"]));
    expect(column(`SELECT slug FROM cc_expense_categories`)).toEqual(
      expect.arrayContaining(["unclassified", "bills", "no_cuenta", "deposits", "checking_internal_transfer"])
    );
    expect(column(`SELECT id FROM markets`)).toEqual(expect.arrayContaining(["nyse", "santiago"]));
    expect(column(`SELECT slug FROM benchmarks`)).toEqual(expect.arrayContaining(["spy", "uf"]));
    expect(column(`SELECT slug FROM benchmarks`)).not.toContain("mortgage");
    expect(column(`SELECT DISTINCT calendar FROM holidays ORDER BY calendar`)).toEqual(["chile", "nyse"]);
  });
});
