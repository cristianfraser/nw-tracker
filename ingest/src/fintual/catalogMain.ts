/**
 * Read Fintual's whole asset catalog and send it as one `broker.catalog` (`catalog.ts`), so a
 * broker mail naming a company the account does not hold still resolves to Fintual's symbol.
 *
 *   npm run fetch:fintual-catalog -w nw-tracker-ingest           # nightly; reads at most once in READ_EVERY_DAYS
 *   … -- --force                                                 # read now whatever the last read was
 *   … -- --dry-run                                               # read, then the server applies and rolls back
 *   … -- --stored                                                # the newest walk kept, no site asked
 *
 * Signed in with the session the wallet import uses (`gql.ts`), a few searches at a time
 * with a pause, so the walk (~1 700 searches) takes a few minutes. The last read is in
 * `cfraser/.fintual-catalog-state.json`.
 */
import fs from "node:fs";
import path from "node:path";
import { brokerCatalogKind, type BrokerCatalogApplyDetails } from "nw-tracker-contracts";
import { log } from "../log.js";
import { resolveCfraserDir } from "../paths.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { noteStepFailure } from "../stepFailure.js";
import { reportStepResult } from "../stepResult.js";
import { catalogEnvelope, pruneFintualReadings, readCatalog } from "./readings.js";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const force = args.includes("--force");

const stored = args.includes("--stored");

const READ_EVERY_DAYS = 28;

type State = { last_read_at: string | null };
const stateFile = (): string => path.join(resolveCfraserDir(), ".fintual-catalog-state.json");

function readState(): State {
  if (!fs.existsSync(stateFile())) return { last_read_at: null };
  // json-ok: this module wrote the file (below)
  const raw = JSON.parse(fs.readFileSync(stateFile(), "utf-8")) as Partial<State>;
  return { last_read_at: raw.last_read_at ?? null };
}

async function main(): Promise<number> {
  const now = new Date();
  const state = readState();
  if (!force && !stored && state.last_read_at != null && now.getTime() - new Date(state.last_read_at).getTime() < READ_EVERY_DAYS * 86_400_000) {
    log(`read ${state.last_read_at}: less than ${READ_EVERY_DAYS} days ago`);
    reportStepResult({ nothing_to_do: `read less than ${READ_EVERY_DAYS} days ago` });
    return 0;
  }
  const started = Date.now();
  const read = await readCatalog({ stored });
  if (read === null) {
    log("Fintual catalog: no walk is kept");
    reportStepResult({ nothing_to_do: "no walk is kept" });
    return 0;
  }
  const crawl = read.value;
  log(
    `Fintual catalog: ${crawl.assets.length} assets in ${crawl.calls} searches, ${Math.round((Date.now() - started) / 1000)} s` +
      (crawl.capped.length ? `; ${crawl.capped.length} prefixes still full at the longest length (fuzzy match)` : "")
  );
  try {
    const { payload, source } = catalogEnvelope(read);
    const result = await ingestClient().send(brokerCatalogKind, payload, source, { dryRun });
    const d = result.details as BrokerCatalogApplyDetails | undefined;
    log(
      `server: ${result.status}${dryRun ? " (dry run: rolled back)" : ""}` +
        (d ? `; ${d.new_symbols} new, ${d.renamed} renamed, ${d.not_listed} on file not listed this read` : "")
    );
    if (result.status === "conflict") {
      reportStepResult({ problems: [`CONFLICT: ${result.message ?? ""}`] });
      return 1;
    }
    if (!dryRun && !stored) pruneFintualReadings("catalog");
    if (!dryRun && !stored) fs.writeFileSync(stateFile(), JSON.stringify({ last_read_at: read.read_at }, null, 2) + "\n");
    reportStepResult(d && d.new_symbols + d.renamed > 0 ? { inserted: d.new_symbols + d.renamed } : { nothing_to_do: "no symbol new or renamed" });
    return 0;
  } catch (err) {
    reportStepResult({ problems: [`FAILED: ${describeIngestFailure(err)}`] });
    log(`FAILED: ${describeIngestFailure(err)}`);
    return 1;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    noteStepFailure(err);
    reportStepResult({ problems: [message.slice(0, 500)] });
    log(`FAILED: ${message}`);
    process.exitCode = 1;
  });
