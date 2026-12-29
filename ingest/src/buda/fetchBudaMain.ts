/**
 * Read Buda's history from its API and send it to the server as `exchange.account_history`, the same document as the
 * site's files (`import:buda-history`).
 *
 *   npm run fetch:buda -w nw-tracker-ingest              # read, compare and report; writes nothing
 *   npm run fetch:buda -w nw-tracker-ingest -- --apply   # write
 *
 * The key and its secret are Keychain items `npm run setup` writes; with neither stored it does nothing. Only GET requests
 * are made (`apiClient.ts`). The whole history is read every time, and the server writes what it does not have.
 *
 * Exit status: non-zero when Buda refuses the key or answers in another shape, when an event cannot be stated, when no
 * balance says how a fee reads (`feeReadings.ts`; the other events are sent), or when the server refuses the history.
 */
import { reportKeyedNotices, reportStepResult } from "../stepResult.js";
import { BUDA_API_GAP_SUBJECT, importBudaApi } from "./apiImport.js";

const apply = process.argv.includes("--apply");
const { exitCode, result, notices } = await importBudaApi({ apply });
reportStepResult(result);
if (apply && notices != null) reportKeyedNotices("exchange-history-gap", notices, process.env, { subjectPrefixes: [BUDA_API_GAP_SUBJECT] });
process.exitCode = exitCode;
