/**
 * Send Buda's history to the server as `exchange.account_history`: the exchange's peso wallet, one account per coin,
 * and every executed trade, deposit, withdrawal and coin move.
 *
 *   npm run import:buda-history              # report only
 *   npm run import:buda-history -- --apply   # write
 *
 * Reads `cfraser/buda/buda-history.csv` and every `cfraser/buda/buda-trade-details-*.json` (`history.ts`), put there by
 * hand: no run fetches them. The whole history is sent every time, and the server writes what it does not have.
 *
 * What the history does not state is one standing notice (`exchange-history-gap`), never an estimate.
 *
 * Exit status: non-zero when a file does not read whole (an unknown kind, status or coin, a trade without its detail),
 * or the server refuses the history or is not reachable. A history that waits for the coins' closes passes, saying so.
 */
import { reportKeyedNotices, reportStepResult } from "../stepResult.js";
import { BUDA_GAP_SUBJECT, importBudaHistory } from "./importHistory.js";

const apply = process.argv.includes("--apply");
const { exitCode, result, notices } = await importBudaHistory({ apply });
reportStepResult(result);
if (apply && notices != null) reportKeyedNotices("exchange-history-gap", notices, process.env, { subjectPrefixes: [BUDA_GAP_SUBJECT] });
process.exitCode = exitCode;
