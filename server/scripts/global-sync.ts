/**
 * CLI entry for `npm run sync:all`. Implementation lives in `src/globalSyncAll.ts`.
 */
// Registers the expense link sync, which a split recorded by the run asks for.
import "../src/expenseAssignmentWrites.js";
import { runGlobalSyncAll } from "../src/globalSyncAll.js";

void runGlobalSyncAll().then((code) => process.exit(code));
