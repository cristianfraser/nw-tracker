/**
 * The Buda history imports: from the site's files (`import:buda-history`), and the send and report that the API's route
 * (`apiImport.ts`) shares. Split from the commands so a test can drive them with a folder and a send of its own.
 */
import fs from "node:fs";
import path from "node:path";
import {
  exchangeAccountHistoryKind,
  ingestNoticeSubject,
  type ExchangeAccountHistoryApplyDetails,
  type ExchangeAccountHistoryPayload,
  type IngestResult,
} from "nw-tracker-contracts";
import { gapNotice, type KeyedNotice } from "../gapNotice.js";
import { resolveCfraserDir } from "../paths.js";
import { describeIngestFailure, ingestClient, ingestWaitingFor } from "../serverApi.js";
import type { StepResult } from "../stepResult.js";
import { budaHistoryPayload, readHistoryCsv, readTradeDetails } from "./history.js";

export const BUDA_DIR = "buda";
export const BUDA_HISTORY_FILE = "buda-history.csv";
export const BUDA_TRADE_DETAILS_FILE = /^buda-trade-details-.*\.json$/;
const SUBJECT = ingestNoticeSubject("buda");
const BUDA_FETCH_COMMAND = "npm run fetch:buda -w nw-tracker-ingest";
/** Of the API's route, whose first applied send judges it over. */
const FIRST_APPLY_NOTICE: KeyedNotice = {
  subject: "api-buda-first-apply",
  text:
    "A Buda API key is stored, and this installation already holds Buda movements from another source: the nightly run writes nothing until you apply it once. " +
    `Read what it would add with ${BUDA_FETCH_COMMAND}, then run ${BUDA_FETCH_COMMAND} -- --apply.`,
  facts: ["the first apply"],
};

export type Send = (payload: ExchangeAccountHistoryPayload, dryRun: boolean) => Promise<IngestResult>;
const sendAs = (channel: "file" | "api", ref: string): Send => (payload, dryRun) => ingestClient().send(exchangeAccountHistoryKind, payload, { channel, ref }, { dryRun });
/** `refAt`: the moment of the read, a reference of its own. */
export const sendApiHistory = (refAt: Date): Send => sendAs("api", `buda-api|${refAt.toISOString()}`);

export type BudaImport = {
  exitCode: 0 | 1;
  result: StepResult;
  /** The standing notice of what the history leaves open (none: nothing is); null when this run did not judge it. */
  notices: KeyedNotice[] | null;
  /** What the server did with a history it read. */
  details?: ExchangeAccountHistoryApplyDetails;
};

export async function importBudaHistory(o: { apply: boolean; dir?: string; send?: Send; print?: (line: string) => void }): Promise<BudaImport> {
  const dir = o.dir ?? path.join(resolveCfraserDir(), BUDA_DIR);
  const out = o.print ?? ((line: string) => console.log(line));
  const failed = (problem: string): BudaImport => {
    out(`FAILED — ${problem}`);
    return { exitCode: 1, result: { problems: [problem] }, notices: null };
  };
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  const detailNames = names.filter((n) => BUDA_TRADE_DETAILS_FILE.test(n));
  if (!names.includes(BUDA_HISTORY_FILE)) {
    if (detailNames.length > 0) return failed(`${detailNames.join(", ")}: trade details without ${BUDA_HISTORY_FILE}`);
    out(`No ${BUDA_HISTORY_FILE} under ${dir}.`);
    return { exitCode: 0, result: { nothing_to_do: "no Buda history on file" }, notices: null };
  }
  let files: BudaFiles | null;
  try {
    files = readBudaFiles(dir);
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  if (files === null) throw new Error(`${BUDA_HISTORY_FILE} is gone from ${dir}`);
  out(`${BUDA_HISTORY_FILE}: ${files.executed} executed event(s), ${files.rejected} rejected and left out; ${detailNames.length} file(s) of trade details.`);
  return sendBudaHistory(files.payload, { apply: o.apply, send: o.send ?? sendAs("file", BUDA_HISTORY_FILE), print: out, noticesOf: (d) => gapNotices(d.gaps) });
}

type BudaFiles = { payload: ExchangeAccountHistoryPayload; executed: number; rejected: number };

/** The history the files state, or null without them. */
export function readBudaFiles(dir: string = path.join(resolveCfraserDir(), BUDA_DIR)): BudaFiles | null {
  if (!fs.existsSync(path.join(dir, BUDA_HISTORY_FILE))) return null;
  const read = (name: string) => fs.readFileSync(path.join(dir, name), "utf8");
  const { rows, rejected } = readHistoryCsv(read(BUDA_HISTORY_FILE));
  const details = fs.readdirSync(dir).sort().filter((n) => BUDA_TRADE_DETAILS_FILE.test(n)).map((name) => ({ name, text: read(name) }));
  return { payload: budaHistoryPayload(rows, readTradeDetails(details)), executed: rows.length, rejected };
}

type Gaps = ExchangeAccountHistoryApplyDetails["gaps"];

/** Sends a history, whichever route read it, and says what the server did with it. */
export async function sendBudaHistory(payload: ExchangeAccountHistoryPayload, o: { apply: boolean; send: Send; print: (line: string) => void; noticesOf: (details: ExchangeAccountHistoryApplyDetails) => KeyedNotice[] }): Promise<BudaImport> {
  const out = o.print;
  let d: ExchangeAccountHistoryApplyDetails;
  try {
    d = (await o.send(payload, !o.apply)).details as ExchangeAccountHistoryApplyDetails;
  } catch (err) {
    const waitingFor = ingestWaitingFor(err);
    if (waitingFor == null) {
      const problem = describeIngestFailure(err);
      out(`FAILED — ${problem}`);
      return { exitCode: 1, result: { problems: [problem] }, notices: null };
    }
    // Not a failure: every run sends the whole history again.
    out(`WAITING — ${waitingFor}. The history is sent again by the next daily run.`);
    return { exitCode: 0, result: { nothing_to_do: `waiting for: ${waitingFor}` }, notices: null };
  }
  if (d.waiting_for_first_apply) {
    out("WAITING — nothing was read nor written: this installation holds Buda movements from another source.");
    out(`Read what this route would add with ${BUDA_FETCH_COMMAND}, then apply it once with ${BUDA_FETCH_COMMAND} -- --apply. The nightly run goes on by itself after that.`);
    return { exitCode: 0, result: { nothing_to_do: "waiting for you to apply Buda's API history once" }, notices: [FIRST_APPLY_NOTICE] };
  }
  if (d.accounts_created.length > 0) out(`Account(s) created: ${d.accounts_created.join(", ")}`);
  let written = 0;
  for (const [account, kinds] of Object.entries(d.written)) {
    out(`  ${account}: ${Object.entries(kinds).map(([kind, n]) => `${n} ${kind}`).join(", ")}`);
    written += Object.values(kinds).reduce((a, b) => a + b, 0);
  }
  out(`${written} movement(s) ${o.apply ? "written" : "to write"}; ${d.on_file} event(s) on file already.`);
  if (!o.apply) {
    for (const e of d.new_events) out(`  to write: ${e.day} ${UNCLEAR_WORDS[e.type]} ${e.amount} ${e.asset.toUpperCase()}`);
    for (const f of d.fees_added) out(`  to write: the network fee of ${f.fee} of the ${f.units} ${f.coin.toUpperCase()} sent on ${f.day}`);
  }
  if (d.differing.length > 0) {
    out(`${d.differing.length} event(s) on file differ from the history and were left as they are:`);
    for (const t of d.differing) out(`  ${t.day} ${t.trade_id ?? "send"}: on file ${t.on_file}; the history says ${t.stated}`);
  }
  const [left] = gapNotices(d.gaps);
  if (left) {
    out(`Left open, ${d.gaps.unclear.length} of them not written because a row on file may be it:`);
    for (const item of left.facts ?? [left.text]) out(`  ${item}`);
  }
  out(o.apply ? "Written." : "Report only — nothing written. Re-run with --apply.");
  return {
    exitCode: 0,
    result: { inserted: o.apply ? written : 0, ...(d.differing.length > 0 ? { logged: [`${d.differing.length} Buda event(s) on file differ from the exchange's history`] } : {}) },
    notices: o.noticesOf(d),
    details: d,
  };
}

const UNCLEAR_WORDS = { cash_deposit: "deposited", cash_withdrawal: "withdrew", coin_send: "sent", coin_receive: "received", trade: "traded" } as const;

/** One notice of everything the history leaves open, or none. */
export function gapNotices(gaps: Gaps, subject: string = SUBJECT, held: readonly string[] = []): KeyedNotice[] {
  const unclear = gaps.unclear.map((g) => `not written, a row on file may be it: ${g.day} ${UNCLEAR_WORDS[g.type]} ${g.amount} ${g.asset.toUpperCase()}`);
  const items = [
    ...gaps.sends_without_fee.map((g) => `${g.day} sent ${g.units} ${g.coin.toUpperCase()}`),
    ...gaps.receives_without_cost.map((g) => `${g.day} received ${g.units} ${g.coin.toUpperCase()}`),
    ...unclear,
    ...gaps.fees_unsettled.map((g) => `${g.day} sent ${g.units} ${g.coin.toUpperCase()}, network fee ${g.fee} not on file`),
    ...held,
  ];
  // Two equal ones of a day are two.
  const times = new Map<string, number>();
  for (const item of items) times.set(item, (times.get(item) ?? 0) + 1);
  return gapNotice(
    subject,
    `Buda's history leaves ${items.length} move(s) open. A send does not state its network fee, so the balance is over ` +
      `by it: enter the fee on the coin's account, on the day of the send. A coin received does not state what it cost or whether it is one sent before, so it is left out of every gain.` +
      (unclear.length > 0 ? ` A move that a row on file may already be is not written: if it is that row, give it the day and amount below; if it is not, enter the move by hand.` : "") +
      (gaps.fees_unsettled.length > 0 ? " A network fee the exchange states is not added beside a send you entered: enter it on the day of the send, unless it is on file in another form." : "") +
      (held.length > 0 ? " An event the app cannot read is not written, and may be on file already: look for it around its day, and enter it by hand only if it is missing and moved money." : "") +
      " Open:",
    [...times].map(([item, n]) => (n > 1 ? `${item} (${n} times)` : item))
  );
}

export { SUBJECT as BUDA_GAP_SUBJECT };
