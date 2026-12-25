/**
 * The cuotas and prepayments a lender's readings and a person's confirmations add to a loan's ledger,
 * walked from the balance on file: the amount lent when the ledger opens with the loan, or that of
 * any later day it was started from.
 *
 * A lender may state one balance, the last, so a cuota's own balance is worked out, and is right only
 * if nothing else moved the debt. The walk goes from one stated balance to the next (a cuota's, a
 * prepayment's, or a reading's own). Between two of them it compares how much the debt fell with the
 * capital that is on file:
 *
 * - equal, within {@link WALK_TOLERANCE} and the rounding of each prepayment's document: all of it is written;
 * - more, and exactly one confirmed prepayment between them has no known capital, whose payment the
 *   difference is 90 to 100 % of (the rest is its interest and charge, `LEAST_CAPITAL_SHARE`): that is its capital;
 * - more, and several such prepayments could share it: what was paid before the day of the first of
 *   them is written, and that one needs the balance the lender states after it;
 * - anything else: nothing between the two is written. The place of what is missing is not known, so
 *   no balance in between is either.
 *
 * Only a prepayment a person confirmed (its bank debit) or typed, or one the lender's reading lists,
 * counts: a simulation is an offer, and with a bank line near it is a suggestion on the loan's page.
 * Months of grace can add their interest to the debt, by an amount no document states: the balance
 * after them is asked for, unless the figures prove it did not grow.
 *
 * A cuota and a prepayment of one day are taken in that order, which moves no balance at the end of the
 * day. Only a balance stated after such a prepayment tells the order; when both close, its capital has to.
 *
 * {@link planLoanFill} writes nothing.
 */
import { daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import type { MortgageFacts } from "nw-tracker-contracts";
import type { LoanFillStopDto } from "nw-tracker-contracts/dto";
import { isDeptoPrepagoCuota, loanToPaymentRate, type DeptoMortgageSheetRow } from "./deptoDividendosLedger.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { roundToCurrency } from "./displayUnits.js";
import { exactSimulationFee, feeAbove, knownFeeOf, prepaymentSimulation, waitingPrepayments, type CapitalDebit } from "./loanCapitalPayments.js";
import { loanFieldValue } from "./loanFieldStatements.js";
import { BALANCE_TOLERANCE, LEAST_CAPITAL_SHARE, LONGEST_CUOTA_GAP, writePrepaymentRow, type StatedSplit } from "./loanPrepaymentLedger.js";
import { dropStatedPrepayment, statedPrepayments, type StatedPrepayment } from "./loanStatedPrepayments.js";
import {
  MissingLenderRateError,
  capitalOfCuota,
  compareStored,
  storedCuotaOf,
  writeLenderCuota,
  type Difference,
  type HistoryRow,
  type LenderCurrencies,
} from "./mortgageLenderStatementApply.js";
import { numericCuota } from "./mortgagePaymentCompute.js";
import type { LenderReading } from "./mortgageWaitingReadings.js";

/** What years of cuotas, each rounded to the coin, miss a stated balance by; the most a cuota's own may be off (`mortgagePaymentCompute.ts`). */
const WALK_TOLERANCE = 0.005;

/** Two amounts of one day are one payment when only a bank's fee is between them. */
const SAME_PAYMENT_SHARE = 0.01;

type Prepayment = {
  type: "prepayment";
  day: string;
  /** What was paid, without the bank's fee. */
  amount: number;
  fee: number;
  /** What it took off the debt, when something states it. */
  capital: number | null;
  balanceAfter: number | null;
  split: StatedSplit | null;
  debit: CapitalDebit | null;
  simulationId: number | null;
  statedId: number | null;
  origin: "manual" | "import";
};
type Cuota = { type: "cuota"; day: string; row: HistoryRow; reading: LenderReading; capital: number; balanceAfter: number | null };
type FillEvent = Cuota | Prepayment;
type Step = { event: FillEvent; before: number; after: number; derived: boolean };

export type LoanFillPlan = { steps: Step[]; stop: LoanFillStopDto | null };

const ofPrepayment = (e: FillEvent): e is Prepayment => e.type === "prepayment";
const unknownCapital = (e: FillEvent): e is Prepayment => e.type === "prepayment" && e.capital == null;

function rateOf(currencies: LenderCurrencies, day: string): number {
  const rate = loanToPaymentRate(currencies.loan, currencies.payment, day);
  if (rate == null) throw new MissingLenderRateError(`no ${currencies.loan} rate in ${currencies.payment} on file on or before ${day}`);
  return rate;
}

/** The figures given for a prepayment, by a person or a lender's document. */
type Figures = { day: string; amount: number; capital: number | null; capitalLoan: number | null; balanceAfter: number | null; split: StatedSplit | null };

const figuresOfPerson = (s: StatedPrepayment): Figures => ({ day: s.paidOn, amount: s.amount, capital: s.split?.capital ?? null, capitalLoan: null, balanceAfter: s.balanceAfter, split: s.split });
function figuresOfLender(p: NonNullable<MortgageFacts["prepayments"]>[number]): Figures {
  if (p.paid_on === undefined || p.amount === undefined) throw new Error("a lender's prepayment without its day or amount");
  const { capital, interest, charge } = p;
  return {
    day: p.paid_on, amount: p.amount, capital: capital ?? null, capitalLoan: p.capital_loan ?? null, balanceAfter: p.balance_after ?? null,
    split: capital !== undefined && interest !== undefined ? { capital, interest, charge: charge ?? 0 } : null,
  };
}

/** The prepayments that wait for the ledger: confirmed debits, each with the figures given for it, then the ones given with no debit. */
function pendingPrepayments(loanId: number, ledger: readonly DeptoMortgageSheetRow[], listed: readonly Figures[], currencies: LenderCurrencies): Prepayment[] {
  const given = [
    ...statedPrepayments(loanId).map((s) => ({ figures: figuresOfPerson(s), statedId: s.id as number | null, flowId: s.flowId, origin: "manual" as const })),
    ...listed.map((figures) => ({ figures, statedId: null, flowId: null, origin: "import" as const })),
  ].filter((g) => g.flowId != null || !ledger.some((r) => isDeptoPrepagoCuota(r.cuota) && r.occurred_on === g.figures.day && Math.abs(r.pago_clp - g.figures.amount) <= SAME_PAYMENT_SHARE * g.figures.amount));
  const capitalOf = (f: Figures): number | null => f.capitalLoan ?? (f.capital == null ? null : f.capital / rateOf(currencies, f.day));
  const taken = new Set<(typeof given)[number]>();
  const debits = waitingPrepayments(loanId);
  const pays = (g: (typeof given)[number], debit: CapitalDebit): boolean =>
    g.flowId == null && (g.figures.day === debit.occurredOn || g.figures.day === debit.postedOn) && feeAbove(debit, g.figures.amount) != null;
  /** The figures given for a debit by name, else the only ones it can be, when it is also the only debit they can be. */
  const figuresFor = (debit: CapitalDebit): (typeof given)[number] | undefined => {
    const named = given.find((g) => g.flowId === debit.flowId);
    if (named) return named;
    const [only, ...more] = given.filter((g) => pays(g, debit));
    return only && more.length === 0 && debits.filter((d) => pays(only, d.debit)).length === 1 ? only : undefined;
  };
  const confirmed = debits.map(({ debit, simulationId }): Prepayment => {
    const own = figuresFor(debit);
    const base = { type: "prepayment" as const, day: debit.occurredOn, debit, simulationId, origin: "manual" as const };
    if (own) {
      taken.add(own);
      const { figures: f } = own;
      return { ...base, amount: f.amount, fee: debit.amount - f.amount, capital: capitalOf(f), balanceAfter: f.balanceAfter, split: f.split, statedId: own.statedId };
    }
    const simulation = simulationId == null ? null : prepaymentSimulation(simulationId);
    const fee = simulation ? exactSimulationFee(debit, simulation) : null;
    if (simulation && fee != null) {
      const split = { capital: simulation.capital, interest: simulation.interest, charge: simulation.commission };
      return { ...base, amount: debit.amount - fee, fee, capital: simulation.capital_loan, balanceAfter: null, split, statedId: null };
    }
    const known = knownFeeOf(debit);
    return { ...base, amount: debit.amount - known, fee: known, capital: null, balanceAfter: null, split: null, statedId: null };
  });
  const loose = given
    .filter((g) => !taken.has(g) && g.flowId == null)
    .map(({ figures: f, statedId, origin }): Prepayment => ({
      type: "prepayment", day: f.day, amount: f.amount, fee: 0, capital: capitalOf(f), balanceAfter: f.balanceAfter, split: f.split, debit: null, simulationId: null, statedId, origin,
    }));
  return [...confirmed, ...loose];
}

/** What stops a walk between two stated balances, before it is put in the stop's words. */
type Verdict = { steps: Step[]; stop: Omit<LoanFillStopDto, "loan_currency"> | null };

type Segment = {
  events: readonly FillEvent[];
  start: number;
  end: number;
  from: string;
  to: string;
  /** Months of grace came before it, and nothing says what was owed after them. */
  graceUnknown: boolean;
  /** No cuota is missing among the ones listed. */
  complete: boolean;
};

function walk(s: Segment, currencies: LenderCurrencies): Verdict {
  const round = (v: number) => roundToCurrency(v, currencies.loan);
  const stop = (kind: LoanFillStopDto["kind"], over: Partial<LoanFillStopDto> = {}): Verdict => ({
    steps: [],
    stop: { kind, from_on: s.from, to_on: s.to, amount: null, payment_on: null, detail: null, ...over },
  });
  const known = s.events.reduce((sum, e) => sum + (e.capital ?? 0), 0);
  const unexplained = s.start - known - s.end;
  const documents = s.events.filter((e) => ofPrepayment(e) && e.capital != null).length;
  const tolerance = WALK_TOLERANCE + documents * BALANCE_TOLERANCE + 1e-9;
  const open = s.events.filter(unknownCapital);
  const paid = open.reduce((sum, e) => sum + e.amount / rateOf(currencies, e.day), 0);

  if (open.length === 0) {
    if (Math.abs(unexplained) <= tolerance) return { steps: steps(s, round), stop: null };
    // The debt after the grace is what the figures leave, if no prepayment is missing: a person confirms it.
    if (s.graceUnknown && unexplained < 0) return stop("grace", { amount: round(s.start - unexplained) });
    return s.complete ? stop("unexplained", { amount: round(unexplained) }) : stop("missing_cuotas");
  }
  if (s.graceUnknown) return stop("grace");
  if (!s.complete) return stop("missing_cuotas");
  if (unexplained > paid + tolerance || unexplained < paid * LEAST_CAPITAL_SHARE - tolerance) return stop("unexplained", { amount: round(unexplained) });
  const [first, ...others] = open;
  if (!first) throw new Error("a loan fill lost its open prepayment");
  if (others.length === 0) return { steps: steps({ ...s, events: s.events.map((e) => (e === first ? { ...first, capital: unexplained } : e)) }, round), stop: null };
  // Not the cuota of its own day: the balance asked for can be from before that cuota or after it.
  const before = s.events.filter((e) => e.day < first.day);
  let balance = s.start;
  const written = before.map((event): Step => {
    const from = balance;
    balance = round(from - (event.capital ?? 0));
    return { event, before: from, after: balance, derived: true };
  });
  return { ...stop("prepayment", { payment_on: first.day, amount: null, from_on: before.at(-1)?.day ?? s.from }), steps: written };
}

/**
 * The balances of a segment that closes: forward from its start up to the first prepayment, and back
 * from its end after it, so what the roundings add up to falls on the prepayment (its own document
 * rounds more), or on the first cuota when there is none.
 */
function steps(s: Segment, round: (v: number) => number): Step[] {
  const pivot = Math.max(0, s.events.findIndex(ofPrepayment));
  const after: number[] = [];
  let forward = s.start;
  for (const e of s.events.slice(0, pivot)) after.push((forward = round(forward - (e.capital ?? 0))));
  let back = s.end;
  const tail: number[] = [];
  for (const e of s.events.slice(pivot).reverse()) {
    tail.unshift(back);
    back = round(back + (e.capital ?? 0));
  }
  after.push(...tail);
  return s.events.map((event, i) => ({ event, before: i === 0 ? s.start : (after[i - 1] ?? s.start), after: after[i] ?? s.end, derived: i < s.events.length - 1 }));
}

/** Paid cuotas of every reading, each as the newest one states it. */
function mergedCuotas(readings: readonly LenderReading[]): { row: HistoryRow; reading: LenderReading }[] {
  const byNumber = new Map<number, { row: HistoryRow; reading: LenderReading }>();
  for (const reading of readings) for (const row of reading.payload.history) if (row.status === "paid") byNumber.set(row.cuota, { row, reading });
  return [...byNumber.values()].sort((a, b) => a.row.cuota - b.row.cuota);
}

/** What the loan's readings (oldest first) and pending prepayments add to its ledger, and where that stops. */
export function planLoanFill(loanId: number, readings: readonly LenderReading[]): LoanFillPlan {
  const ledger = deptoLedgerForLoan(loanId);
  const [opening] = ledger;
  const newest = ledger.filter((r) => r.credito_restante_uf != null).at(-1);
  if (!opening || newest?.credito_restante_uf == null) throw new Error(`loan ${loanId} has no ledger to fill`);
  const currencies: LenderCurrencies = { loan: opening.loan_currency, payment: opening.payment_currency };
  const stopped = (stop: Omit<LoanFillStopDto, "loan_currency">): LoanFillPlan => ({ steps: [], stop: { ...stop, loan_currency: currencies.loan } });
  const differs = (day: string, detail: string) => stopped({ kind: "differs", from_on: newest.occurred_on, to_on: day, amount: null, payment_on: null, detail });
  const other = readings.find((r) => r.currencies.loan !== currencies.loan || r.currencies.payment !== currencies.payment);
  if (other) return differs(other.balanceOn, `the lender states the loan in ${other.currencies.loan}/${other.currencies.payment}, and it is on file in ${currencies.loan}/${currencies.payment}`);

  const listed = mergedCuotas(readings);
  const paying = listed.filter(({ row }) => row.total_pesos !== 0);
  const contradiction = paying.flatMap(({ row }) => {
    const stored = storedCuotaOf(ledger, row);
    return stored ? compareStored(row, stored, null) : [];
  });
  const [first] = contradiction;
  if (first) return differs(paying.find((p) => p.row.cuota === first.cuota)?.row.paid_on ?? newest.occurred_on, differenceText(contradiction));
  const open = paying.filter(({ row }) => (row.paid_on ?? "") > opening.occurred_on && !storedCuotaOf(ledger, row));
  const behind = open.find(({ row }) => (row.paid_on ?? "") < newest.occurred_on);
  if (behind) return differs(behind.row.paid_on ?? "", `cuota ${behind.row.cuota} was paid before the ledger's last payment (${newest.cuota}, ${newest.occurred_on}) and is not in it`);

  const cuotas = open.map(({ row, reading }): Cuota => ({
    type: "cuota", day: row.paid_on ?? "", row, reading,
    capital: roundToCurrency(capitalOfCuota(row, currencies), currencies.loan),
    balanceAfter: reading.balanceAfter.get(row.cuota) ?? null,
  }));
  const lenderList = readings.flatMap((r) => (r.facts.prepayments ? [r.facts.prepayments] : [])).at(-1) ?? [];
  const prepayments = pendingPrepayments(loanId, ledger, lenderList.map(figuresOfLender).filter((f) => f.day > opening.occurred_on), currencies);
  const late = prepayments.find((p) => p.day < newest.occurred_on);
  if (late) return differs(newest.occurred_on, `the prepayment of ${late.day} was paid before the ledger's last payment (${newest.cuota}, ${newest.occurred_on}) and is not in it`);
  const graceful = !ledger.some((r) => numericCuota(r.cuota) != null) && listed.some(({ row }) => row.total_pesos === 0 && (row.paid_on ?? row.due_on) > opening.occurred_on && row.cuota < (cuotas[0]?.row.cuota ?? 0));
  const afterGrace = graceful ? loanFieldValue(loanId, "loan.balance_after_grace") : null;
  const numbers = new Set([...listed.map(({ row }) => row.cuota), ...ledger.map((r) => numericCuota(r.cuota)).filter((n) => n != null)]);
  // The first cuota of the loan has none before it; what was paid by the day the ledger opens is in its opening balance.
  const complete = cuotas.every(({ row }) => row.cuota === 1 || numbers.has(row.cuota - 1));

  const base = {
    readings, currencies, complete, graceUnknown: graceful && !afterGrace, from: newest.occurred_on,
    start: typeof afterGrace?.value === "number" ? afterGrace.value : newest.credito_restante_uf,
  };
  const eitherOrder = prepayments.filter((p) => p.balanceAfter != null && cuotas.some((c) => c.day === p.day));
  const inOrder = (first: readonly Prepayment[]): FillEvent[] => {
    const rank = (e: FillEvent) => (e.type === "cuota" ? 1 : first.includes(e) ? 0 : 2);
    return [...cuotas, ...prepayments].sort((a, b) => a.day.localeCompare(b.day) || rank(a) - rank(b) || (a.type === "cuota" && b.type === "cuota" ? a.row.cuota - b.row.cuota : 0));
  };
  const plans = subsets(eitherOrder).map((first) => planOf({ ...base, events: inOrder(first) }));
  const furthest = Math.max(...plans.map((p) => p.steps.length));
  const [best, ...rivals] = plans.filter((p) => p.steps.length === furthest);
  if (!best) throw new Error("a loan fill made no plan");
  const agreed = best.steps.findIndex((step, i) => rivals.some((r) => r.steps[i]?.event !== step.event || r.steps[i]?.after !== step.after));
  if (agreed < 0) return best;
  const unsure = best.steps[agreed]?.event.day ?? newest.occurred_on;
  return {
    steps: best.steps.slice(0, agreed),
    stop: { kind: "order", from_on: unsure, to_on: unsure, amount: null, payment_on: unsure, detail: null, loan_currency: currencies.loan },
  };
}

/** Every choice of some of `items`, none first; past three the first ones only, which leaves the default order for the rest. */
function subsets<T>(items: readonly T[]): T[][] {
  return items.slice(0, 3).reduce<T[][]>((all, item) => [...all, ...all.map((s) => [...s, item])], [[]]);
}

type Walkable = {
  events: readonly FillEvent[];
  readings: readonly LenderReading[];
  currencies: LenderCurrencies;
  start: number;
  from: string;
  graceUnknown: boolean;
  complete: boolean;
};

/** The walk over events in one order. */
function planOf({ events, readings, currencies, complete, graceUnknown, ...first }: Walkable): LoanFillPlan {
  const anchors = statedBalances(events, readings);
  const plan: LoanFillPlan = { steps: [], stop: null };
  let at = 0;
  let balance = first.start;
  let from = first.from;
  let failed: Verdict | null = null;
  for (const anchor of anchors) {
    const segment = events.slice(at, anchor.count);
    if (segment.length === 0) continue;
    const to = segment.at(-1)?.day ?? from;
    const verdict = walk({ events: segment, start: balance, end: anchor.balance, from, to, graceUnknown: graceUnknown && at === 0, complete }, currencies);
    if (verdict.stop) {
      failed ??= verdict;
      // A portal can lag behind a payment: a later reading may close over the one that did not.
      if (anchor.firm) break;
      continue;
    }
    failed = null;
    plan.steps.push(...verdict.steps);
    at = anchor.count;
    balance = anchor.balance;
    from = to;
  }
  if (failed?.stop) return { steps: [...plan.steps, ...failed.steps], stop: { ...failed.stop, loan_currency: currencies.loan } };
  // After the last stated balance: a prepayment whose figures are known stands by itself; one without them waits for the next reading.
  for (const event of events.slice(at)) {
    if (event.type === "cuota") {
      const detail = `cuota ${event.row.cuota} is listed as paid, and no balance the lender states counts it`;
      return { ...plan, stop: { kind: "differs", from_on: from, to_on: event.day, amount: null, payment_on: null, detail, loan_currency: currencies.loan } };
    }
    const after = event.balanceAfter ?? (event.capital == null ? null : roundToCurrency(balance - event.capital, currencies.loan));
    if (after == null || daysBetweenIso(from, event.day) > LONGEST_CUOTA_GAP) break;
    if (!plausibleDrop(event, balance - after, currencies)) {
      return { ...plan, stop: { kind: "unexplained", from_on: from, to_on: event.day, amount: roundToCurrency(balance - after, currencies.loan), payment_on: event.day, detail: null, loan_currency: currencies.loan } };
    }
    plan.steps.push({ event, before: balance, after, derived: event.balanceAfter == null });
    balance = after;
    from = event.day;
  }
  return plan;
}

/** Whether a prepayment can have taken `drop` off the debt: most of what was paid, and no more. */
function plausibleDrop(p: Prepayment, drop: number, currencies: LenderCurrencies): boolean {
  const paid = p.amount / rateOf(currencies, p.day);
  return drop <= paid + BALANCE_TOLERANCE && drop >= paid * LEAST_CAPITAL_SHARE - BALANCE_TOLERANCE;
}

type Anchor = { count: number; balance: number; firm: boolean };

/** The stated balances the walk has to pass through: how many events each one counts. A payment's own is `firm`; a reading's may lag. */
function statedBalances(events: readonly FillEvent[], readings: readonly LenderReading[]): Anchor[] {
  const byCount = new Map<number, Anchor>();
  for (const r of readings) {
    const last = r.payload.credit.last_paid_cuota ?? Math.max(0, ...r.payload.history.filter((h) => h.status === "paid").map((h) => h.cuota));
    const counted = events.filter((e) => e.day <= r.balanceOn);
    // A reading that says its balance counts fewer cuotas than were paid by its day is of no one place.
    if (counted.some((e) => e.type === "cuota" && e.row.cuota > last)) continue;
    byCount.set(counted.length, { count: counted.length, balance: r.payload.credit.balance_uf, firm: false });
  }
  events.forEach((e, i) => {
    if (e.balanceAfter != null) byCount.set(i + 1, { count: i + 1, balance: e.balanceAfter, firm: true });
  });
  return [...byCount.values()].filter((a) => a.count > 0).sort((a, b) => a.count - b.count);
}

const differenceText = (d: readonly Difference[]): string => d.map((x) => `cuota ${x.cuota} ${x.field}: lender ${x.lender}, ledger ${x.ledger}`).join("; ");

/** A step the ledger refuses after the plan took it: the whole fill goes back, with why. */
export class LoanFillRefused extends Error {}

/** Writes a plan's steps, in order. */
export function writeLoanFill(loanId: number, plan: LoanFillPlan): void {
  for (const { event, before, after, derived } of plan.steps) {
    if (event.type === "cuota") {
      const { reading, row } = event;
      const written = writeLenderCuota(reading.payload, loanId, row, { before, after, derived, chainTolerance: WALK_TOLERANCE + 1e-9 }, reading.currencies);
      if ("differences" in written) throw new LoanFillRefused(differenceText(written.differences));
      continue;
    }
    const { debit } = event;
    writePrepaymentRow(loanId, debit ?? { occurredOn: event.day, amount: event.amount }, {
      fee: debit ? event.fee : 0, split: event.split, balance: after, balanceDerived: derived, simulationId: event.simulationId, origin: event.origin,
    });
    if (event.statedId != null) dropStatedPrepayment(loanId, event.statedId);
  }
}

/** A stop, for the condition's text. The page words the same fields itself. */
export function loanFillStopText(stop: LoanFillStopDto): string {
  const unit = stop.loan_currency.toUpperCase();
  const span = `between ${stop.from_on} and ${stop.to_on}`;
  switch (stop.kind) {
    case "unexplained":
      return (
        `The debt fell by ${Math.abs(stop.amount ?? 0)} ${unit} ${(stop.amount ?? 0) < 0 ? "less" : "more"} ${span} than the cuotas and confirmed prepayments explain, so nothing in between was written. ` +
        `If a prepayment is missing, confirm its bank debit on the loan's page, or type it there.`
      );
    case "prepayment":
      return `Several prepayments share what the debt fell by up to ${stop.to_on}: on the loan's page, enter the balance the lender states after the one of ${stop.payment_on}, and the cuotas after it follow.`;
    case "order":
      return `The prepayment of ${stop.payment_on} was paid on a cuota's day, and the balance given for it fits before that cuota and after it: on the loan's page, enter with the balance how the prepayment split.`;
    case "grace":
      return (
        `The loan had months of grace, and the lender does not state what was owed after them: on the loan's page, enter the debt when the first cuota was due.` +
        (stop.amount == null ? "" : ` With no prepayment missing it was ${stop.amount} ${unit}.`)
      );
    case "missing_cuotas":
      return `Cuotas paid ${span} are in no reading of the lender, so the ones after them cannot be placed. A reading that lists them completes the ledger, or log them on the loan's page.`;
    case "differs":
      return `The lender's figures do not agree with the ledger: ${stop.detail}.`;
  }
}
