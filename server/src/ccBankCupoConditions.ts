/** The `bank-cupo:` conditions a card's cupo verdicts open and end (`ccBankCupoCheck.ts` judges, `bankDifferenceNotices.ts` notifies). */
import { settleBankDifferences, type BankDifferenceReading } from "./bankDifferenceNotices.js";
import { formatBankCupoReport, rejudgeCardBankCupo, type BankCupoVerdict } from "./ccBankCupoCheck.js";
import { db } from "./db.js";

export function cupoAccountName(accountId: number): string {
  return (db.prepare(`SELECT name FROM accounts WHERE id = ?`).get(accountId) as { name: string } | undefined)?.name ?? `account ${accountId}`;
}

/** Settles the conditions of the cards the verdicts name; a verdict on another close says nothing either way. */
export function settleBankCupoVerdicts(verdicts: readonly BankCupoVerdict[]): void {
  const readings = verdicts.flatMap((v): BankDifferenceReading[] => {
    if (v.status === "indeterminate") return [];
    if (v.diff == null) throw new Error(`cc_bank_cupo_checks: the judged verdict of snapshot ${v.snapshot.id} states no difference`);
    return [{ account_id: v.snapshot.account_id, currency: v.snapshot.currency, observed_at: v.snapshot.observed_at, status: v.status, diff: v.diff, fresh: v.fresh }];
  });
  settleBankDifferences("cupo", readings, (accountId) => formatBankCupoReport(verdicts.filter((v) => v.snapshot.account_id === accountId), cupoAccountName));
}

/** After a statement or a plan of the card landed: its latest reading judged again, and its conditions with it. */
export function resettleCardBankCupo(accountId: number): void {
  db.transaction(() => settleBankCupoVerdicts(rejudgeCardBankCupo(accountId)))();
}
