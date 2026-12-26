/**
 * «Needs attention» for broker cash accounts that spent money no document on file brought in
 * (`cashOpeningBalances.ts`): one condition per broker while any of its cash accounts has an open
 * row or an earlier balance of foreign money with no purchase day or pesos paid (stated by the
 * broker's read, or by an old entry by hand), `cash-opening:<broker>`.
 * It is no error (the funding is older than the mailbox), so nothing fails on it: it lists the
 * accounts and what to enter, and ends when the last one is supplied. Its body is the accounts when
 * it was raised; each account's page shows its own state as it is now.
 */
import { raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { brokerOfCashAccount, cashOpeningsToComplete } from "./cashOpeningBalances.js";
import { db } from "./db.js";
import { isHomeCurrency } from "./displayUnits.js";

export function cashOpeningConditionKey(broker: string): string {
  return `cash-opening:${broker}`;
}

const CASH_OPENING_CONDITION_TITLE = "Broker cash held before its first document";

/** Raises or ends each broker's condition by its cash accounts' rows with something to state. `brokers`: the ones this run judged. */
export function reportCashOpenings(brokers: readonly string[]): void {
  const open = cashOpeningsToComplete();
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
      const amount = `${c.amount} ${c.currency.toUpperCase()}`;
      if (c.closed_at == null) return `«${account.name}»: at least ${amount} was held before ${c.first_day}.`;
      if (c.basis === "broker_read") return `«${account.name}»: the ${amount} the broker's read puts before ${c.first_day} has no purchase day and no pesos paid.`;
      const missing = [c.manual_acquired_on == null ? "purchase day" : "", c.manual_cost == null ? "pesos paid" : ""].filter((m) => m !== "");
      return `«${account.name}»: the ${amount} entered by hand has no ${missing.join(" and no ")}.`;
    });
    const bounded = mine.filter((c) => c.closed_at == null).length;
    const uncosted = mine.length - bounded;
    const foreign = mine.some((c) => c.closed_at == null && !isHomeCurrency(c.currency));
    const accounts = (n: number): string => (n === 1 ? "A cash account" : `${n} cash accounts`);
    const parts = [
      bounded > 0
        ? `${accounts(bounded)} of ${broker} spent or sent more money than the documents on file brought in: ` +
          `the money reached the broker before the oldest document. Every purchase and withdrawal is booked, and the least amount they prove was held is counted from the account's first day, so its balance is never below zero; it may still be less than the broker shows. ` +
          `It ends when the balance is supplied: by the funding document, by the broker's signed-in read, or on the account's page («balance held before…»).` +
          (foreign ? ` What foreign money cost in pesos no read states, so a tax result that uses it waits: on the account's page enter the amount with the day it was bought and the pesos paid.` : "")
        : "",
      uncosted > 0
        ? `${accounts(uncosted)} of ${broker} held foreign money before the first document with no purchase day or pesos paid on file: a tax result that uses it waits. Enter the day it was bought and the pesos paid for that balance on the account's page («balance held before…»).`
        : "",
    ].filter((p) => p !== "");
    raiseConditionOnce(key, CASH_OPENING_CONDITION_TITLE, [...parts, ...lines].join("\n"));
  }
}

/** After a change to one account's row (a hand entry): its broker's condition, raised or ended. */
export function reportCashOpeningsOfAccount(accountId: number): void {
  const broker = brokerOfCashAccount(accountId);
  if (broker != null) reportCashOpenings([broker]);
}
