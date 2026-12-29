/**
 * What was read off a payslip as the form a person sees, and what keeps it from being booked without them. Sums
 * decide, and no sum shows two amounts exchanged on one side, so the amounts the law ties to the pay (AFP, health,
 * unemployment) are held to it too: one that is off is asked about, never corrected.
 */
import {
  clPayslipLineKind,
  normalizePayslipLabel,
  payslipHaberIsTaxable,
  PAYSLIP_COMPUTED_TOTALS,
  type ClPayslip,
  type ClPayslipLineKind,
  type PayslipDraft,
  type PayslipForm,
  type PayslipProblem,
  type PayslipProblemCode,
} from "nw-tracker-contracts";
import { normalizeRut } from "nw-tracker-contracts/formats/identifiers";
import type { ColumnReading, PayslipReading } from "./payslipReading.js";

export type DraftForm = PayslipDraft["form"];

/** What a person has said that later payslips are read with (`payslipFiles.ts` keeps it). */
export type PayslipAnswers = { worker_rut?: string; labels: readonly LabelAnswer[] };
export type LabelAnswer = { employer: string; side: "haber" | "descuento"; label: string; kind: ClPayslipLineKind };

type Employer = { employer_name: string | null; employer_rut: string | null };
const employerName = (e: Employer): string => normalizePayslipLabel(e.employer_name ?? "").replace(/[^a-z0-9]+/g, " ").trim();
/** What an answer about an employer's labels is kept under: its RUT, else its name. */
export const employerKey = (e: Employer): string => (e.employer_rut ? normalizeRut(e.employer_rut) : employerName(e));
/** By their RUTs where both are known: one typed by hand may have none. */
export const sameEmployer = (a: Employer, b: Employer): boolean =>
  a.employer_rut && b.employer_rut ? normalizeRut(a.employer_rut) === normalizeRut(b.employer_rut) : employerName(a) === employerName(b);

/** A label for comparison: «Préstamo cuota 3 de 12» is next month's «cuota 4 de 12». */
export const labelKey = (label: string): string => normalizePayslipLabel(label).replace(/\d[\d.,]*/g, "#");

/** What each line is: the table's word, else the person's for this employer. */
function kindOf(line: { side: "haber" | "descuento"; label: string }, employer: string, answers: PayslipAnswers): ClPayslipLineKind | null {
  const said = answers.labels.find((a) => a.employer === employer && a.side === line.side && a.label === labelKey(line.label));
  return said?.kind ?? clPayslipLineKind(line.side, line.label);
}

export function draftFormOf({ columns: c, known: k }: Pick<PayslipReading, "columns" | "known">, answers: PayslipAnswers): DraftForm {
  const form = {
    period_month: k?.period_month ?? c.period_month,
    employer_name: k?.employer_name ?? c.employer_name,
    employer_rut: k?.employer_rut ?? c.employer_rut,
    kind: k?.earning_type ?? c.kind,
    pension_fund: k?.pension_fund ?? c.pension_fund,
    health_provider: c.health_provider,
    taxable_base: k ? k.total_imponible_clp : c.taxable_base,
    total_earnings: k ? k.total_haberes_clp : c.total_earnings,
    total_deductions: k ? k.total_descuentos_clp : c.total_deductions,
    net_pay: k?.liquido_clp ?? c.net_pay,
  };
  const employer = employerKey(form);
  const lines = (k?.lines ?? c.lines).map(({ side, section, label, amount }) => ({ side, section, label, amount, kind: kindOf({ side, label }, employer, answers) }));
  return { ...form, lines };
}

type FormLine = DraftForm["lines"][number];
const sumOf = (lines: readonly FormLine[], which: (l: FormLine) => boolean) => lines.filter(which).reduce((s, l) => s + l.amount, 0);
const ofKinds = (...kinds: ClPayslipLineKind[]) => (l: FormLine) => l.kind !== null && kinds.includes(l.kind);
const taxableSum = (lines: readonly FormLine[]) => sumOf(lines, payslipHaberIsTaxable);

/** The mandatory tenth plus any commission an AFP has charged since 2008. */
const PENSION_RATE = { from: 0.1, to: 0.13 };
const HEALTH_RATE = 0.07;
const UNEMPLOYMENT_RATE = 0.006;
/** Pesos of rounding. */
const SLACK = 2;
/** The pension cap has been above this many UF since it exists: a printed base below the taxable pay is that cap or a misreading. */
const LOWEST_CAP_UF = 60;

/** The AFP's whole rate has two decimals of a percent (11,44 %), so a pension is one of few amounts for its base: a wrong digit in either is not among them. */
function pensionIsARate(pension: number, base: number): boolean {
  const rate = Math.round((pension / base) * 10_000);
  return base > 0 && Math.abs((base * rate) / 10_000 - pension) <= SLACK;
}
const pensionFits = (pension: number, base: number) => pension >= base * PENSION_RATE.from - SLACK && pension <= base * PENSION_RATE.to + SLACK;

/**
 * Whether the readers can tell the tenth a pension saves from its AFP's commission. With no base stated the pay is
 * taken for it, which holds only when the pension is a rate of it: above the pension cap the base has to be said.
 */
function pensionSplits(pension: number, form: DraftForm): boolean {
  if (form.taxable_base !== null) return pension >= form.taxable_base * PENSION_RATE.from - SLACK;
  const pay = taxableSum(form.lines);
  return pensionFits(pension, pay) && pensionIsARate(pension, pay);
}

/** The printed figures the form's lines do not add up to: `earnings`, `deductions`, `net`. */
function formSums(form: DraftForm): string[] {
  const earnings = sumOf(form.lines, (l) => l.side === "haber");
  const deductions = sumOf(form.lines, (l) => l.side === "descuento");
  return [
    ...(form.total_earnings !== null && form.total_earnings !== earnings ? ["earnings"] : []),
    ...(form.total_deductions !== null && form.total_deductions !== deductions ? ["deductions"] : []),
    ...(form.net_pay !== null && form.net_pay !== earnings - deductions ? ["net"] : []),
  ];
}

const problem = (code: PayslipProblemCode, items: string[] = []): PayslipProblem => ({ code, items });

/** What a person's own word does not settle: the form is not booked with any of these. */
export function formFaults(form: DraftForm): PayslipProblem[] {
  const off = formSums(form);
  const unknown = form.lines.filter((l) => l.kind === null).map((l) => l.label);
  const pension = sumOf(form.lines, ofKinds("pension"));
  return [
    ...(form.lines.length === 0 ? [problem("no_lines")] : []),
    ...(off.length > 0 ? [problem("sums", off)] : []),
    ...(form.net_pay === null ? [problem("no_net")] : []),
    ...(form.period_month === null ? [problem("no_period")] : []),
    ...(form.employer_name === null ? [problem("no_employer")] : []),
    ...(unknown.length > 0 ? [problem("unknown_lines", unknown)] : []),
    ...(pension !== 0 && form.kind === "salary" && form.pension_fund === null ? [problem("no_pension_fund")] : []),
    ...(pension !== 0 && !pensionSplits(pension, form) ? [problem("taxable_base")] : []),
  ];
}

/** Less than three days of the minimum wage: figures of another currency. */
const LEAST_PAY = 50_000;

/** The lines whose amounts the law gives and that are not near it. */
function oddAmounts(form: DraftForm): string[] {
  if (form.kind !== "salary") return [];
  const pay = taxableSum(form.lines);
  const base = form.taxable_base ?? pay;
  const labels = (which: (l: FormLine) => boolean) => form.lines.filter(which).map((l) => l.label);
  const pensionLines = ofKinds("pension");
  // What an Isapre charges above the legal part has its own line: the legal part alone reaches it.
  const healthLines = ofKinds("health");
  const unemploymentLines = ofKinds("unemployment");
  // Fonasa takes the 7 % and no more; a gratificación is a part of the pay it comes with.
  const fonasa = form.health_provider === "fonasa" && !form.lines.some(ofKinds("health_additional"));
  const bonus = ofKinds("gratification");
  const pension = sumOf(form.lines, pensionLines);
  const unemployment = sumOf(form.lines, unemploymentLines);
  return [
    ...(pay > 0 && pay < LEAST_PAY ? labels(ofKinds("base_salary")) : []),
    ...(pension !== 0 && !(pensionFits(pension, base) && pensionIsARate(pension, base)) ? labels(pensionLines) : []),
    ...(pension !== 0 && sumOf(form.lines, healthLines) < base * HEALTH_RATE - SLACK ? labels(healthLines) : []),
    ...(pension !== 0 && fonasa && sumOf(form.lines, healthLines) > base * HEALTH_RATE + SLACK ? labels(healthLines) : []),
    ...(sumOf(form.lines, bonus) > sumOf(form.lines, ofKinds("base_salary")) && form.lines.some(ofKinds("base_salary")) ? labels(bonus) : []),
    ...(unemployment !== 0 && (unemployment < Math.min(base, pay) * UNEMPLOYMENT_RATE - SLACK || unemployment > pay * UNEMPLOYMENT_RATE + SLACK) ? labels(unemploymentLines) : []),
  ];
}

const FIGURES: Record<string, string> = { "haber:": "earnings", "haber:imponible": "taxable", "haber:no_imponible": "not_taxable", "descuento:": "deductions", "descuento:legal": "legal", "descuento:other": "other", net: "net" };
const figureOf = (key: string): string => FIGURES[key.replace(/ printed twice$/, "")] ?? key;

/** Why a payslip that was read is not booked by itself; none: it is. Whose it is comes apart (`whosePayslip`). */
export function readingProblems({ columns: c, known: k }: Pick<PayslipReading, "columns" | "known">, form: DraftForm): PayslipProblem[] {
  const faults = formFaults(form);
  const has = (code: PayslipProblemCode) => faults.some((p) => p.code === code);
  const reader = k
    ? []
    : c.problems
        .filter((code) => !has(code) || code === "sums")
        .map((code) => problem(code, code === "sums" ? c.disagreements.map(figureOf) : code === "unread_amount" ? c.unread_amounts : []));
  const pay = taxableSum(form.lines);
  const capped = form.taxable_base !== null && form.taxable_base < pay && (c.uf === null || form.taxable_base >= LOWEST_CAP_UF * c.uf);
  const baseFits = form.taxable_base === null || form.taxable_base === pay || capped;
  const odd = has("sums") ? [] : oddAmounts(form);
  const figures = [form.total_earnings, form.total_deductions, form.net_pay].filter((v) => v !== null).length;
  const all = [
    ...reader,
    ...faults.filter((p) => p.code !== "sums" || !reader.some((r) => r.code === "sums")),
    ...(figures < 2 && form.lines.length > 0 && form.net_pay !== null ? [problem("few_totals")] : []),
    ...(!baseFits && form.kind === "salary" && !has("sums") && !has("taxable_base") ? [problem("taxable_base")] : []),
    ...(odd.length > 0 ? [problem("odd_amounts", odd)] : []),
  ];
  return c.problems.includes("no_text") ? [problem("no_text")] : all;
}

/**
 * By the worker's RUT it prints; `unsaid`: it prints none, several with nothing to tell them apart (a representative
 * signs too), or nobody has said whose it should be.
 */
export function whosePayslip(c: Pick<ColumnReading, "worker_rut">, owner: string | undefined): "owner" | "another" | "unsaid" {
  if (owner === undefined) return "unsaid";
  const same = (rut: string) => normalizeRut(rut) === normalizeRut(owner);
  if (c.worker_rut === null) return "unsaid";
  return same(c.worker_rut) ? "owner" : "another";
}

/** The form as `employment.payslips` states it, the totals it does not print summed from its lines and named. */
export function payslipOfForm(
  form: PayslipForm,
  { document, entry, uf = null, utm = null, notTaxablePrinted = null }: { document: string; entry: NonNullable<ClPayslip["entry"]>; uf?: number | null; utm?: number | null; notTaxablePrinted?: number | null }
): ClPayslip {
  const { lines } = form;
  const earnings = sumOf(lines, (l) => l.side === "haber");
  const notTaxable = sumOf(lines, (l) => l.side === "haber" && !payslipHaberIsTaxable(l));
  const allowance = (word: RegExp) => (l: FormLine) => l.kind === "allowance" && word.test(normalizePayslipLabel(l.label));
  const orNull = (n: number) => (n === 0 ? null : n);
  // A salary with no such line deducted none; a finiquito may only not say.
  const taken = (...kinds: ClPayslipLineKind[]) => (form.kind === "salary" ? sumOf(lines, ofKinds(...kinds)) : orNull(sumOf(lines, ofKinds(...kinds))));
  const deducted = sumOf(lines, (l) => l.side === "descuento");
  const named = sumOf(lines, ofKinds("pension", "health", "health_additional", "income_tax", "unemployment", "voluntary_pension"));
  const needsBase = form.kind === "salary" || lines.some((l) => l.kind === "pension");
  const computed: Record<(typeof PAYSLIP_COMPUTED_TOTALS)[number], boolean> = {
    taxable_base: form.taxable_base === null && needsBase,
    non_taxable_total: notTaxablePrinted !== notTaxable,
    total_earnings: form.total_earnings === null,
    total_deductions: form.total_deductions === null,
  };
  return {
    jurisdiction: "cl",
    pay_period: "monthly",
    document,
    period_month: form.period_month,
    employer: { name: form.employer_name, rut: form.employer_rut },
    pay_period_label: null,
    kind: form.kind,
    pension_fund: form.pension_fund,
    health_provider: form.health_provider,
    entry,
    computed_totals: PAYSLIP_COMPUTED_TOTALS.filter((t) => computed[t]),
    earnings: {
      base_salary: orNull(sumOf(lines, ofKinds("base_salary"))),
      meal_allowance: orNull(sumOf(lines, allowance(/colacion/))),
      transport_allowance: orNull(sumOf(lines, allowance(/movilizacion/))),
      bonus: orNull(sumOf(lines, ofKinds("gratification"))),
      taxable_total: form.taxable_base ?? (needsBase ? taxableSum(lines) : null),
      non_taxable_total: notTaxable,
      total: earnings,
    },
    deductions: {
      pension: taken("pension"),
      health: taken("health", "health_additional"),
      income_tax: taken("income_tax"),
      unemployment_insurance: taken("unemployment"),
      voluntary_pension: taken("voluntary_pension"),
      other: deducted - named,
      total: deducted,
    },
    net_pay: form.net_pay,
    // The table decides again what it knows: only a person's word travels.
    lines: lines.map(({ kind, ...l }, position) => ({ position, ...l, ...(clPayslipLineKind(l.side, l.label) === kind ? {} : { kind }) })),
    indices: { uf, utm, pension_cap_uf: null, unemployment_cap_uf: null },
  };
}
