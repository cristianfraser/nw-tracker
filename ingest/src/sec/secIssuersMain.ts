/**
 * Read who issues each US-listed security from the SEC's EDGAR (`edgar.ts`) and send it as one
 * `security.issuers` (docs/broker-catalogs-plan.md C1): the two ticker files, and the submissions
 * record of every registrant the exchange file names, each fetched again after
 * {@link REFETCH_AFTER_DAYS} days.
 *
 *   npm run fetch:sec-issuers -w nw-tracker-ingest       # nightly; reads at most once in READ_EVERY_DAYS
 *   … -- --force                                         # read now
 *   … -- --dry-run                                       # read, then the server applies and rolls back
 *   … -- --force --limit=10000                           # a first read by hand: every record in one run (~20 min)
 *
 * At most {@link FETCHES_PER_RUN} records a run, {@link PACE_MS} apart (the SEC's limit is 10 a
 * second): a run that leaves records to fetch sends what it has and is due again the next night.
 * Records are kept in `cfraser/sec-issuers/issuers/<cik>.json` (the facts only), so a later run
 * fetches only new or stale ones. With no contact to give the SEC (`secContact`) nothing is read, and the
 * `sec-contact-missing` notice stands until there is one.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { securityIssuersKind, type SecurityIssuersApplyDetails } from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { log } from "../log.js";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "../paths.js";
import { loadRootDotenv } from "../rootDotenv.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportKeyedNotices, reportStepResult } from "../stepResult.js";
import {
  exchangeTickerCiks,
  issuerFactsFromSubmissions,
  mergeSecTickerFiles,
  secContact,
  secContactNotices,
  SEC_TICKERS_EXCHANGE_URL,
  SEC_TICKERS_MF_URL,
  secGet,
  secSubmissionsUrl,
  type SecIssuerFacts,
} from "./edgar.js";

loadRootDotenv();

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const force = args.includes("--force");

const READ_EVERY_DAYS = 28;
const REFETCH_AFTER_DAYS = 180;
// ~280 ms a record with the pace and the round trip: about 9 minutes, inside the default step bound (15).
const FETCHES_PER_RUN = 2000;
const limitArg = args.find((a) => a.startsWith("--limit="));
const fetchesPerRun = limitArg ? Number(limitArg.slice("--limit=".length)) : FETCHES_PER_RUN;
if (!Number.isInteger(fetchesPerRun) || fetchesPerRun < 1) throw new Error(`--limit must be a positive whole number, not ${limitArg ?? ""}`);
const PACE_MS = 130;
const DAY_MS = 86_400_000;

const rootDir = (): string => path.join(resolveCfraserDir(), "sec-issuers");
const issuersDir = (): string => path.join(rootDir(), "issuers");
const stateFile = (): string => path.join(resolveCfraserDir(), ".sec-issuers-state.json");

const stateSchema = z.object({ last_complete_read_at: z.string().nullable() });
const cachedIssuerSchema = z.object({
  cik: z.number().int().positive(),
  name: z.string(),
  entity_type: z.string().nullable(),
  sic_description: z.string().nullable(),
  incorporation_code: z.string().nullable(),
  incorporation_description: z.string().nullable(),
  business_location: z.string().nullable(),
  foreign_forms: z.boolean(),
  fetched_at: z.string(),
});

function readState(): { last_complete_read_at: string | null } {
  if (!fs.existsSync(stateFile())) return { last_complete_read_at: null };
  return parseJsonWith(stateSchema, fs.readFileSync(stateFile(), "utf8"), ".sec-issuers-state.json");
}

function readCachedIssuer(cik: number): SecIssuerFacts | null {
  const file = path.join(issuersDir(), `${cik}.json`);
  if (!fs.existsSync(file)) return null;
  return parseJsonWith(cachedIssuerSchema, fs.readFileSync(file, "utf8"), file);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchWithRetry(url: string, ua: string): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await secGet(url, ua);
    } catch (err) {
      if (attempt >= 3) throw err;
      log(`SEC: ${err instanceof Error ? err.message : String(err)} — trying again`);
      await sleep(2000 * attempt);
    }
  }
}

async function main(): Promise<number> {
  const now = new Date();
  const contact = secContact();
  // Judged before anything else, so an e-mail given ends the notice even on a night with nothing to read.
  if (!dryRun) reportKeyedNotices("sec-contact-missing", secContactNotices(contact));
  if (contact.userAgent === null) {
    reportStepResult({ nothing_to_do: contact.why === "declined" ? "no e-mail is given to the SEC (npm run setup)" : "no contact e-mail for the SEC is set (npm run setup)" });
    return 0;
  }
  const ua = contact.userAgent;
  const state = readState();
  if (
    !force &&
    state.last_complete_read_at != null &&
    now.getTime() - new Date(state.last_complete_read_at).getTime() < READ_EVERY_DAYS * DAY_MS
  ) {
    reportStepResult({ nothing_to_do: `read less than ${READ_EVERY_DAYS} days ago` });
    return 0;
  }
  ensureDir(issuersDir());
  const exchangeText = await fetchWithRetry(SEC_TICKERS_EXCHANGE_URL, ua);
  await sleep(PACE_MS);
  const mfText = await fetchWithRetry(SEC_TICKERS_MF_URL, ua);
  const tickers = mergeSecTickerFiles(exchangeText, mfText);
  const ciks = exchangeTickerCiks(tickers);

  const issuers: SecIssuerFacts[] = [];
  const due: number[] = [];
  for (const cik of ciks) {
    const cached = readCachedIssuer(cik);
    if (cached) issuers.push(cached);
    if (!cached || now.getTime() - new Date(cached.fetched_at).getTime() > REFETCH_AFTER_DAYS * DAY_MS) due.push(cik);
  }
  const fetchNow = due.slice(0, fetchesPerRun);
  const failed: string[] = [];
  let fetched = 0;
  for (const cik of fetchNow) {
    await sleep(PACE_MS);
    try {
      const facts = issuerFactsFromSubmissions(await fetchWithRetry(secSubmissionsUrl(cik), ua), cik, new Date().toISOString());
      writeFileAtomic(path.join(issuersDir(), `${cik}.json`), JSON.stringify(facts) + "\n");
      const i = issuers.findIndex((x) => x.cik === cik);
      if (i >= 0) issuers[i] = facts;
      else issuers.push(facts);
      fetched += 1;
      if (fetched % 500 === 0) log(`SEC: ${fetched}/${fetchNow.length} records fetched`);
    } catch (err) {
      failed.push(`CIK ${cik}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const left = due.length - fetchNow.length + failed.length;
  log(
    `SEC: ${tickers.length} tickers, ${ciks.length} registrants, ${fetched} records fetched` +
      (failed.length ? `, ${failed.length} failed` : "") +
      (left ? `, ${left} still to fetch` : "")
  );

  const readAt = now.toISOString();
  try {
    const result = await ingestClient().send(
      securityIssuersKind,
      { read_at: readAt, tickers, issuers },
      { channel: "web_session", ref: `sec-issuers|${readAt}`, fetched_at: readAt },
      { dryRun }
    );
    const d = result.details as SecurityIssuersApplyDetails | undefined;
    log(
      `server: ${result.status}${dryRun ? " (dry run: rolled back)" : ""}` +
        (d ? `; ${d.issuers} registrants, ${d.tickers} tickers, ${d.situs_changed} situs changed, ${d.tickers_not_listed} tickers on file not listed` : "")
    );
    if (result.status === "conflict") {
      reportStepResult({ problems: [`CONFLICT: ${result.message ?? ""}`] });
      return 1;
    }
    // Complete only when nothing is left: otherwise the next night fetches the rest.
    if (!dryRun && left === 0) writeFileAtomic(stateFile(), JSON.stringify({ last_complete_read_at: readAt }, null, 2) + "\n");
    if (failed.length) {
      reportStepResult({ problems: failed.slice(0, 20) });
      return 1;
    }
    reportStepResult(fetched > 0 ? { inserted: fetched } : { nothing_to_do: "no registrant record new or stale" });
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
    reportStepResult({ problems: [message.slice(0, 500)] });
    log(`FAILED: ${message}`);
    process.exitCode = 1;
  });
