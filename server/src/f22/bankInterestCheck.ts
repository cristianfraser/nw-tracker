/**
 * DJ 1890 against the app: the real interest the SII says banks reported for a year, against the sum
 * the ledger gives (`bankInterest.ts`), and against the banks' own certificates where they are on
 * file. A difference raises `bank-interest:<tax year>`, once while open; a year that agrees resolves
 * it. The F22 reads the SII's figure whatever this says, so a difference is only ever reported.
 *
 * Four things are held together, each named when it differs: a certified period's real interest and
 * the app's formula; the certificate's periods and the ledger's; its totals and the ledger's; and the
 * SII's totals and the sum over every bank and savings account, taken from the ledger and again from
 * the certificates. A year with fewer payers in the app than informants at the SII says so.
 *
 * Judged after a certificate is stored (inside the receiver's transaction, so a dry run raises
 * nothing), after an SII year is imported (`scripts/import-sii-tax-year.ts`), and nightly
 * (`ledgerIntegrity.ts`), since a ledger change can open or end it. One reading is enough: these are
 * closed yearly documents, not a source that may be running ahead (`differenceStreak.ts`). Closed by hand,
 * it stays closed until a compared figure changes, the SII's or the app's (`facts`).
 */
import type { DepositCertificateYearsRequest, DepositCertificateYearsResult } from "nw-tracker-contracts";
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "../appMessages.js";
import { acknowledgedConditionKeys } from "../conditionFacts.js";
import { wholeYearWindow } from "../dateWindow.js";
import { db } from "../db.js";
import { minorAmountSql } from "../moneySql.js";
import { informedDjAmount } from "../siiInformedDj.js";
import { ipcReajuste } from "../siiOfficialIpc.js";
import type { TermDepositPeriod } from "../termDeposits.js";
import type { BankInterestUnknown } from "../taxFacts/bankInterest.js";
import { depositRealInterest, expectedBankInterest, updatedToDecember, type BySign, type RealInterestPaid } from "./bankInterest.js";
import { loadInformed } from "./sources.js";

const KEY_PREFIX = "bank-interest:";
export const bankInterestConditionKey = (taxYear: number): string => `${KEY_PREFIX}${String(taxYear)}`;

type CertifiedPeriod = TermDepositPeriod & { deposit_number: string; real: number | null };
export type BankCertificate = {
  bank: string;
  totals: BySign;
  /** Rows of something other than a deposit: its totals count them and the ledger does not. */
  other_rows: number;
  periods: CertifiedPeriod[];
};

/** The year's certificates with their totals (one stored before they were read has none, and is not on file here). */
function certificatesOf(incomeYear: number): BankCertificate[] {
  const amount = (c: string) => `${minorAmountSql(c, "currency")}`;
  const rows = db
    .prepare(
      `SELECT bank, ${amount("adjusted_positive_minor")} AS positive, ${amount("adjusted_negative_minor")} AS negative, other_rows
       FROM term_deposit_certificates WHERE year = ? AND currency IS NOT NULL ORDER BY bank, CAST(certificate_number AS INTEGER)`
    )
    .all(incomeYear) as { bank: string; positive: number; negative: number; other_rows: number }[];
  const periods = db.prepare(
    `SELECT deposit_number, start_on, end_on, ${amount("principal_minor")} AS principal, ${amount("payout_minor")} AS payout, ${amount("real_interest_minor")} AS real
     FROM term_deposit_periods WHERE bank = ? AND substr(end_on, 1, 4) = ? ORDER BY end_on, start_on`
  );
  // A rectified certificate has the higher number.
  const latest = new Map(rows.map((r) => [r.bank, r]));
  return [...latest.values()].map((r) => ({
    bank: r.bank,
    totals: { positive: r.positive, negative: r.negative },
    other_rows: r.other_rows,
    periods: periods.all(r.bank, String(incomeYear)) as CertifiedPeriod[],
  }));
}

export type BankInterestVerdict = {
  taxYear: number;
  key: string;
  status: "agrees" | "differs" | "not_compared";
  informants: number;
  payers: number;
  sii: BySign;
  /** Every payer's interest from the ledger; and with each certificate's totals in place of its deposits. */
  computed: BySign;
  stated: BySign | null;
  differences: string[];
  /** What a person who closes the condition has seen: both sides' figures, and each difference with a certificate. */
  facts: string[];
  unknown: BankInterestUnknown[];
  title: string;
  body: string;
};

const both = (s: BySign): string => `+${String(s.positive)} / -${String(s.negative)}`;
const same = (a: BySign, b: BySign): boolean => a.positive === b.positive && a.negative === b.negative;
const add = (a: BySign, b: BySign): BySign => ({ positive: a.positive + b.positive, negative: a.negative + b.negative });
const NOTHING: BySign = { positive: 0, negative: 0 };
const total = (items: readonly RealInterestPaid[], incomeYear: number): BySign => (items.length > 0 ? updatedToDecember(items, incomeYear) : NOTHING);
const periodOf = (p: TermDepositPeriod): string => `${p.start_on} → ${p.end_on} (${String(p.principal)} → ${String(p.payout)})`;

function describeUnknown(u: BankInterestUnknown): string {
  const what = u.deposit_number ? `deposit ${u.deposit_number}` : "the deposit account";
  if (u.reason === "payout") return `${what}: open since ${u.from}, and no payout is on file`;
  if (u.reason === "renewals") return `${what}: no document states its renewals from ${u.from} to ${String(u.to)}`;
  if (u.reason === "unmatched") return `${what}: a row of ${u.from} fits no deposit`;
  if (u.reason === "currency") return `interest of ${u.from} in another currency than pesos`;
  return `a savings credit of ${u.from} is marked neither as interest nor as the inflation adjustment`;
}

/** The year judged; null when the SII states no DJ 1890 for it. */
export function judgeBankInterest(taxYear: number, today: string): BankInterestVerdict | null {
  const dj = loadInformed(taxYear).get(1890);
  if (!dj) return null;
  const incomeYear = taxYear - 1;
  const sii = { positive: informedDjAmount(dj, "Positivo", "B"), negative: informedDjAmount(dj, "Negativo", "C") };
  const informants = informedDjAmount(dj, "Cantidad de Informantes");
  const base = { taxYear, key: bankInterestConditionKey(taxYear), informants, sii, title: "DJ 1890 differs from the app's bank interest" };
  if (ipcReajuste({ round: true }).december(incomeYear).provisional) {
    return { ...base, status: "not_compared", payers: 0, computed: NOTHING, stated: null, differences: [], facts: [], unknown: [], body: "" };
  }

  const expected = expectedBankInterest(incomeYear, today, wholeYearWindow(incomeYear));
  const certificates = certificatesOf(incomeYear);
  const savings = total(expected.savings, incomeYear);
  const computed = add(total(expected.deposits, incomeYear), savings);
  const payers = new Set([...expected.deposits, ...expected.savings].map((i) => i.informant));
  const differences: string[] = [];
  let stated = savings;

  for (const c of certificates) {
    payers.add(`bank:${c.bank}`);
    const ledger = expected.deposits.filter((d) => d.bank === c.bank);
    for (const p of c.periods) {
      const formula = depositRealInterest(p);
      if (p.real != null && p.real !== formula) {
        differences.push(`${c.bank}'s certificate states ${String(p.real)} of real interest for ${periodOf(p)}, the app's formula gives ${String(formula)}`);
      }
    }
    const missing = [...c.periods];
    for (const d of ledger) {
      const at = missing.findIndex((p) => periodOf(p) === periodOf(d));
      if (at >= 0) missing.splice(at, 1);
      else differences.push(`the app has ${periodOf(d)}, which ${c.bank}'s certificate does not list`);
    }
    for (const p of missing) differences.push(`${c.bank}'s certificate lists ${periodOf(p)}, which the app does not have`);
    const ofLedger = total(ledger, incomeYear);
    if (c.other_rows === 0 && !same(ofLedger, c.totals)) differences.push(`${c.bank}'s certificate totals ${both(c.totals)}, the app's deposits there ${both(ofLedger)}`);
    stated = add(stated, c.totals);
  }
  const certified = new Set(certificates.map((c) => c.bank));
  stated = add(stated, total(expected.deposits.filter((d) => d.bank == null || !certified.has(d.bank)), incomeYear));

  const facts = [
    `the SII states ${both(sii)} from ${String(informants)} informant(s), the app gives ${both(computed)} from ${String(payers.size)}`,
    ...(certificates.length > 0 ? [`the certificates and savings accounts on file give ${both(stated)}`] : []),
    ...differences,
  ];
  // Where a certificate holds rows the ledger does not have, only its own totals can be compared.
  if (certificates.every((c) => c.other_rows === 0) && !same(computed, sii)) differences.push(`the SII states ${both(sii)}, the app's deposits and savings accounts give ${both(computed)}`);
  if (certificates.length > 0 && !same(stated, sii)) differences.push(`the SII states ${both(sii)}, the certificates and savings accounts on file give ${both(stated)}`);
  const lines = [
    ...differences,
    ...(informants > payers.size ? [`the SII counts ${String(informants)} informant(s), the app has interest from ${String(payers.size)}`] : []),
    ...expected.unknown.map(describeUnknown),
  ];
  return {
    ...base,
    status: differences.length > 0 ? "differs" : "agrees",
    payers: payers.size,
    computed,
    stated: certificates.length > 0 ? stated : null,
    differences,
    facts,
    unknown: expected.unknown,
    body: `AT${String(taxYear)} — the bank interest of ${String(incomeYear)} (real, updated to December, positive / negative) does not agree. The return uses the SII's figure:\n${lines.join("\n")}`,
  };
}

/**
 * Whether the bank paid out or renewed a deposit in each income year, so whether it has a certificate of it to give
 * (task `deposit_certificate_years`). The certificate is what the bank reports to the SII in DJ 1890, so only the SII
 * proves «no»: its pesos and payers are the app's, with no deposit among them. The bank's own cartolas do not: a
 * deposit opened before the first of them and renewed since leaves no line in any.
 */
export function depositCertificateYears({ bank, years }: DepositCertificateYearsRequest, today: string): DepositCertificateYearsResult {
  const paid = (year: number): DepositCertificateYearsResult["years"][number]["paid"] => {
    // The account's own rows may name no bank: they may be this one's.
    if (expectedBankInterest(year, today).deposits.some((d) => d.bank == null || d.bank === bank)) return "yes";
    const v = judgeBankInterest(year + 1, today);
    return v?.status === "agrees" && v.unknown.length === 0 && v.informants <= v.payers ? "no" : "unknown";
  };
  return { years: years.map((year) => ({ year, paid: paid(year) })) };
}

/** The tax years with a DJ 1890 on file, and those whose condition is open or closed by hand. */
export function bankInterestYears(): number[] {
  const informed = (db.prepare(`SELECT DISTINCT tax_year AS y FROM sii_informed_dj WHERE dj_code = 1890`).all() as { y: number }[]).map((r) => r.y);
  const told = [...openAppMessageKeys(KEY_PREFIX), ...acknowledgedConditionKeys(KEY_PREFIX)].map((k) => Number(k.slice(KEY_PREFIX.length)));
  return [...new Set([...informed, ...told])].sort((a, b) => a - b);
}

/** Judges the year and raises or resolves its condition; a DJ no longer on file ends it too. */
export function settleBankInterest(taxYear: number, today: string): BankInterestVerdict | null {
  const v = judgeBankInterest(taxYear, today);
  if (v == null || v.status === "agrees") resolveAppMessages(bankInterestConditionKey(taxYear));
  else if (v.status === "differs") raiseConditionOnce(v.key, v.title, v.body, { facts: v.facts });
  return v;
}
