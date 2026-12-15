/**
 * Read Fintual's dollar wallet cash interest from the site and send it to the server as one
 * `broker.movements` (broker `fintual`); the server books each credit the ledger lacks on
 * Fintual USD. Runs every hourly poll and every night: the credit lands the evening it posts.
 *
 *   npm run import:fintual-wallet              # report only
 *   npm run import:fintual-wallet -- --apply   # write
 *
 * Then reads the wallet's stated dollar balance and sends it as `broker.balances`, after the credits
 * (and, in the polls, after the broker mail imports): the server holds it to the Fintual USD ledger
 * and notifies a difference that stood for two reads (brokerBalances.ts). A difference does not fail
 * the step; it is printed and, once it stands, an open notification.
 *
 * Exit status: non-zero when Fintual's answer cannot be read (an expired cookie, a changed shape),
 * the server is unreachable, or the ledger disagrees with a credit.
 */
import {
  brokerBalancesKind,
  brokerMovementsKind,
  type BrokerBalancesApplyDetails,
  type BrokerMovementsApplyDetails,
} from "nw-tracker-contracts";
import { reportStepResult } from "../stepResult.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { fetchFintualWalletBalance } from "./walletBalance.js";
import { fetchFintualCashInterests } from "./walletInterest.js";

const apply = process.argv.includes("--apply");

async function main(): Promise<number> {
  const readAt = new Date().toISOString();
  let movements;
  try {
    movements = await fetchFintualCashInterests();
  } catch (err) {
    console.log(`Fintual wallet NOT read — ${err instanceof Error ? err.message : String(err)}`);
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
  const balanceFailed = await sendWalletBalance();
  return details.problems.length > 0 || balanceFailed ? 1 : 0;
}

/** Read and send the wallet's stated balance; true when it could not be read or sent. */
async function sendWalletBalance(): Promise<boolean> {
  const readAt = new Date().toISOString();
  let balance;
  try {
    balance = await fetchFintualWalletBalance();
  } catch (err) {
    console.log(`Fintual wallet balance NOT read — ${err instanceof Error ? err.message : String(err)}`);
    return true;
  }
  let details: BrokerBalancesApplyDetails;
  try {
    const payload = brokerBalancesKind.payload.parse({ broker: "fintual", read_at: readAt, balances: [balance] });
    const result = await ingestClient().send(
      brokerBalancesKind,
      payload,
      { channel: "web_session", ref: `fintual-wallet-balance-${readAt}`, fetched_at: readAt },
      { dryRun: !apply }
    );
    details = result.details as BrokerBalancesApplyDetails;
  } catch (err) {
    console.log(`Fintual wallet balance NOT sent — ${describeIngestFailure(err)}`);
    return true;
  }
  for (const v of details.verdicts) console.log(`  ${v.line}`);
  return false;
}

process.exitCode = await main();
