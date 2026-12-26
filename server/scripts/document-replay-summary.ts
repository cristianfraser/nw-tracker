/**
 * Counts by kind of any nw-tracker database, as JSON (`src/documentReplaySummary.ts`).
 * The file is opened read-only and never migrated.
 *
 *   npm run document-replay:summary -w nw-tracker-server --silent -- --db=<absolute path> [--digests]
 */
import Database from "better-sqlite3";
import { DOCUMENT_REPLAY_RESULT_PREFIX } from "nw-tracker-contracts";
import { documentReplaySummary, documentTableDigests } from "../src/documentReplaySummary.js";

const file = process.argv.find((a) => a.startsWith("--db="))?.slice("--db=".length);
if (!file) throw new Error("--db=<absolute path of a database> is required");
const db = new Database(file, { readonly: true, fileMustExist: true });
console.log(DOCUMENT_REPLAY_RESULT_PREFIX + JSON.stringify(process.argv.includes("--digests") ? documentTableDigests(db) : documentReplaySummary(db)));
db.close();
