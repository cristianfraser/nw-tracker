/**
 * The symbol lookups an import makes by itself (an ingest handler's `prepare`): a document that names an instrument
 * nobody registered is sent again on every poll, so a lookup that failed is not repeated on each one. It is asked
 * again after 15 minutes, then twice as long each time up to 6 hours (the Banco Central gate's rule), and until then
 * answers with the failure it got. Kept in memory: a restart may ask once more. A person's own lookup never waits.
 */
import type { InstrumentFacts } from "../marketSymbols.js";
import { describeSymbol } from "./index.js";

const FIRST_WAIT_MS = 15 * 60 * 1000;
const LONGEST_WAIT_MS = 6 * 60 * 60 * 1000;

type FailedLookup = { error: unknown; waitMs: number; askAgainAt: number };

export type ImportLookup = (symbol: string, provider?: "yahoo") => Promise<InstrumentFacts>;

export function importLookupWith(describe: typeof describeSymbol, now: () => number = Date.now): ImportLookup {
  const failed = new Map<string, FailedLookup>();
  return async (symbol) => {
    const before = failed.get(symbol);
    if (before != null && now() < before.askAgainAt) throw before.error;
    try {
      const facts = await describe(symbol, "yahoo");
      failed.delete(symbol);
      return facts;
    } catch (error) {
      const waitMs = before == null ? FIRST_WAIT_MS : Math.min(LONGEST_WAIT_MS, before.waitMs * 2);
      failed.set(symbol, { error, waitMs, askAgainAt: now() + waitMs });
      throw error;
    }
  };
}

export const describeForImport = importLookupWith(describeSymbol);
