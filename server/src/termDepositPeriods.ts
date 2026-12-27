/**
 * The term-deposit periods the ledger knows were paid, one per renewal: what the tax return reads of
 * the deposit account (`f22/bankInterest.ts`).
 *
 * - A deposit the documents book (`termDeposits.ts`) has the periods they state. Renewals no document
 *   states are a gap, listed in `unknown` and never made up as one long period.
 * - The account's own rows are paired by amount: a payout closes the open deposit whose principal is
 *   the payout less an interest row of that day (or, on a day with no interest row, the only one the
 *   payout covers). A payout that fits none, or several, is listed too.
 */
import type { DateWindow } from "./dateWindow.js";
import {
  RENEWAL_LENGTH_SLACK_DAYS,
  dayNumber,
  termDepositPlan,
  type HandDepositRow,
  type PlannedDeposit,
  type TermDepositPeriod,
} from "./termDeposits.js";
import { bankDayFrom } from "./termDepositLines.js";

export type PaidDepositPeriod = TermDepositPeriod & { bank: string | null };
/**
 * A stretch of a deposit whose interest nothing states: `payout`: it ran past its last stated day and
 * no payout is on file; `renewals`: it was paid out, and the renewals before are not stated;
 * `unmatched`: a payout or an interest row fits no deposit.
 */
export type UnknownDepositInterest = { reason: "payout" | "renewals" | "unmatched"; deposit_number: string | null; from: string; to: string | null };
export type TermDepositPeriods = { paid: PaidDepositPeriod[]; unknown: UnknownDepositInterest[] };

/** The periods the documents state of one booked deposit, and the stretches they do not. */
export function statedPeriods(d: PlannedDeposit, today: string): TermDepositPeriods {
  const { closed, opened_on } = d.schedule;
  const stated: TermDepositPeriod[] = (d.periods ?? []).map(({ start_on, end_on, principal, payout }) => ({ start_on, end_on, principal, payout }));
  for (const r of [d.opened, d.collected]) {
    if (!r) continue;
    const start_on = bankDayFrom(r.start_on);
    if (!stated.some((p) => p.start_on === start_on)) stated.push({ start_on, end_on: bankDayFrom(r.end_on), principal: r.principal, payout: r.payout });
  }
  stated.sort((a, b) => a.start_on.localeCompare(b.start_on));
  const out: TermDepositPeriods = { paid: [], unknown: [] };
  const unknown = (reason: UnknownDepositInterest["reason"], from: string, to: string | null) => out.unknown.push({ reason, deposit_number: d.number, from, to });
  let reached = bankDayFrom(opened_on);
  for (const p of stated) {
    if (closed && p.start_on >= closed.on) break;
    if (p.start_on > reached) unknown("renewals", reached, p.start_on);
    // The bank paid on another day than stated: the last period is the one that credit paid.
    const isLast = closed != null && p === stated.at(-1) && Math.abs(dayNumber(closed.on) - dayNumber(p.end_on)) <= RENEWAL_LENGTH_SLACK_DAYS;
    const paid = isLast && closed ? { ...p, end_on: closed.on, payout: closed.amount } : p;
    if (paid.end_on > today) return out;
    out.paid.push({ ...paid, bank: d.bank });
    reached = paid.end_on;
  }
  if (closed ? reached < closed.on : reached < today) unknown(closed ? "renewals" : "payout", reached, closed?.on ?? null);
  return out;
}

/** The periods the account's own rows state. */
export function handPeriods(rows: readonly HandDepositRow[], today: string): TermDepositPeriods {
  const out: TermDepositPeriods = { paid: [], unknown: [] };
  let open: { on: string; amount: number }[] = [];
  const unmatched = (on: string) => out.unknown.push({ reason: "unmatched", deposit_number: null, from: on, to: on });
  for (const day of [...new Set(rows.map((r) => r.on))].sort()) {
    if (day > today) break;
    const ofDay = rows.filter((r) => r.on === day);
    let interest = ofDay.filter((r) => r.interest);
    const dayHasInterest = interest.length > 0;
    for (const payout of ofDay.filter((r) => !r.interest && r.delta < 0)) {
      const paid = -payout.delta;
      const exact = open.filter((d) => d.amount === paid);
      const fits = dayHasInterest
        ? open.flatMap((d) => {
            const row = interest.find((i) => i.delta === paid - d.amount);
            return row ? [{ d, row }] : [];
          })
        : open.filter((d) => d.amount <= paid).map((d) => ({ d, row: null }));
      const found = fits.length > 0 ? fits : exact.map((d) => ({ d, row: null }));
      const hit = found[0];
      // Several of one day and amount are the same period, whichever is taken.
      if (!hit || found.some((f) => f.d.on !== hit.d.on || f.d.amount !== hit.d.amount)) {
        unmatched(day);
        continue;
      }
      open = open.filter((d) => d !== hit.d);
      interest = interest.filter((i) => i !== hit.row);
      out.paid.push({ start_on: hit.d.on, end_on: day, principal: hit.d.amount, payout: paid, bank: null });
    }
    if (interest.length > 0) unmatched(day);
    open.push(...ofDay.filter((r) => !r.interest && r.delta > 0).map((r) => ({ on: day, amount: r.delta })));
  }
  for (const d of open) out.unknown.push({ reason: "payout", deposit_number: null, from: d.on, to: null });
  return out;
}

const periodKey = (p: TermDepositPeriod): string => `${p.start_on}|${p.end_on}|${p.principal}|${p.payout}`;

/** Every period the ledger knows was paid by `today`, oldest payment first. */
export function termDepositPeriods(today: string): TermDepositPeriods {
  const plan = termDepositPlan(today);
  if (!plan) return { paid: [], unknown: [] };
  const booked = [...plan.leads, ...plan.booked].map((d) => statedPeriods(d, today));
  const hand = handPeriods(plan.others, today);
  // The account's own rows name no bank: a certified period does, else the only bank there is.
  const bankOf = new Map(plan.certified.map((p) => [periodKey(p), p.bank]));
  const only = plan.banks.length === 1 ? (plan.banks[0] ?? null) : null;
  return {
    paid: [...booked.flatMap((b) => b.paid), ...hand.paid.map((p) => ({ ...p, bank: bankOf.get(periodKey(p)) ?? only }))].sort((a, b) =>
      a.end_on.localeCompare(b.end_on)
    ),
    unknown: [...booked.flatMap((b) => b.unknown), ...hand.unknown],
  };
}

/** Whether the unknown stretch may have paid interest inside the window (a renewal pays on its last day). */
export function unknownTouches(u: UnknownDepositInterest, window: DateWindow, today: string): boolean {
  const through = window.throughYmd < today ? window.throughYmd : today;
  if (u.reason === "unmatched") return u.from >= window.fromYmd && u.from <= through;
  return u.from < through && (u.to ?? today) >= window.fromYmd;
}
