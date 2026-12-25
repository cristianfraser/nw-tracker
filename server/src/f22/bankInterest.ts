/**
 * The real interest banks report to the SII in DJ 1890, computed from the ledger (art. 41 bis): what
 * the F22 drafts while the DJ is not on file (`resident.ts`), what the cross-check holds the DJ to
 * (`bankInterestCheck.ts`) and what the demo's bank reports (`demoData/taxDocuments.ts`).
 *
 * - **A deposit's period** earned what it paid above its principal's inflation, by the UF of its two
 *   days. A fall of the UF is not counted (the floor at zero), and the result is rounded to the peso.
 *   It is income of the year the period ends in, a renewal included.
 * - **A savings account's interest** is what its bank credits apart from the inflation adjustment.
 * - **Updated to December** with the SII's factor of the month it was paid in (three decimals, never
 *   under one). Each bank adds up a month's positive interest, and apart its negative one, and rounds
 *   each to the peso; the year is the sum of those months. Rounding each period instead misses a
 *   bank's own total by a peso.
 */
import { wholeYearWindow, type DateWindow } from "../dateWindow.js";
import { ipcReajuste, monthBeforeYmd, type IpcReajuste } from "../siiOfficialIpc.js";
import { bankInterestFacts, type BankInterestUnknown } from "../taxFacts/bankInterest.js";
import type { TermDepositPeriod } from "../termDeposits.js";
import { loadFiled, loadInformed, ufOn } from "./sources.js";

/** Positive and negative real interest, both without sign. */
export type BySign = { positive: number; negative: number };

/** One period's real interest, in pesos: negative when inflation was higher. */
export function depositRealInterest(p: TermDepositPeriod, uf: (ymd: string) => number = ufOn): number {
  const inflation = Math.max(0, uf(p.end_on) / uf(p.start_on) - 1);
  return Math.round(p.payout - p.principal - p.principal * inflation);
}

const decemberIpc = (): IpcReajuste => ipcReajuste({ round: true, floorAtZero: true, spliced: true });

/** The factor that updates an amount paid in `month` («MM») of `incomeYear` to December, in thousandths. */
export function decemberFactorThousandths(incomeYear: number, month: string, ipc: IpcReajuste = decemberIpc()): number {
  return 1000 + Math.round(ipc.pct(monthBeforeYmd(`${incomeYear}-${month}-01`), ipc.december(incomeYear).toMonth) * 10);
}

export type RealInterestPaid = {
  /** Who reports it: a bank rounds its own months. */
  informant: string;
  paid_on: string;
  real: number;
};

/** What the informants report for the year, together (see the header for the rounding). */
export function updatedToDecember(items: readonly RealInterestPaid[], incomeYear: number, ipc: IpcReajuste = decemberIpc()): BySign {
  const months = new Map<string, number>();
  for (const i of items) {
    if (!i.paid_on.startsWith(`${incomeYear}-`)) throw new Error(`bank interest of ${incomeYear}: one was paid on ${i.paid_on}`);
    const key = `${i.paid_on.slice(5, 7)}|${i.real >= 0 ? "positive" : "negative"}|${i.informant}`;
    months.set(key, (months.get(key) ?? 0) + Math.abs(i.real));
  }
  const out: BySign = { positive: 0, negative: 0 };
  for (const [key, amount] of months) {
    const [month, sign] = key.split("|") as [string, keyof BySign];
    // Half a peso rounds up, in whole numbers.
    out[sign] += Math.floor((amount * decemberFactorThousandths(incomeYear, month, ipc) + 500) / 1000);
  }
  return out;
}

export type DepositInterest = TermDepositPeriod & RealInterestPaid & { bank: string | null };

export type ExpectedBankInterest = {
  incomeYear: number;
  deposits: DepositInterest[];
  savings: RealInterestPaid[];
  /** What the ledger cannot say: the figures leave it out. */
  unknown: BankInterestUnknown[];
};

/** The window's real interest from the ledger, as earned. */
export function expectedBankInterest(incomeYear: number, today: string, window: DateWindow = wholeYearWindow(incomeYear)): ExpectedBankInterest {
  const facts = bankInterestFacts(window, today);
  return {
    incomeYear,
    deposits: facts.deposits.map((p) => ({ ...p, informant: `bank:${p.bank ?? ""}`, paid_on: p.end_on, real: depositRealInterest(p) })),
    savings: facts.savings.map((s) => ({ informant: `account:${s.accountId}`, paid_on: s.date, real: s.amount })),
    unknown: facts.unknown,
  };
}

/** What the estimate leaves out, for a year that shows it (no filed form and no DJ 1890 on file). */
export function bankInterestNotEstimated(taxYear: number, incomeYear: number, window: DateWindow | null, today: string): BankInterestUnknown[] {
  if (!window || loadFiled(taxYear) || loadInformed(taxYear).has(1890)) return [];
  return bankInterestFacts(window, today).unknown;
}

/** The F22's figure while no DJ 1890 is on file: line 152 when the net is positive, a line-17 loss (169) when not. */
export function estimatedBankInterest(incomeYear: number, today: string, window: DateWindow): BySign & { net: number } {
  const e = expectedBankInterest(incomeYear, today, window);
  const items = [...e.deposits, ...e.savings];
  const total = items.length > 0 ? updatedToDecember(items, incomeYear) : { positive: 0, negative: 0 };
  return { ...total, net: total.positive - total.negative };
}
