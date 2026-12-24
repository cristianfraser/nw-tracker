/**
 * «Needs attention» for broker cash accounts that spent money no document on file brought in
 * (`cashOpeningBalances.ts`): one condition per broker while any of its cash accounts has an open
 * row, `cash-opening:<broker>`. It is no error (the funding is older than the mailbox), so nothing
 * fails on it: it lists the accounts and how to supply the balance, and ends when the last one is
 * supplied. Its body is the accounts when it was raised; each account's page shows its own state
 * as it is now.
 */
import { raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { brokerOfCashAccount, openCashOpeningBalances } from "./cashOpeningBalances.js";
import { db } from "./db.js";

export function cashOpeningConditionKey(broker: string): string {
  return `cash-opening:${broker}`;
}

const CASH_OPENING_CONDITION_TITLE = "Broker cash held before its first document";

/** Raises or ends each broker's condition by its cash accounts' open rows. `brokers`: the ones this run judged. */
export function reportCashOpenings(brokers: readonly string[]): void {
  const open = openCashOpeningBalances();
  const name = db.prepare(`SELECT name FROM accounts WHERE id = ?`);
  for (const broker of brokers) {
    const key = cashOpeningConditionKey(broker);
    const mine = open.filter((c) => brokerOfCashAccount(c.account_id) === broker);
    if (mine.length === 0) {
      resolveAppMessages(key);
      continue;
    }
    const lines = mine.map((c) => {
      const account = name.get(c.account_id) as { name: string } | undefined;
      if (account == null) throw new Error(`cash openings: account ${c.account_id} not found`);
      return `«${account.name}»: at least ${c.amount} ${c.currency.toUpperCase()} was held before ${c.first_day}.`;
    });
    raiseConditionOnce(
      key,
      CASH_OPENING_CONDITION_TITLE,
      `${mine.length === 1 ? "A cash account" : `${mine.length} cash accounts`} of ${broker} spent or sent more money than the documents on file brought in: ` +
        `the money reached the broker before the oldest document. Every purchase and withdrawal is booked, and the least amount they prove was held is counted from the account's first day, so its balance is never below zero; it may still be less than the broker shows. ` +
        `What that money cost in pesos is unknown, so a tax result that uses it waits. ` +
        `It ends when the balance is supplied: by the funding document, by the broker's signed-in read, or on the account's page («balance held before…»).\n` +
        lines.join("\n")
    );
  }
}

/** After a change to one account's row (a hand entry): its broker's condition, raised or ended. */
export function reportCashOpeningsOfAccount(accountId: number): void {
  const broker = brokerOfCashAccount(accountId);
  if (broker != null) reportCashOpenings([broker]);
}
