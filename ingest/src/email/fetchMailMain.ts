/**
 * Fetch one mail source's documents (`mailFetcher.ts`):
 *
 *   npm run fetch:<source> -w nw-tracker-ingest [-- --days=N] [--all] [--dry-run] [--force]
 *
 * The window is `firstRun.ts`'s: the source's full history until the step has completed once in an
 * inbox, then `DEFAULT_MAIL_WINDOW_DAYS`. `--days` names it by hand, `--all` reads the full history
 * again, `--dry-run` lists without writing, `--force` ignores the ledger.
 * Exit 1 when a mail had a shape the source does not take, or the fetch failed.
 */
import { setForceRefetch } from "../documentLedger.js";
import { log } from "../log.js";
import { reportStepResult } from "../stepResult.js";
import { withMailSession } from "./imapSession.js";
import { fetchMailDocuments } from "./mailFetcher.js";
import { MAIL_DOCUMENT_SOURCES } from "./mailSources.js";

const [name, ...argv] = process.argv.slice(2);
const source = MAIL_DOCUMENT_SOURCES[name ?? ""];
if (!source) throw new Error(`usage: fetchMailMain.ts <${Object.keys(MAIL_DOCUMENT_SOURCES).join("|")}> [--days=N] [--all] [--dry-run] [--force]`);
const daysRaw = Number(argv.find((a) => a.startsWith("--days="))?.split("=")[1]);
setForceRefetch(argv.includes("--force"));

withMailSession(async (session) => {
  const result = await fetchMailDocuments(session, source, {
    step: name!,
    windowDays: Number.isFinite(daysRaw) && daysRaw > 0 ? daysRaw : undefined,
    allHistory: argv.includes("--all"),
    dryRun: argv.includes("--dry-run"),
  });
  log("");
  log(
    `Summary: ${result.saved.length} saved, ${result.skipped.length} skipped` +
      (result.errors.length > 0 ? `, ${result.errors.length} ERROR(S)` : "")
  );
  if (!argv.includes("--dry-run")) reportStepResult({ staged: result.saved.length, notices: result.notices });
  process.exitCode = result.errors.length > 0 ? 1 : 0;
}).catch((err: unknown) => {
  log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
