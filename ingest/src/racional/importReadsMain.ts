/**
 * Send the Racional reads `fetch:racional` staged to the server, one `broker.movements` each,
 * oldest first.
 *
 *   npm run import:racional-movements -w nw-tracker-ingest              # report only
 *   npm run import:racional-movements -w nw-tracker-ingest -- --apply   # write
 *
 * With --apply: a read whose list the server applied (no row it had to write and could not)
 * moves the crawl cursor to its first row, so the next crawl stops there; a read applied with
 * nothing left to fix moves, with the crawl's other files, to `imported/`. Anything else stays
 * staged and is sent again next run — one read never blocks the ones after it.
 *
 * A row whose account is not on file and could not be created is held by the server, which writes the others:
 * the read stays staged, the step passes, and `ingest-notice:racional-held:racional` stands until it books.
 *
 * A corporate event waits the same way until its split is on the ledger; past the limit it fails the step (`waitingSince.ts`).
 *
 * Then the newest staged cash and shares read (`holdings-<stamp>.json`, `holdingsRead.ts`) is sent as
 * `broker.balances` and `broker.holdings` broker `racional`, after the movements so the ledger is as
 * current as the mails and the crawl make it; the server holds the cash to Racional USD and each
 * symbol to its units traded against it, and notifies a difference that stood for two reads. Older
 * staged reads are superseded (moved to `imported/` unsent).
 *
 * Then the newest staged catalog (`catalog-<stamp>.json`, `catalog.ts`) is sent as `broker.catalog`
 * broker `racional`; once applied it is archived with any older one and the next read is due 28 days
 * later (`.racional-catalog-state.json`). A difference never fails the step.
 *
 * A row that does not decode, or whose detail was not read, sets aside its day and nothing else: the read stays staged, the
 * cursor does not move past it, and `ingest-notice:racional-unread:racional` stands until a later crawl lists it whole (the
 * crawl asks for its day again, also below the cursor) or the ledger holds it by another way.
 *
 * Exit status: non-zero when a list cannot be decoded (a changed API shape) or
 * the server reports a problem (a ledger disagreement) — data errors that must reach the run's notification.
 */
import path from "node:path";
import {
  brokerBalancesKind,
  brokerCatalogKind,
  brokerHoldingsKind,
  brokerMovementsKind,
  type BrokerBalancesApplyDetails,
  type BrokerCatalogApplyDetails,
  type BrokerCatalogPayload,
  type BrokerHoldingsApplyDetails,
  type BrokerMovementsApplyDetails,
} from "nw-tracker-contracts";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { advanceRacionalCrawlCursor, readRacionalCrawlCursor } from "./crawlCursor.js";
import {
  archiveRacionalHoldings,
  archiveRacionalRead,
  decodeStagedRacionalHoldings,
  decodeStagedRacionalReads,
  listRacionalReadsAppliedAfter,
  listStagedRacionalHoldings,
  listStagedRacionalReads,
  type StagedRacionalHoldings,
} from "./stagedReads.js";
import type { RacionalHoldingsRead } from "./holdingsRead.js";
import { heldRowsNotices, setAsideNotices, type SetAsideRow } from "./heldRows.js";
import { resolveCfraserDir } from "../paths.js";
import { settleWaiting } from "../waitingSince.js";
import { reportKeyedNotices, reportStepResult } from "../stepResult.js";
import {
  archiveRacionalCatalog,
  decodeStagedRacionalCatalog,
  listStagedRacionalCatalogs,
  writeRacionalCatalogState,
  type StagedRacionalCatalog,
} from "./catalog.js";

const apply = process.argv.includes("--apply");

async function main(): Promise<number> {
  const reads = listStagedRacionalReads();
  const holdingsReads = listStagedRacionalHoldings();
  const catalogs = listStagedRacionalCatalogs();
  if (reads.length === 0 && holdingsReads.length === 0 && catalogs.length === 0) {
    console.log("No staged Racional reads. Run: npm run fetch:racional -w nw-tracker-ingest");
    reportStepResult({ nothing_to_do: "no staged reads" });
    return 0;
  }
  // Decoded before the movements are sent: a clean movements read archives every file of its
  // crawl, the holdings file included.
  const holdings = decodeNewestHoldings(holdingsReads);
  const catalog = decodeNewestCatalog(catalogs);
  const movementsExit = await sendMovementReads(reads);
  const holdingsExit = await sendNewestHoldings(holdingsReads, holdings);
  const catalogExit = await sendNewestCatalog(catalogs, catalog);
  return Math.max(movementsExit, holdingsExit, catalogExit);
}

type DecodedCatalog = { read: StagedRacionalCatalog; payload: BrokerCatalogPayload } | { read: StagedRacionalCatalog; error: string } | null;

function decodeNewestCatalog(catalogs: StagedRacionalCatalog[]): DecodedCatalog {
  const newest = catalogs.at(-1);
  if (newest == null) return null;
  try {
    return { read: newest, payload: decodeStagedRacionalCatalog(newest) };
  } catch (err) {
    return { read: newest, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Send the newest staged catalog; older ones are superseded. 1 when it cannot be read or sent. */
async function sendNewestCatalog(catalogs: StagedRacionalCatalog[], decoded: DecodedCatalog): Promise<number> {
  if (decoded == null) return 0;
  const newest = decoded.read;
  if ("error" in decoded) {
    console.log(`\nRacional catalog ${newest.stamp}: NOT sent — ${decoded.error}`);
    return 1;
  }
  const payload = decoded.payload;
  try {
    const result = await ingestClient().send(
      brokerCatalogKind,
      payload,
      { channel: "web_session", ref: `racional-catalog|${payload.read_at}`, fetched_at: payload.read_at },
      { dryRun: !apply }
    );
    const d = result.details as BrokerCatalogApplyDetails | undefined;
    console.log(
      `\nRacional catalog ${newest.stamp}: ${payload.assets.length} assets, server ${result.status}` +
        (d ? `; ${d.new_symbols} new, ${d.renamed} renamed, ${d.not_listed} on file not listed this read` : "")
    );
    if (result.status === "conflict") return 1;
    if (apply) {
      writeRacionalCatalogState(payload.read_at);
      for (const c of catalogs) archiveRacionalCatalog(c);
    }
    return 0;
  } catch (err) {
    console.log(`\nRacional catalog ${newest.stamp}: NOT sent — ${describeIngestFailure(err)}`);
    return 1;
  }
}

type DecodedHoldings = { read: StagedRacionalHoldings; holdings: RacionalHoldingsRead } | { read: StagedRacionalHoldings; error: string } | null;

function decodeNewestHoldings(holdingsReads: StagedRacionalHoldings[]): DecodedHoldings {
  const newest = holdingsReads.at(-1);
  if (newest == null) return null;
  try {
    return { read: newest, holdings: decodeStagedRacionalHoldings(newest) };
  } catch (err) {
    return { read: newest, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Send the newest staged cash and shares read; older ones are superseded. 1 when it cannot be read or
 * sent (a difference is a verdict, never a failure).
 */
async function sendNewestHoldings(holdingsReads: StagedRacionalHoldings[], decoded: DecodedHoldings): Promise<number> {
  if (decoded == null) return 0;
  const newest = decoded.read;
  if ("error" in decoded) {
    console.log(`\nRacional cash and shares ${newest.stamp}: NOT sent — ${decoded.error}`);
    return 1;
  }
  const read = decoded.holdings;
  const meta = { channel: "web_session" as const, ref: path.basename(newest.file), fetched_at: newest.read_at };
  try {
    const balances = await ingestClient().send(
      brokerBalancesKind,
      brokerBalancesKind.payload.parse({ broker: "racional", read_at: newest.read_at, balances: [read.cash] }),
      meta,
      { dryRun: !apply }
    );
    console.log(`\nRacional cash ${newest.stamp}:`);
    for (const v of (balances.details as BrokerBalancesApplyDetails).verdicts) console.log(`  ${v.line}`);
    const holdings = await ingestClient().send(
      brokerHoldingsKind,
      brokerHoldingsKind.payload.parse({ broker: "racional", read_at: newest.read_at, holdings: read.holdings }),
      meta,
      { dryRun: !apply }
    );
    console.log(`Racional shares ${newest.stamp}:`);
    for (const v of (holdings.details as BrokerHoldingsApplyDetails).verdicts) console.log(`  ${v.line}`);
  } catch (err) {
    console.log(`\nRacional cash and shares ${newest.stamp}: NOT sent — ${describeIngestFailure(err)}`);
    return 1;
  }
  if (apply) {
    for (const r of holdingsReads) archiveRacionalHoldings(r);
    if (holdingsReads.length > 1) console.log(`  → ${holdingsReads.length - 1} older cash and shares read(s) superseded, moved to imported/`);
  }
  return 0;
}

async function sendMovementReads(reads: ReturnType<typeof listStagedRacionalReads>): Promise<number> {
  if (reads.length === 0) return 0;
  const cursor = readRacionalCrawlCursor();
  console.log(cursor ? `Crawl cursor: ${cursor.last_row_key} (from ${cursor.read_file})` : "Crawl cursor: none — the next crawl reads the whole rendered list.");
  const client = ingestClient();
  let failed = 0;
  let cleanThrough: string | null = null;
  let inserted = 0;
  const held: NonNullable<BrokerMovementsApplyDetails["held"]> = [];
  const waiting = new Map<string, string>();
  const setAside: SetAsideRow[] = [];
  const lists = decodeStagedRacionalReads(reads, listRacionalReadsAppliedAfter(reads));
  for (const [i, read] of reads.entries()) {
    const name = path.basename(read.movements_file);
    const decoded = lists[i]!;
    if ("error" in decoded) {
      console.log(`\n${read.stamp}: NOT sent — ${decoded.error}`);
      failed += 1;
      continue;
    }
    const partialDays = [...new Set([...decoded.unread.map((r) => r.occurred_on), ...decoded.answered_days])].sort();
    let details: BrokerMovementsApplyDetails;
    try {
      const payload = brokerMovementsKind.payload.parse({
        broker: "racional",
        read_at: read.read_at,
        movements: decoded.movements,
        ...(partialDays.length > 0 ? { partial_days: partialDays } : {}),
        ...(decoded.unread.length > 0 ? { unread_days: [...new Set(decoded.unread.map((r) => r.occurred_on))].sort() } : {}),
      });
      const result = await client.send(brokerMovementsKind, payload, { channel: "web_session", ref: name, fetched_at: read.read_at }, { dryRun: !apply });
      details = result.details as BrokerMovementsApplyDetails;
    } catch (err) {
      console.log(`\n${read.stamp}: FAILED — ${describeIngestFailure(err)}`);
      return 1;
    }

    console.log(`\n${read.stamp}: ${decoded.movements.length} listed movement(s)`);
    for (const m of details.movements) {
      const units = m.units ? ` · ${m.units} units` : "";
      console.log(`  ${m.occurred_on}  ${m.kind.padEnd(16)} ${String(m.amount).padStart(12)} ${m.currency}  ${m.legs}${units}  [${m.state}]${m.detail ? ` ${m.detail}` : ""}`);
    }
    for (const day of decoded.answered_days) console.log(`  ${day}: left to a later staged read, which lists its rows whole`);
    const rowsAside = [...decoded.unread, ...(details.set_aside ?? [])];
    for (const r of rowsAside) console.log(`  SET ASIDE ${r.occurred_on} «${r.title}»: ${r.reason}; the rest of its day waits with it and the cursor does not move past it`);
    setAside.push(...rowsAside);
    if (apply) inserted += details.inserted;
    if (apply) console.log(`  → ${details.inserted} inserted, ${details.duplicates} already present, ${details.breakdowns_written} dividend breakdown(s) written`);
    for (const a of details.accounts_created ?? []) console.log(`  ${apply ? "created" : "would create"} the account «${a.name}»: the list states it and none was on file`);
    for (const p of details.problems) console.log(`  PROBLEM: ${p}`);
    held.push(...(details.held ?? []));
    for (const w of details.waiting ?? []) waiting.set(`${w.occurred_on} ${w.kind}`, w.reason);
    if (details.problems.length > 0) failed += 1;
    cleanThrough = details.clean_through;

    if (!apply) continue;
    if (!details.movements_blocked && decoded.first_row_key) {
      if (advanceRacionalCrawlCursor({ last_row_key: decoded.first_row_key, read_file: path.basename(read.movements_file) }, new Date().toISOString())) {
        console.log(`  → crawl cursor: ${decoded.first_row_key}`);
      }
    }
    // Nothing of it is left but the days a later read brings.
    const answered = decoded.answered_days.length > 0 && rowsAside.length === 0 && details.problems.length === 0 && !details.held && !details.waiting;
    if (details.clean || answered) console.log(`  → archived ${archiveRacionalRead(read).length} file(s) to imported/`);
  }
  if (apply) {
    reportStepResult({ inserted });
    // Told by a failing step too, which ends none of them: only a run that read every staged list judged them all.
    reportKeyedNotices("racional-held", heldRowsNotices(held));
    reportKeyedNotices("racional-unread", setAsideNotices(setAside));
    if (failed === 0) {
      const overdue = settleWaiting(path.join(resolveCfraserDir(), ".racional-waiting.json"), waiting);
      for (const o of overdue) console.log(`  PROBLEM: ${o}`);
      failed += overdue.length;
    }
  }
  console.log(
    `\n${apply ? "" : "Report only — nothing written. "}Notifications sent before ${cleanThrough ?? "(no clean read yet)"} are answered by a read.`
  );
  return failed > 0 ? 1 : 0;
}

process.exitCode = await main();
