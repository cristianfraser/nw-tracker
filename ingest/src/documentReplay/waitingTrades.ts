/** A replay's trades that were read and never booked, as its problems: one line per reason (`waitingBrokerTrades.ts` in the server names them). */
import { WAITING_TRADE_REASONS } from "nw-tracker-contracts";
import { z } from "zod";

/** The known reasons, months and counts: anything else, such as a name, is refused before it reaches the summary's problems. */
const waitingTradesSchema = z.partialRecord(z.enum(WAITING_TRADE_REASONS), z.record(z.string().regex(/^\d{4}-\d{2}$/), z.number().int().positive()));

/** `waiting`: the summary's `waiting_trades`. */
export function waitingTradeProblems(waiting: unknown): string[] {
  return Object.entries(waitingTradesSchema.parse(waiting)).map(([reason, byMonth]) => {
    const months = Object.entries(byMonth).sort(([a], [b]) => a.localeCompare(b));
    return `${months.reduce((sum, [, n]) => sum + n, 0)} trade(s) read and not booked, ${reason} (${months.map(([m, n]) => `${m}: ${n}`).join(", ")})`;
  });
}
