/**
 * The successor-opening check of a card statement that prints no total its lines can be held to: the
 * statement's printed opening balance plus what its lines bill must equal, to the coin, the opening
 * balance its successor prints. A leaf (no database). The parser makes the same comparison
 * (`ingest/python/cc_statement_chain.py`), and both suites assert
 * `server/contracts/data/ccStatementChainCases.json`: change the rule and its cases together.
 *
 * Only an international statement (saldo + abono + compras = deuda) is chained. A national one prints
 * what was billed before, not a running balance: its lines and its payments do not add up to the next
 * one's opening, so the check would refuse good statements. Tried on statements whose printed total
 * verifies them: 90 of 91 international pairs close, 0 of 89 wide and 7 of 18 compact national ones.
 *
 * A successor is proved by printed periods only, never by being the next statement on file: a month
 * missing between two statements would otherwise read as a chain that does not close.
 */
import type { CardStatementLayoutFamily } from "nw-tracker-contracts";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";

/** The statement checked: days ISO, amounts in its currency's coins. */
export type ChainStatement = {
  /** Its document's family (`statementLayoutFamily`): only an international one carries its balance over. */
  family: CardStatementLayoutFamily;
  /** The printed end of its period, when it prints one. */
  period_to: string | null;
  close: string;
  /** The start of the following period, when the statement announces it. */
  next_period_from: string | null;
  /** The printed opening balance; null when it prints none. */
  opening_minor: number | null;
  /** What its lines bill, signed ({@link ../ccStatementImportReconcile.statementChainLinesSum}). */
  lines_minor: number;
};

/** A later statement of the same card and currency. */
export type ChainSuccessor = { period_from: string | null; opening_minor: number | null };

export type ChainVerdict = "no_running_balance" | "closes" | "breaks" | "not_successor" | "opening_not_printed";

/**
 * Whether `t` is the statement that follows `s`: it starts on the day `s` ends or the day after
 * (an issuer starts its next cycle on one or the other), or on the day `s` announces.
 */
export function isChainSuccessor(s: Pick<ChainStatement, "period_to" | "close" | "next_period_from">, t: Pick<ChainSuccessor, "period_from">): boolean {
  if (t.period_from == null) return false;
  const end = s.period_to ?? s.close;
  return t.period_from === end || t.period_from === addDaysIso(end, 1) || (s.next_period_from != null && t.period_from === s.next_period_from);
}

export function chainVerdict(s: ChainStatement, t: ChainSuccessor): ChainVerdict {
  if (s.family !== "international") return "no_running_balance";
  if (!isChainSuccessor(s, t)) return "not_successor";
  if (s.opening_minor == null || t.opening_minor == null) return "opening_not_printed";
  return s.opening_minor + s.lines_minor === t.opening_minor ? "closes" : "breaks";
}
