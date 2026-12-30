/**
 * The deposit-account balances a card feed file carries (`bank_account.balances`). They go with their file's cards,
 * and without them when a file is held back: a card the app cannot take yet says nothing of the bank's accounts, whose
 * numbers and currencies these rows declare (the dollar account's movements wait for that).
 */
import fs from "node:fs";
import path from "node:path";
import { bankAccountBalancesKind, type BankAccountBalancesApplyDetails, type BankAccountBalancesPayload } from "nw-tracker-contracts";
import type { ingestClient } from "../serverApi.js";
import { describeIngestFailure } from "../serverApi.js";
import { conflictProblem } from "../stagedFiles.js";
import { santanderAccountBalances, type SantanderMovementsFile } from "./cardFeed.js";

type Client = Pick<ReturnType<typeof ingestClient>, "send">;

/** The file's balances, checked against the contract, or why it has none. */
export function balancesPayloadOf(raw: SantanderMovementsFile): { payload: BankAccountBalancesPayload | null; reason: string | null } {
  const { payload, reason } = santanderAccountBalances(raw);
  return { payload: payload && bankAccountBalancesKind.payload.parse(payload), reason };
}

/** Returns the problem of balances the server holds otherwise under the same file: they hold back nothing after them. */
export async function sendFeedBalances(client: Client, name: string, payload: BankAccountBalancesPayload): Promise<string[]> {
  const sent = await client.send(bankAccountBalancesKind, payload, { channel: "web_session", ref: name, label: name, fetched_at: payload.observed_at });
  if (sent.status === "conflict") {
    const problem = conflictProblem(`the bank balances of ${name}`, sent);
    console.log(`  CONFLICT ${problem}`);
    return [problem];
  }
  const d = sent.details as BankAccountBalancesApplyDetails;
  for (const k of d.known) console.log(`  bank balance: account ${k.account_id} ${k.currency.toUpperCase()} ${k.balance}`);
  if (d.unknown.length > 0) {
    console.log(`  bank balances not declared on any account: ${d.unknown.map((u) => `${u.label} (${u.currency})`).join(", ")}`);
  }
  return [];
}

/** Sends the balances of the files whose cards were not taken, in order, up to the first that fails; returns the problems. A resend records nothing. */
export async function sendHeldBackBalances(client: Client, files: readonly string[]): Promise<string[]> {
  const problems: string[] = [];
  for (const file of files) {
    const name = path.basename(file);
    try {
      // json-ok: decoded by `santanderAccountBalances`, which throws on a row it does not understand
      const { payload } = balancesPayloadOf(JSON.parse(fs.readFileSync(file, "utf8")) as SantanderMovementsFile);
      if (!payload) continue;
      console.log(`${name}: cards held back, its bank balances sent`);
      problems.push(...(await sendFeedBalances(client, name, payload)));
    } catch (err) {
      const problem = `the bank balances of ${name}: ${describeIngestFailure(err)}`;
      console.log(`  FAILED ${problem}`);
      return [...problems, problem];
    }
  }
  return problems;
}
