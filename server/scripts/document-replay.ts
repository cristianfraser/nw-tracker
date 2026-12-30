/**
 * The database side of a document replay (`ingest/src/documentReplay/replayMain.ts` runs it; not
 * meant to be run by hand). The database is `NW_TRACKER_TEST_DB`, an absolute path.
 *
 *   snapshot --reference=<db>    copy the reference database, only read, beside the replay's
 *   init                         build the empty database and copy the snapshot's public market data and the person's answers into it;
 *                                write what Fintual's public prices answer (`document-replay-fintual.ts`)
 *   sources --of=<reference|replay>  the sources the snapshot, or the replay's database, holds something of, their switches,
 *                                and its accounts that no document makes, after `DOCUMENT_REPLAY_RESULT_PREFIX`
 *   dispatch --switches=<json>   queue a full sources poll and start its job as the scheduler would:
 *                                the run request the ingest service would get, after `DOCUMENT_REPLAY_RESULT_PREFIX`
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { DOCUMENT_REPLAY_RESULT_PREFIX, DOCUMENT_REPLAY_WORK_ENV } from "nw-tracker-contracts";
import { DEMO_MARKET_TABLES } from "../src/demoData/demoMarketArtifact.js";

const dbFile = process.env.NW_TRACKER_TEST_DB ?? "";
const work = process.env[DOCUMENT_REPLAY_WORK_ENV];
// Before `db.js` is imported, which migrates whatever database it opens.
if (!work || dbFile !== path.join(work, "replay.db")) throw new Error("NW_TRACKER_TEST_DB must be the replay's own database, in its work folder");
const referenceCopy = path.join(work, "reference.db");
const arg = (name: string): string => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (!hit) throw new Error(`--${name}= is required`);
  return hit.slice(name.length + 3);
};

/**
 * What the server's own syncs fetch from public sources before a first import. With no network it
 * must come from somewhere: imports price units, convert and wait by these rows. `market_symbols`
 * is what the provider states of a symbol, asked at its first trade.
 */
const REFERENCE_TABLES = [...DEMO_MARKET_TABLES, "fx_daily_bid_ask", "equity_splits", "rate_row_sources", "live_market_quotes", "market_symbols"] as const;

/** What the person answered and no document states. Each names its subject by what the documents say of it, so it is booked when they arrive. */
const PERSON_ANSWER_TABLES = ["state_bonus_answers"] as const;

async function snapshot(): Promise<void> {
  const reference = new Database(arg("reference"), { readonly: true, fileMustExist: true });
  await reference.backup(referenceCopy);
  reference.close();
}

async function init(): Promise<void> {
  const { db } = await import("../src/db.js");
  const source = new Database(referenceCopy, { readonly: true, fileMustExist: true });
  const accounts = db.prepare("SELECT COUNT(*) AS n FROM accounts").get() as { n: number };
  if (accounts.n > 0) throw new Error(`${dbFile} already holds ${accounts.n} account(s): a replay starts from an empty database`);
  const columnsOf = (d: Database.Database, t: string) => (d.prepare("SELECT name FROM pragma_table_info(?)").all(t) as { name: string }[]).map((c) => c.name);
  // A reference from before the answers were kept has none.
  const answers = PERSON_ANSWER_TABLES.filter((t) => columnsOf(source, t).length > 0);
  db.transaction(() => {
    for (const table of [...REFERENCE_TABLES, ...answers]) {
      const columns = columnsOf(db, table);
      if (columns.length === 0 || columns.join() !== columnsOf(source, table).join()) throw new Error(`reference database: ${table} has other columns than this version's`);
      const names = columns.map((c) => `"${c}"`).join(", ");
      const insert = db.prepare(`INSERT OR REPLACE INTO "${table}" (${names}) VALUES (${columns.map(() => "?").join(", ")})`);
      for (const row of source.prepare(`SELECT ${names} FROM "${table}"`).raw().iterate() as Iterable<unknown[]>) insert.run(...row);
    }
  })();
  const { fintualSeriesOfReference, FINTUAL_ANSWERS_FILE } = await import("../src/documentReplayFintual.js");
  const { isFintualCarryForwardFundUnitNote } = await import("../src/fintualFundUnitDaily.js");
  fs.writeFileSync(path.join(path.dirname(dbFile), FINTUAL_ANSWERS_FILE), JSON.stringify(fintualSeriesOfReference(source, isFintualCarryForwardFundUnitNote)));
  source.close();
}

async function sources(): Promise<void> {
  const { accountsWithoutReader, sourcesOnFile, sourceSwitchesOnFile } = await import("../src/documentReplaySources.js");
  const of = arg("of");
  if (of !== "reference" && of !== "replay") throw new Error("--of=reference or --of=replay");
  const db = new Database(of === "reference" ? referenceCopy : dbFile, { readonly: true, fileMustExist: true });
  console.log(DOCUMENT_REPLAY_RESULT_PREFIX + JSON.stringify({ on_file: sourcesOnFile(db), switches: sourceSwitchesOnFile(db), without_reader: accountsWithoutReader(db) }));
  db.close();
}

async function dispatch(): Promise<void> {
  const { sourceSwitchesReportSchema } = await import("nw-tracker-contracts");
  const { dispatchIngestJob, enqueueIngestRun, MANUAL_ENQUEUED_BY } = await import("../src/ingestRunScheduler.js");
  // json-ok: validated by the schema it is given to
  const switches = sourceSwitchesReportSchema.parse(JSON.parse(arg("switches")));
  const now = new Date();
  const { job } = enqueueIngestRun("nightly", now, "document replay", MANUAL_ENQUEUED_BY, now, true);
  let request: unknown = null;
  const outcome = await dispatchIngestJob(job, now, {
    notified: new Set(),
    switches: async () => switches,
    request: async (r) => {
      request = r;
      return { status: "accepted" };
    },
  });
  if (outcome !== "started") throw new Error(`the replay's run did not start: ${outcome}`);
  console.log(DOCUMENT_REPLAY_RESULT_PREFIX + JSON.stringify(request));
}

const command = process.argv[2];
if (command === "snapshot") await snapshot();
else if (command === "init") await init();
else if (command === "sources") await sources();
else if (command === "dispatch") await dispatch();
else throw new Error("document-replay.ts snapshot | init | sources | dispatch");
