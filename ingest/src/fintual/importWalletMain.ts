/**
 * Read Fintual's dollar wallet cash interest from the site and send it to the server as one
 * `broker.movements` (broker `fintual`); the server books each credit the ledger lacks on
 * Fintual USD. Runs every hourly poll and every night: the credit lands the evening it posts.
 *
 *   npm run import:fintual-wallet              # report only
 *   npm run import:fintual-wallet -- --apply   # write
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
 * Exit status: non-zero when Fintual's answer cannot be read (an expired cookie, a changed shape),
 * the server is unreachable, or the ledger disagrees with a credit.
 */
import {
  brokerBalancesKind,
  brokerHoldingsKind,
  brokerMovementsKind,
  type BrokerBalance,
  type BrokerBalancesApplyDetails,
  type BrokerHoldingsApplyDetails,
  type BrokerMovementsApplyDetails,
} from "nw-tracker-contracts";
import { noteStepFailure } from "../stepFailure.js";
import { reportStepResult } from "../stepResult.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { fetchFintualPesoBalance, fetchFintualWalletBalance } from "./walletBalance.js";
import { fetchFintualCashInterests } from "./walletInterest.js";
import { decodeFintualWalletMovements, fetchFintualWalletLists, fintualWalletHasPending } from "./walletMovements.js";
import { fintualWalletListCents } from "nw-tracker-contracts";
import { fetchFintualPositions } from "./positions.js";
import { walletListNeeded } from "./walletReconcileDecision.js";

const apply = process.argv.includes("--apply");
/** Read and compare the whole list even when the balance agrees (a check by hand; report only without `--apply`). */
const forceReconcile = process.argv.includes("--reconcile");
/** Send the shares Fintual states with the wallet list (the server's shares gate); off unless asked. */
const sendHoldingsWithList = process.argv.includes("--holdings");

/** Print and report a read of Fintual's that failed. */
function notRead(what: string, err: unknown): void {
  const line = `${what} NOT read — ${err instanceof Error ? err.message : String(err)}`;
  console.log(line);
  reportStepResult({ problems: [line] });
  noteStepFailure(err);
}

async function main(): Promise<number> {
  const readAt = new Date().toISOString();
  let movements;
  try {
    movements = await fetchFintualCashInterests();
  } catch (err) {
    notRead("Fintual wallet", err);
    return 1;
  }
  let details: BrokerMovementsApplyDetails;
  try {
    const payload = brokerMovementsKind.payload.parse({ broker: "fintual", read_at: readAt, movements });
    const result = await ingestClient().send(
      brokerMovementsKind,
      payload,
      { channel: "web_session", ref: `fintual-wallet-${readAt}`, fetched_at: readAt },
      { dryRun: !apply }
    );
    details = result.details as BrokerMovementsApplyDetails;
  } catch (err) {
    console.log(`FAILED — ${describeIngestFailure(err)}`);
    return 1;
  }
  console.log(`Fintual wallet: ${movements.length} cash interest credit(s)`);
  for (const m of details.movements) {
    console.log(`  ${m.occurred_on}  interest ${m.amount.toFixed(2).padStart(8)} usd  [${m.state}]${m.detail ? ` ${m.detail}` : ""}`);
  }
  if (apply) reportStepResult({ inserted: details.inserted });
  console.log(apply ? `  → ${details.inserted} inserted, ${details.duplicates} already present` : "Report only — nothing written.");
  for (const p of details.problems) console.log(`  PROBLEM: ${p}`);
  const cash = await sendWalletBalance();
  if (cash == null) return 1;
  // A shares read that fails fails the step, but never holds back the cash reconcile.
  const holdings = await sendHoldings();
  let failed = holdings == null || cash.pesoFailed;
  // A difference reads the list until one list was compared for it (a difference that stands was
  // already reconciled and reported by the run that compared it). The list is the dollar wallet's,
  // and only dollar verdicts are in `cash.verdicts`: a peso difference never asks for it.
  if (forceReconcile || walletListNeeded([...cash.verdicts, ...(holdings ?? [])])) {
    const written = await reconcileWalletList();
    if (written == null) failed = true;
    else if (written > 0) {
      const again = await sendWalletBalance();
      if (again == null || again.pesoFailed) failed = true;
      if ((await sendHoldings()) == null) failed = true;
    }
  }
  return details.problems.length > 0 || failed ? 1 : 0;
}

/**
 * Read the wallet's whole list and send it with the balance it adds up to; the movements written or restated,
 * or null when the list could not be read, did not add up, or could not be sent.
 */
async function reconcileWalletList(): Promise<number | null> {
  const readAt = new Date().toISOString();
  let movements;
  let balance;
  try {
    const lists = await fetchFintualWalletLists();
    if (fintualWalletHasPending(lists)) {
      console.log("Fintual wallet list: a withdrawal or sale is pending at Fintual — the list is compared on a later run");
      return 0;
    }
    movements = decodeFintualWalletMovements(lists);
    balance = await fetchFintualWalletBalance();
    if ((balance.stated.pending_asset_buys ?? 0) > 0) {
      console.log("Fintual wallet list: a buy is pending at Fintual — the list is compared on a later run");
      return 0;
    }
  } catch (err) {
    notRead("Fintual wallet list", err);
    return null;
  }
  const listCents = fintualWalletListCents(movements);
  if (listCents !== Math.round(balance.cash * 100)) {
    console.log(
      `Fintual wallet list NOT sent — its ${movements.length} movements add up to USD ${(listCents / 100).toFixed(2)}, ` +
        `the wallet states USD ${balance.cash.toFixed(2)} (a movement moved meanwhile, or a list the app does not read)`
    );
    return null;
  }
  // With --holdings the shares Fintual states ride along, so the server may book a symbol's trades the
  // cash gate holds back once its units come out equal to them; a failed read sends the list without them.
  let holdings: { symbol: string; shares: string }[] | undefined;
  if (sendHoldingsWithList) {
    try {
      holdings = (await fetchFintualPositions()).map((p) => ({ symbol: p.symbol, shares: p.shares }));
    } catch (err) {
      console.log(`Fintual shares NOT read for the wallet list (sent without them) — ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  let details: BrokerMovementsApplyDetails;
  try {
    const payload = brokerMovementsKind.payload.parse({
      broker: "fintual",
      read_at: readAt,
      movements,
      wallet_balance: balance.cash,
      ...(holdings ? { holdings } : {}),
    });
    const result = await ingestClient().send(
      brokerMovementsKind,
      payload,
      { channel: "web_session", ref: `fintual-wallet-list-${readAt}`, fetched_at: readAt },
      { dryRun: !apply }
    );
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
    balance = await fetchFintualWalletBalance();
  } catch (err) {
    notRead("Fintual wallet balance", err);
    return null;
  }
  const verdicts = await sendBalances([balance], "fintual-wallet-balance", "Fintual wallet balance");
  if (verdicts == null) return null;
  let pesos;
  try {
    pesos = await fetchFintualPesoBalance();
  } catch (err) {
    notRead("Fintual peso balance", err);
    return { verdicts, pesoFailed: true };
  }
  const pesoVerdicts = await sendBalances([pesos], "fintual-peso-balance", "Fintual peso balance");
  return { verdicts, pesoFailed: pesoVerdicts == null };
}

/** Send one `broker.balances` envelope; its verdicts, printed, or null when it could not be sent. */
async function sendBalances(
  balances: BrokerBalance[],
  refPrefix: string,
  what: string
): Promise<BrokerBalancesApplyDetails["verdicts"] | null> {
  const readAt = new Date().toISOString();
  let details: BrokerBalancesApplyDetails;
  try {
    const payload = brokerBalancesKind.payload.parse({ broker: "fintual", read_at: readAt, balances });
    const result = await ingestClient().send(
      brokerBalancesKind,
      payload,
      { channel: "web_session", ref: `${refPrefix}-${readAt}`, fetched_at: readAt },
      { dryRun: !apply }
    );
    details = result.details as BrokerBalancesApplyDetails;
  } catch (err) {
    console.log(`${what} NOT sent — ${describeIngestFailure(err)}`);
    return null;
  }
  for (const v of details.verdicts) console.log(`  ${v.line}`);
  return details.verdicts;
}

/** Read and send the shares Fintual states per symbol; their verdicts, or null when they could not be read or sent. */
async function sendHoldings(): Promise<BrokerHoldingsApplyDetails["verdicts"] | null> {
  const readAt = new Date().toISOString();
  let positions;
  try {
    positions = await fetchFintualPositions();
  } catch (err) {
    notRead("Fintual shares", err);
    return null;
  }
  let details: BrokerHoldingsApplyDetails;
  try {
    const payload = brokerHoldingsKind.payload.parse({
      broker: "fintual",
      read_at: readAt,
      holdings: positions.map((p) => ({ symbol: p.symbol, shares: p.shares })),
    });
    const result = await ingestClient().send(
      brokerHoldingsKind,
      payload,
      { channel: "web_session", ref: `fintual-holdings-${readAt}`, fetched_at: readAt },
      { dryRun: !apply }
    );
    details = result.details as BrokerHoldingsApplyDetails;
  } catch (err) {
    console.log(`Fintual shares NOT sent — ${describeIngestFailure(err)}`);
    return null;
  }
  for (const v of details.verdicts) console.log(`  ${v.line}`);
  return details.verdicts;
}

process.exitCode = await main();
