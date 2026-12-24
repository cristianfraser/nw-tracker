import { parseDdMmYyToIso } from "./dates.js";

/**
 * The file name of a card statement PDF, peso or dollar: `<close> estado de cuenta tarjeta[ usd]
 * <last4>.pdf`. The close is the statement's `period_to`, never its pay-by. A statement whose card
 * was not read is named without one; no close, or a card that is not four digits, throws.
 *
 * The only place TypeScript builds the name. Python's `cc_statement_file_name`
 * (`ingest/python/cc_statement_header.py`), which names what the inbox files and the parser records,
 * is the same rule: both assert `server/contracts/data/ccStatementFileNameCases.json`.
 */
export function ccStatementFileName(
  periodTo: string | null | undefined,
  usd: boolean,
  cardLast4: string | null | undefined
): string {
  const iso = parseDdMmYyToIso(String(periodTo ?? ""));
  if (!iso) {
    throw new Error(`a card statement has no file name without its close (period_to=${JSON.stringify(periodTo ?? null)})`);
  }
  const last4 = String(cardLast4 ?? "").trim();
  if (last4 && !/^\d{4}$/.test(last4)) {
    throw new Error(`a card statement's card must be four digits, not ${JSON.stringify(last4)}`);
  }
  const kind = usd ? "estado de cuenta tarjeta usd" : "estado de cuenta tarjeta";
  return `${iso} ${kind}${last4 ? ` ${last4}` : ""}.pdf`;
}
