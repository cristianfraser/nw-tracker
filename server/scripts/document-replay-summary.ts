/**
 * Counts by kind of any nw-tracker database, as JSON (`src/documentReplaySummary.ts`).
 * The file is opened read-only and never migrated. What is counted by the app's own rules (`CountedByTheApp`)
 * is counted on a copy, which opening it as the app's database brings up to this version; it is deleted after.
 *
 *   npm run document-replay:summary -w nw-tracker-server --silent -- --db=<absolute path> [--digests]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { DOCUMENT_REPLAY_RESULT_PREFIX } from "nw-tracker-contracts";
import { accountKinds } from "../src/accountKindNames.js";
import { documentReplaySummary, documentTableDigests, type CountedByTheApp } from "../src/documentReplaySummary.js";

const file = process.argv.find((a) => a.startsWith("--db="))?.slice("--db=".length);
if (!file) throw new Error("--db=<absolute path of a database> is required");

async function countedOnCopy(source: Database.Database): Promise<CountedByTheApp> {
  // Mode 0700: it holds a person's whole database.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-replay-summary-"));
  // An interrupted run would skip the `finally`.
  const stop = (signal: NodeJS.Signals) => {
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", stop).once("SIGTERM", stop);
  try {
    const copy = path.join(dir, "copy.db");
    await source.backup(copy);
    // Before `db.js` is imported, which opens and migrates the database this names.
    process.env.NW_TRACKER_TEST_DB = copy;
    const { db } = await import("../src/db.js");
    if (db.name !== copy) throw new Error("the app opened another database than the copy to count");
    // The gaps this version states, as its server does when it starts on that database.
    const { settleHistoryGaps } = await import("../src/historyGapsSettle.js");
    settleHistoryGaps();
    const { ownMoneyPairing } = await import("../src/ownMoneyPairing.js");
    const { waitingBrokerTrades } = await import("../src/waitingBrokerTrades.js");
    const counted = { own_money_pairing: ownMoneyPairing(accountKinds(db)), waiting_trades: waitingBrokerTrades() };
    db.close();
    return counted;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const db = new Database(file, { readonly: true, fileMustExist: true });
const result = process.argv.includes("--digests") ? documentTableDigests(db) : documentReplaySummary(db, await countedOnCopy(db));
console.log(DOCUMENT_REPLAY_RESULT_PREFIX + JSON.stringify(result));
db.close();
