/**
 * Read Buda's history from its API and send it to the server as `exchange.account_history`, the same document as the
 * site's files (`import:buda-history`).
 *
 *   npm run fetch:buda -w nw-tracker-ingest              # read, compare and report; writes nothing
 *   npm run fetch:buda -w nw-tracker-ingest -- --apply   # write
 *   … -- --stored                                        # what an earlier read kept, with no key and no request
 *
 * Every answer is kept as received (`cfraser/buda-readings/`, the last two reads), before anything reads it.
 *
 * The nightly run adds `--scheduled`: where the accounts hold Buda movements of another source, the server then writes
 * nothing until a person has applied this route once (`exchangeHistoryApply.ts`).
 *
 * The key and its secret are Keychain items `npm run setup:buda` or the setup writes; with neither stored it does nothing. Only GET requests
 * are made (`apiClient.ts`). The whole history is read every time, and the server writes what it does not have.
 *
 * Exit status: non-zero when Buda refuses the key or answers in another shape, when a recent event cannot be stated or may
 * be on file already (the other events are sent), or when the server refuses the history. An old one, and a balance the
 * history does not make, are standing notices.
 */
import { reportKeyedNotices, reportStepResult } from "../stepResult.js";
import { importBudaApi } from "./apiImport.js";

const apply = process.argv.includes("--apply");
const { exitCode, result, notices, judged } = await importBudaApi({ apply, scheduled: process.argv.includes("--scheduled"), stored: process.argv.includes("--stored") });
reportStepResult(result);
if (apply && notices != null) reportKeyedNotices("exchange-history-gap", notices, process.env, { subjectPrefixes: judged });
process.exitCode = exitCode;
