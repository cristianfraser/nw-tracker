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

export type Send = (payload: ExchangeAccountHistoryPayload, dryRun: boolean) => Promise<IngestResult>;
const sendAs = (channel: "file" | "api", ref: string): Send => (payload, dryRun) => ingestClient().send(exchangeAccountHistoryKind, payload, { channel, ref }, { dryRun });
/** `refAt`: the moment of the read, a reference of its own. */
export const sendApiHistory = (refAt: Date): Send => sendAs("api", `buda-api|${refAt.toISOString()}`);

export type BudaImport = {
  exitCode: 0 | 1;
  result: StepResult;
  /** The standing notice of what the history leaves open (none: nothing is); null when this run did not judge it. */
  notices: KeyedNotice[] | null;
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
  return sendBudaHistory(files.payload, { apply: o.apply, send: o.send ?? sendAs("file", BUDA_HISTORY_FILE), print: out, noticesOf: gapNotices });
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
export async function sendBudaHistory(payload: ExchangeAccountHistoryPayload, o: { apply: boolean; send: Send; print: (line: string) => void; noticesOf: (gaps: Gaps) => KeyedNotice[] }): Promise<BudaImport> {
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
  if (d.accounts_created.length > 0) out(`Account(s) created: ${d.accounts_created.join(", ")}`);
  let written = 0;
  for (const [account, kinds] of Object.entries(d.written)) {
    out(`  ${account}: ${Object.entries(kinds).map(([kind, n]) => `${n} ${kind}`).join(", ")}`);
    written += Object.values(kinds).reduce((a, b) => a + b, 0);
  }
  out(`${written} movement(s) ${o.apply ? "written" : "to write"}; ${d.on_file} event(s) on file already.`);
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
    notices: o.noticesOf(d.gaps),
  };
}

const UNCLEAR_WORDS = { cash_deposit: "deposited", cash_withdrawal: "withdrew", coin_send: "sent", coin_receive: "received", trade: "traded" } as const;

/** One notice of everything the history leaves open, or none. */
export function gapNotices(gaps: Gaps, subject: string = SUBJECT): KeyedNotice[] {
  const unclear = gaps.unclear.map((g) => `not written, a row on file may be it: ${g.day} ${UNCLEAR_WORDS[g.type]} ${g.amount} ${g.asset.toUpperCase()}`);
  const items = [
    ...gaps.sends_without_fee.map((g) => `${g.day} sent ${g.units} ${g.coin.toUpperCase()}`),
    ...gaps.receives_without_cost.map((g) => `${g.day} received ${g.units} ${g.coin.toUpperCase()}`),
    ...unclear,
  ];
  // Two equal ones of a day are two.
  const times = new Map<string, number>();
  for (const item of items) times.set(item, (times.get(item) ?? 0) + 1);
  return gapNotice(
    subject,
    `Buda's history leaves ${items.length} move(s) open. A send does not state its network fee, so the balance is over ` +
      `by it: enter the fee on the coin's account, on the day of the send. A coin received does not state what it cost or whether it is one sent before, so it is left out of every gain.` +
      (unclear.length > 0 ? ` A move that a row on file may already be is not written: if it is that row, give it the day and amount below; if it is not, enter the move by hand.` : "") +
      " Open:",
    [...times].map(([item, n]) => (n > 1 ? `${item} (${n} times)` : item))
  );
}

export { SUBJECT as BUDA_GAP_SUBJECT };
