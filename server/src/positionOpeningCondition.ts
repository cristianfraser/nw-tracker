/**
 * «Needs attention» for positions whose history starts before their first document
 * (`positionOpeningHoldings.ts`): one condition per broker while any of its positions has an open
 * row, `position-opening:<broker>`. It is no error (the purchase was never mailed, or is older
 * than the mailbox), so nothing fails on it: it lists the positions and how to supply the
 * purchase, and ends when the last one is supplied. Its body is the positions when it was raised;
 * each position's page shows its own state as it is now.
 */
import { raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { storedRolesOfAccount } from "./accountRoles.js";
import { db } from "./db.js";
import { openPositionOpeningHoldings, positionOpeningEvidence, positionOpeningHolding } from "./positionOpeningHoldings.js";

export function positionOpeningConditionKey(broker: string): string {
  return `position-opening:${broker}`;
}

const POSITION_OPENING_CONDITION_TITLE = "Positions held before their first document";

/** The broker a cash account is the cash of (`broker_cash` «<broker>|<currency>»); null for any other account. */
function brokerOfCashAccount(cashAccountId: number | null): string | null {
  if (cashAccountId == null) return null;
  const role = storedRolesOfAccount(cashAccountId).find((r) => r.role === "broker_cash");
  return role?.param.split("|")[0] ?? null;
}

/** Raises or ends each broker's condition by its positions' open rows. `brokers`: the ones this run judged. */
export function reportPositionOpenings(brokers: readonly string[]): void {
  const open = openPositionOpeningHoldings();
  const name = db.prepare(`SELECT name FROM accounts WHERE id = ?`);
  for (const broker of brokers) {
    const key = positionOpeningConditionKey(broker);
    const mine = open.filter((h) => brokerOfCashAccount(h.cash_account_id) === broker);
    if (mine.length === 0) {
      resolveAppMessages(key);
      continue;
    }
    const lines = mine.map((h) => {
      const account = name.get(h.account_id) as { name: string } | undefined;
      if (account == null) throw new Error(`position openings: account ${h.account_id} not found`);
      const evidence = positionOpeningEvidence(h.id);
      const since = h.known_from_day != null ? `first purchase on file ${h.known_from_day}` : "no purchase on file";
      const implied = h.basis === "implied" ? `; at least ${h.units} shares were held before` : "";
      return `«${account.name}»: ${since}, ${evidence.length} earlier dividend(s) or sale(s)${implied}.`;
    });
    raiseConditionOnce(
      key,
      POSITION_OPENING_CONDITION_TITLE,
      `${mine.length === 1 ? "A position" : `${mine.length} positions`} of ${broker} received dividends or sold shares that no purchase on file accounts for: ` +
        `the shares were bought before the oldest document. The money of those dividends and sales is booked; the earlier shares are not, so the position may show fewer shares than the broker does. ` +
        `It ends when the purchase is supplied: by its document, by the broker's signed-in read, or on the position's page («shares held before…»).\n` +
        lines.join("\n")
    );
  }
}

/** After a change to one position's row (a hand entry): its broker's condition, raised or ended. */
export function reportPositionOpeningsOfAccount(accountId: number): void {
  const broker = brokerOfCashAccount(positionOpeningHolding(accountId)?.cash_account_id ?? null);
  if (broker != null) reportPositionOpenings([broker]);
}
