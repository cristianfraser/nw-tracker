/**
 * The Lider BCI card's master account, as the grocery receipts paid with it are filed (`groceryReceiptCardLines.ts`).
 */
import { isStatementSourceKind } from "./ccStatementSourceKind.js";
import { listCcStatementsForAccount } from "./ccStatementsDb.js";
import { listCreditCardMasterAccountIdsForIssuer } from "./creditCardTree.js";
import { parseDdMmYyToIso } from "nw-tracker-contracts";

export function isLiderMasterAccount(accountId: number): boolean {
  return listCreditCardMasterAccountIdsForIssuer("bci").includes(accountId);
}

/**
 * The Lider card account a purchase of `dayIso` was paid with; null while no statement has created it. A receipt
 * prints no plastic, so with several accounts the one that was billing that day takes it: a replaced
 * plastic whose link is not on file has an account of its own, and the two billed one after the other. A day
 * between them, or two cards billing at once, names none (null): the receipt waits, never a guess.
 */
export function liderMasterAccountId(dayIso: string): number | null {
  const masters = listCreditCardMasterAccountIdsForIssuer("bci");
  if (masters.length <= 1) return masters[0] ?? null;
  const billed = masters
    .map((account_id) => {
      const closes = listCcStatementsForAccount(account_id).filter((s) => isStatementSourceKind(s.source_kind) && s.statement_date_iso != null);
      const days = closes.flatMap((s) => [s.statement_date_iso!, parseDdMmYyToIso(s.period_from ?? "") ?? s.statement_date_iso!]).sort();
      return { account_id, from: days[0], to: days.at(-1) };
    })
    .sort((a, b) => (a.from ?? "").localeCompare(b.from ?? ""));
  for (const [i, card] of billed.entries()) {
    const next = billed[i + 1];
    if (card.from == null || card.to == null || (next && (next.from ?? "") < card.to)) return null;
  }
  const covering = billed.filter((c, i) => (i === 0 || dayIso >= c.from!) && (i === billed.length - 1 || dayIso <= c.to!));
  return covering.length === 1 ? covering[0]!.account_id : null;
}
