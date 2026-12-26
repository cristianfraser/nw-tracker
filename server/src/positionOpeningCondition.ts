/**
 * «Needs attention» for positions whose history starts before their first document
 * (`positionOpeningHoldings.ts`): one condition per broker, `position-opening:<broker>`, while any
 * of its positions has an open row or a count typed with no purchase day. It is no error (the
 * purchase was never mailed, or is older than the mailbox), so nothing fails on it: it lists the
 * positions and what to enter, and ends when the last one is supplied. Its body is the positions
 * when it was raised; each position's page shows its own state as it is now.
 */
import { raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { storedRolesOfAccount } from "./accountRoles.js";
import { db } from "./db.js";
import { positionOpeningEvidence, positionOpeningHolding, positionOpeningsToComplete, uncountedEntrySplitDay, type PositionOpeningHolding } from "./positionOpeningHoldings.js";
import { unitsText } from "./unitsText.js";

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

const stmtTradeCash = db.prepare(
  `SELECT DISTINCT CASE WHEN from_account_id = @a THEN to_account_id ELSE from_account_id END AS id FROM movements
   WHERE account_id IS NULL AND @a IN (from_account_id, to_account_id)`
);

/** The brokers a position's opening is of: its row's cash account's, else (an entry at no single one, or no row left) every broker it trades at. */
function brokersOfOpening(accountId: number, h: PositionOpeningHolding | null): string[] {
  const cash = h?.cash_account_id != null ? [h.cash_account_id] : (stmtTradeCash.pluck().all({ a: accountId }) as number[]);
  return [...new Set(cash.flatMap((id) => brokerOfCashAccount(id) ?? []))];
}

/** What a hand count with no purchase day needs; empty for any other row. */
function undatedCountText(h: PositionOpeningHolding): string {
  if (h.manual_units == null || h.manual_acquired_on != null) return "";
  const split = uncountedEntrySplitDay(h);
  const why =
    split != null
      ? `, and the split of ${split} leaves open which side of it they count: they are not counted until the day is entered`
      : h.basis === "manual"
        ? ": they are counted from the first document's day, so a later split would multiply them on a guess"
        : "";
  return ` The ${unitsText(h.manual_units, 9)} shares entered by hand have no purchase day${why}.`;
}

/** Raises or ends each broker's condition by its positions' rows with something to state. `brokers`: the ones this run judged. */
export function reportPositionOpenings(brokers: readonly string[]): void {
  const open = positionOpeningsToComplete();
  const name = db.prepare(`SELECT name FROM accounts WHERE id = ?`);
  for (const broker of brokers) {
    const key = positionOpeningConditionKey(broker);
    const mine = open.filter((h) => brokersOfOpening(h.account_id, h).includes(broker));
    if (mine.length === 0) {
      resolveAppMessages(key);
      continue;
    }
    const lines = mine.map((h) => {
      const account = name.get(h.account_id) as { name: string } | undefined;
      if (account == null) throw new Error(`position openings: account ${h.account_id} not found`);
      const evidence = positionOpeningEvidence(h.id);
      const since = h.known_from_day != null ? `first purchase on file ${h.known_from_day}` : "no purchase on file";
      const implied = h.basis === "implied" ? `; at least ${unitsText(h.units, 9)} shares were held before` : "";
      const earlier = evidence.length > 0 ? `, ${evidence.length} earlier dividend(s) or sale(s)` : "";
      return `«${account.name}»: ${since}${earlier}${implied}.${undatedCountText(h)}`;
    });
    // Open with nothing that proves it: only the person's own count, which waits for its day.
    const unproven = mine.filter((h) => h.closed_at == null && positionOpeningEvidence(h.id).length > 0).length;
    const undated = mine.filter((h) => undatedCountText(h) !== "").length;
    const positions = (n: number): string => (n === 1 ? "A position" : `${n} positions`);
    const parts = [
      unproven > 0
        ? `${positions(unproven)} of ${broker} received dividends or sold shares that no purchase on file accounts for: ` +
          `the shares were bought before the oldest document. The money of those dividends and sales is booked; the earlier shares are not, so the position may show fewer shares than the broker does. ` +
          `It ends when the purchase is supplied: by its document, by the broker's signed-in read, or on the position's page («shares held before…»).`
        : "",
      undated > 0
        ? `${positions(undated)} of ${broker} with shares entered by hand and no purchase day: enter the day on the position's page («shares held before…»), with the shares as bought that day.`
        : "",
    ].filter((p) => p !== "");
    raiseConditionOnce(key, POSITION_OPENING_CONDITION_TITLE, [...parts, ...lines].join("\n"));
  }
}

/** After a change to one position's row (a hand entry, which may leave no row): its broker's condition, raised or ended. */
export function reportPositionOpeningsOfAccount(accountId: number): void {
  reportPositionOpenings(brokersOfOpening(accountId, positionOpeningHolding(accountId)));
}

/** After a split of `ticker` recorded outside a broker's import: it can leave a person's entry uncounted, or explain a sale. */
export function reportPositionOpeningsOfTicker(ticker: string): void {
  const ids = db
    .prepare(`SELECT id FROM accounts WHERE UPPER(TRIM(equity_ticker)) = UPPER(?) ORDER BY id`)
    .pluck()
    .all(ticker) as number[];
  for (const id of ids) reportPositionOpeningsOfAccount(id);
}
