/**
 * Read Fintual's dollar wallet cash interest from the site and send it to the server as one
 * `broker.movements` (broker `fintual`); the server books each credit the ledger lacks on
 * Fintual USD. Runs every hourly poll and every night: the credit lands the evening it posts.
 *
 *   npm run import:fintual-wallet              # report only
 *   npm run import:fintual-wallet -- --apply   # write
 *   … -- --stored                              # the newest readings kept, no site asked
 *
 * Then reads the wallet's stated dollar balance and Fintual's peso balance (`trxClCashBalance`) and
 * sends each as its own `broker.balances`, after the credits (and, in the polls, after the broker mail
 * imports): the server holds each to its cash ledger (Fintual USD, Fintual CLP) and notifies a
 * difference that stood for two reads (brokerBalances.ts). A difference does not fail the step; it is
 * printed and, once it stands, an open notification. A peso balance that cannot be read fails the
 * step but leaves the dollar balance sent; the peso figure never asks for the dollar list.
 *
 * Then reads the shares Fintual states per symbol (`stocksPositionsV2`) and sends them as
 * `broker.holdings`: the server holds each to the app's units of that stock traded against Fintual
 * USD and notifies a difference that stood for two reads (brokerHoldings.ts).
 *
 * When the balance or a symbol's shares differ and no list was compared for that difference yet
 * (`list_compared` false: a new difference, or one whose list a pending order postponed), the
 * wallet's whole dollar list is read and sent too (`broker.movements` with `wallet_balance`): the
 * server pairs every movement with the ledger, books what the mails missed and reports paired trades
 * booked with other shares (fintualWalletListApply.ts); what it cannot book is printed and listed as
 * step notices. With `--holdings` the list carries the shares Fintual states, so the server may book a
 * symbol's trades the cash gate holds back once its units prove them (off in the runs until the shares
 * check has run notify-only for a while: docs/invariant-checks-plan.md §1.6 item 3). After a write the balance and the shares are read and sent again, so a fixed
 * difference resolves in the same run.
 *
 * The list is also read while a trade mail waits for the ticker of its company name and the server wants it
 * (`brokers/mailsWaiting.ts`), whatever agrees or is pending: its executed trades go as `broker.listed_trades`
 * (`brokerListedTrades.ts` on the server), and the runner sends the mails again (`listed_trades_sent`).
 *
 * Exit status: non-zero when Fintual's answer cannot be read (an expired cookie, a changed shape),
 * the server is unreachable, or the ledger disagrees with a credit.
 */
import {
  brokerBalancesKind,
  brokerHoldingsKind,
  brokerListedTradesKind,
  brokerMovementsKind,
  type BrokerBalancesApplyDetails,
  type BrokerHoldingsApplyDetails,
  type BrokerMovementsApplyDetails,
} from "nw-tracker-contracts";
import { noteStepFailure } from "../stepFailure.js";
import { reportStepResult } from "../stepResult.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { fintualWalletListCents } from "nw-tracker-contracts";
import { listedTradesWanted, recordListedTradesWanted } from "../brokers/mailsWaiting.js";
import {
  balanceEnvelope,
  cashInterestsEnvelope,
  holdingsEnvelope,
  listedTradesEnvelope,
  pruneFintualReadings,
  readCashInterests,
  readPesoBalance,
  readPositions,
  readWalletBalance,
  readWalletList,
  walletListEnvelope,
} from "./readings.js";
import { walletListUse } from "./walletReconcileDecision.js";

const apply = process.argv.includes("--apply");
/** Read and compare the whole list even when the balance agrees (a check by hand; report only without `--apply`). */
const forceReconcile = process.argv.includes("--reconcile");
/** Send the shares Fintual states with the wallet list (the server's shares gate); off unless asked. */
const sendHoldingsWithList = process.argv.includes("--holdings");
/** Every read is the newest file kept of its kind; one never kept is left out. */
const from = { stored: process.argv.includes("--stored") };

const notKept = (what: string): void => console.log(`${what}: no reading is kept`);
let anySent = false;

/** The server took the newest reading of a kind (or judged it, on a report-only run, which drops no file). */
function sent(kind: Parameters<typeof pruneFintualReadings>[0]): void {
  anySent = true;
  if (apply && !from.stored) pruneFintualReadings(kind);
}

/** Print and report a read of Fintual's that failed. */
function notRead(what: string, err: unknown): void {
  const line = `${what} NOT read — ${err instanceof Error ? err.message : String(err)}`;
  console.log(line);
  reportStepResult({ problems: [line] });
  noteStepFailure(err);
}

/** Read and send the cash interest credits; the server's problems, or null when they could not be read or sent. */
async function sendCashInterests(): Promise<string[] | null> {
  let read;
  try {
    read = await readCashInterests(from);
  } catch (err) {
    notRead("Fintual wallet", err);
    return null;
  }
  if (read === null) {
    notKept("Fintual wallet");
    return [];
  }
  let details: BrokerMovementsApplyDetails;
  try {
    const { payload, source } = cashInterestsEnvelope(read);
    const result = await ingestClient().send(brokerMovementsKind, payload, source, { dryRun: !apply });
    details = result.details as BrokerMovementsApplyDetails;
  } catch (err) {
    console.log(`FAILED — ${describeIngestFailure(err)}`);
    return null;
  }
  sent("cash-interests");
  console.log(`Fintual wallet: ${read.value.length} cash interest credit(s)`);
  for (const m of details.movements) {
    console.log(`  ${m.occurred_on}  interest ${m.amount.toFixed(2).padStart(8)} usd  [${m.state}]${m.detail ? ` ${m.detail}` : ""}`);
  }
  if (apply) reportStepResult({ inserted: details.inserted });
  console.log(apply ? `  → ${details.inserted} inserted, ${details.duplicates} already present` : "Report only — nothing written.");
  for (const p of details.problems) console.log(`  PROBLEM: ${p}`);
  return details.problems;
}

async function main(): Promise<number> {
  const problems = await sendCashInterests();
  if (problems === null) return 1;
  const cash = await sendWalletBalance();
  if (cash == null) return 1;
  // A shares read that fails fails the step, but never holds back the cash reconcile.
  const holdings = await sendHoldings();
  let failed = holdings == null || cash.pesoFailed;
  // A difference reads the list until one list was compared for it (a difference that stands was
  // already reconciled and reported by the run that compared it). The list is the dollar wallet's,
  // and only dollar verdicts are in `cash.verdicts`: a peso difference never asks for it.
  const { read, compare } = walletListUse({ verdicts: [...cash.verdicts, ...(holdings ?? [])], force: forceReconcile, stored: from.stored, tradesWanted: listedTradesWanted() });
  if (read) {
    const list = await readAndSendWalletList(compare);
    if (list.failed) failed = true;
    if (list.written > 0) {
      const again = await sendWalletBalance();
      if (again == null || again.pesoFailed) failed = true;
      if ((await sendHoldings()) == null) failed = true;
    }
  }
  if (!anySent && !failed) reportStepResult({ nothing_to_do: "no reading is kept" });
  return problems.length > 0 || failed ? 1 : 0;
}

type WalletListRead = NonNullable<Awaited<ReturnType<typeof readWalletList>>>;

/** Send the list's executed trades: which ticker each is, for the trade mails that print a company name; false when they could not be sent. */
async function sendListedTrades(read: WalletListRead): Promise<boolean> {
  try {
    const { payload, source } = listedTradesEnvelope(read);
    await ingestClient().send(brokerListedTradesKind, payload, source, { dryRun: !apply });
  } catch (err) {
    console.log(`Fintual listed trades NOT sent — ${describeIngestFailure(err)}`);
    return false;
  }
  sent("wallet-list");
  console.log(`Fintual wallet list: ${read.value.trades.length} executed trade(s)`);
  if (apply && listedTradesWanted()) {
    // Before the mails go again, which say whether it is still wanted: with no import of them, no poll reads the list for ever.
    recordListedTradesWanted(false);
    reportStepResult({ listed_trades_sent: true });
  }
  return true;
}

/**
 * Read the wallet's whole list, send its trades and, with `compare`, hold the ledger to it. Neither send holds back the
 * other. `written`: the movements written or restated.
 */
async function readAndSendWalletList(compare: boolean): Promise<{ written: number; failed: boolean }> {
  let read;
  try {
    // With --holdings the shares Fintual states ride along, so the server may book a symbol's trades the
    // cash gate holds back once its units come out equal to them; a failed read sends the list without them.
    read = await readWalletList(from, sendHoldingsWithList, (err) =>
      console.log(`Fintual shares NOT read for the wallet list (sent without them) — ${err instanceof Error ? err.message : String(err)}`)
    );
  } catch (err) {
    notRead("Fintual wallet list", err);
    return { written: 0, failed: true };
  }
  if (read === null) {
    notKept("Fintual wallet list");
    return { written: 0, failed: false };
  }
  const tradesSent = await sendListedTrades(read);
  const written = compare ? await compareWalletList(read) : 0;
  return { written: written ?? 0, failed: !tradesSent || written === null };
}

/** Send the list with the balance it adds up to; the movements written or restated, or null when it did not add up or could not be sent. */
async function compareWalletList(read: WalletListRead): Promise<number | null> {
  const list = read.value.compare;
  if ("failed" in list) {
    notRead("Fintual wallet list", list.failed);
    return null;
  }
  if ("pending" in list) {
    console.log(`Fintual wallet list: ${list.pending} is pending at Fintual — the list is compared on a later run`);
    return 0;
  }
  const { movements, balance } = list;
  const listCents = fintualWalletListCents(movements);
  if (listCents !== Math.round(balance.cash * 100)) {
    console.log(
      `Fintual wallet list NOT sent — its ${movements.length} movements add up to USD ${(listCents / 100).toFixed(2)}, ` +
        `the wallet states USD ${balance.cash.toFixed(2)} (a movement moved meanwhile, or a list the app does not read)`
    );
    return null;
  }
  let details: BrokerMovementsApplyDetails;
  try {
    const { payload, source } = walletListEnvelope(list, read.read_at);
    const result = await ingestClient().send(brokerMovementsKind, payload, source, { dryRun: !apply });
    details = result.details as BrokerMovementsApplyDetails;
  } catch (err) {
    console.log(`Fintual wallet list NOT sent — ${describeIngestFailure(err)}`);
    return null;
  }
  console.log(`Fintual wallet list: ${movements.length} movement(s), adding up to the stated balance`);
  for (const m of details.movements) {
    if (m.state === "duplicate" && apply && !forceReconcile) continue;
    console.log(`  ${m.occurred_on}  ${m.kind.padEnd(10)} ${m.amount.toFixed(2).padStart(10)} usd  [${m.state}]${m.detail ? ` ${m.detail}` : ""}`);
  }
  console.log(`  → ${details.duplicates} on file, ${apply ? `${details.inserted} written` : `${details.inserted} would be written (report only)`}`);
  for (const p of details.problems) console.log(`  PROBLEM: ${p}`);
  if (apply) reportStepResult({ notices: details.problems.map((p) => `Fintual wallet: ${p}`) });
  return apply ? details.inserted + details.movements.filter((m) => m.state === "restated").length : 0;
}

/**
 * Read and send the stated dollar balance, then the peso balance in an envelope of its own (so a peso
 * read or apply that fails never holds back the dollar check); the dollar verdicts and whether the
 * peso side failed, or null when the dollar balance could not be read or sent.
 */
async function sendWalletBalance(): Promise<{ verdicts: BrokerBalancesApplyDetails["verdicts"]; pesoFailed: boolean } | null> {
  let balance;
  try {
    balance = await readWalletBalance(from);
  } catch (err) {
    notRead("Fintual wallet balance", err);
    return null;
  }
  const verdicts = await sendBalances(balance, "wallet-balance", "Fintual wallet balance");
  if (verdicts == null) return null;
  let pesos;
  try {
    pesos = await readPesoBalance(from);
  } catch (err) {
    notRead("Fintual peso balance", err);
    return { verdicts, pesoFailed: true };
  }
  const pesoVerdicts = await sendBalances(pesos, "peso-balance", "Fintual peso balance");
  return { verdicts, pesoFailed: pesoVerdicts == null };
}

/** Send one `broker.balances` envelope; its verdicts, printed (none for a reading never kept), or null when it could not be sent. */
async function sendBalances(
  read: Awaited<ReturnType<typeof readWalletBalance>>,
  kind: "wallet-balance" | "peso-balance",
  what: string
): Promise<BrokerBalancesApplyDetails["verdicts"] | null> {
  if (read === null) {
    notKept(what);
    return [];
  }
  let details: BrokerBalancesApplyDetails;
  try {
    const { payload, source } = balanceEnvelope(read, `fintual-${kind}`);
    const result = await ingestClient().send(brokerBalancesKind, payload, source, { dryRun: !apply });
    details = result.details as BrokerBalancesApplyDetails;
  } catch (err) {
    console.log(`${what} NOT sent — ${describeIngestFailure(err)}`);
    return null;
  }
  sent(kind);
  for (const v of details.verdicts) console.log(`  ${v.line}`);
  return details.verdicts;
}

/** Read and send the shares Fintual states per symbol; their verdicts, or null when they could not be read or sent. */
async function sendHoldings(): Promise<BrokerHoldingsApplyDetails["verdicts"] | null> {
  let read;
  try {
    read = await readPositions(from);
  } catch (err) {
    notRead("Fintual shares", err);
    return null;
  }
  if (read === null) {
    notKept("Fintual shares");
    return [];
  }
  let details: BrokerHoldingsApplyDetails;
  try {
    const { payload, source } = holdingsEnvelope(read);
    const result = await ingestClient().send(brokerHoldingsKind, payload, source, { dryRun: !apply });
    details = result.details as BrokerHoldingsApplyDetails;
  } catch (err) {
    console.log(`Fintual shares NOT sent — ${describeIngestFailure(err)}`);
    return null;
  }
  sent("positions");
  for (const v of details.verdicts) console.log(`  ${v.line}`);
  return details.verdicts;
}

process.exitCode = await main();
