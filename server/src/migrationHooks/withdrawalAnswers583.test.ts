/** Migration 583 on a database that ran either version of 582's hook. Scratch schema, in memory. */
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { db } from "../db.js";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { runWithdrawalAnswers583 } from "./withdrawalAnswers583.js";

const sqlOf = (name: string) => db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).pluck().get(name) as string;
const linkTriggers = `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'flow_links' ORDER BY rowid`;

describe("migration 583", () => {
  it("leaves the triggers of a new database, whether 582 had installed its own or not", () => {
    for (const had of [true, false]) {
      const dbi = new Database(":memory:");
      try {
        for (const t of ["mark_input_changes", "flow_links", "flow_cash_withdrawals", "flow_withdrawal_answers"]) dbi.exec(sqlOf(t));
        for (const t of db.prepare(linkTriggers).all() as { name: string; sql: string }[]) if (t.name.startsWith("write_log_")) dbi.exec(t.sql);
        for (const sql of writeLogTriggerSql("flow_cash_withdrawals", ["flow_id"], null)) dbi.exec(sql);
        if (had) dbi.exec(`CREATE TRIGGER flow_links_cash_withdrawal_ad AFTER DELETE ON flow_links BEGIN SELECT 1; END`);
        runWithdrawalAnswers583(dbi);
        expect(dbi.prepare(linkTriggers).all()).toEqual(db.prepare(linkTriggers).all());
      } finally {
        dbi.close();
      }
    }
  });
});
