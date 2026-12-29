/**
 * The payslip form: what was read (or nothing, for one typed by hand) as text fields, the sums a person has to make
 * hold, and the body it becomes. The server's schema and the ingest service hold it to the same sums again.
 */
import { CL_PAYSLIP_LINE_KINDS, PAYSLIP_DESCUENTO_KINDS, PAYSLIP_HABER_KINDS, type ClPayslipLineKind } from "nw-tracker-contracts/payslipLineKinds";
import { rutVerifierHolds } from "nw-tracker-contracts/formats/identifiers";
import type { PayslipForm, PayslipPageDraft } from "nw-tracker-contracts/payslipUpload";
import { formatNumberInput, parseNumberInput } from "./format";

export type PayslipSide = "haber" | "descuento";

/** The kinds a line of each side can be, in the order the picker lists them. */
export const PAYSLIP_KINDS: Record<PayslipSide, readonly ClPayslipLineKind[]> = { haber: PAYSLIP_HABER_KINDS, descuento: PAYSLIP_DESCUENTO_KINDS };

/** The AFPs there are; one that merged away is offered when a payslip or a published rate names it. */
export const PENSION_FUNDS = ["capital", "cuprum", "habitat", "modelo", "planvital", "provida", "uno"] as const;
export const HEALTH_PROVIDERS = ["fonasa", "banmedica", "colmena", "consalud", "cruzblanca", "esencial", "nuevamasvida", "vidatres"] as const;

export type PayslipFormLine = {
  /** Client-only row identity (the list key). */
  key: number;
  side: PayslipSide;
  section: PayslipForm["lines"][number]["section"];
  label: string;
  amountText: string;
  kind: ClPayslipLineKind | "";
};

export type PayslipFormState = {
  periodMonth: string;
  employerName: string;
  employerRut: string;
  kind: "salary" | "severance";
  pensionFund: string;
  healthProvider: string;
  taxableBaseText: string;
  totalEarningsText: string;
  totalDeductionsText: string;
  netPayText: string;
  lines: PayslipFormLine[];
};

let nextKey = 1;
export const newPayslipLine = (side: PayslipSide): PayslipFormLine => ({ key: nextKey++, side, section: null, label: "", amountText: "", kind: "" });

/** One typed by hand starts with the lines almost every payslip has. */
export const emptyPayslipForm = (): PayslipFormState => ({
  periodMonth: "",
  employerName: "",
  employerRut: "",
  kind: "salary",
  pensionFund: "",
  healthProvider: "",
  taxableBaseText: "",
  totalEarningsText: "",
  totalDeductionsText: "",
  netPayText: "",
  lines: [newPayslipLine("haber"), newPayslipLine("descuento")],
});

const textOf = (n: number | null): string => (n === null ? "" : formatNumberInput(n));

export function payslipFormOfDraft({ form: f }: Pick<PayslipPageDraft, "form">): PayslipFormState {
  return {
    periodMonth: f.period_month ?? "",
    employerName: f.employer_name ?? "",
    employerRut: f.employer_rut ?? "",
    kind: f.kind,
    pensionFund: f.pension_fund ?? "",
    healthProvider: f.health_provider ?? "",
    taxableBaseText: textOf(f.taxable_base),
    totalEarningsText: textOf(f.total_earnings),
    totalDeductionsText: textOf(f.total_deductions),
    netPayText: textOf(f.net_pay),
    lines: f.lines.length > 0 ? f.lines.map((l) => ({ key: nextKey++, side: l.side, section: l.section, label: l.label, amountText: textOf(l.amount), kind: l.kind ?? "" })) : emptyPayslipForm().lines,
  };
}

/** A kind the person picks decides whether an earning is taxable, whatever heading it was printed under. */
export const withLineKind = (line: PayslipFormLine, kind: PayslipFormLine["kind"]): PayslipFormLine => ({ ...line, kind, section: null });

export type PayslipSum = {
  figure: "earnings" | "deductions" | "net";
  /** What the lines give. */
  lines: number;
  /** The figure typed, or null when its field is empty. */
  stated: number | null;
};

const pesosOf = (text: string): number | null | undefined => {
  const r = parseNumberInput(text);
  return !r.ok ? undefined : r.value === null || Number.isInteger(r.value) ? r.value : undefined;
};

/** An unused row: a person need not remove it. */
const isBlank = (l: PayslipFormLine): boolean => l.label.trim() === "" && l.amountText.trim() === "" && l.kind === "";

/** The three sums as they stand; null while an amount does not read. */
export function payslipSums(form: PayslipFormState): PayslipSum[] | null {
  const amounts = form.lines.map((l) => ({ side: l.side, amount: pesosOf(l.amountText) }));
  const stated = [form.totalEarningsText, form.totalDeductionsText, form.netPayText].map(pesosOf);
  if (amounts.some((a) => a.amount === undefined) || stated.some((s) => s === undefined)) return null;
  const of = (side: PayslipSide) => amounts.reduce((s, a) => s + (a.side === side ? (a.amount ?? 0) : 0), 0);
  const [earnings, deductions] = [of("haber"), of("descuento")];
  return [
    { figure: "earnings", lines: earnings, stated: stated[0] ?? null },
    { figure: "deductions", lines: deductions, stated: stated[1] ?? null },
    { figure: "net", lines: earnings - deductions, stated: stated[2] ?? null },
  ];
}

export type PayslipFormField = "period_month" | "employer_name" | "employer_rut" | "pension_fund" | "taxable_base" | "total_earnings" | "total_deductions" | "net_pay" | "sums" | `line.${number}.${"label" | "amount" | "kind"}`;
type T = (key: string, opts?: Record<string, unknown>) => string;

/** The body, or the message of each field that is wrong, in the form's order. */
export function payslipFormToBody(form: PayslipFormState, t: T): { ok: true; body: PayslipForm } | { ok: false; errors: Partial<Record<PayslipFormField, string>> } {
  const errors: Partial<Record<PayslipFormField, string>> = {};
  const amount = (field: PayslipFormField, text: string, required: boolean): number | null => {
    const r = parseNumberInput(text);
    if (!r.ok) errors[field] = r.message;
    else if (r.value === null) {
      if (required) errors[field] = t("payslipIntake.errors.required");
    } else if (!Number.isInteger(r.value)) errors[field] = t("payslipIntake.errors.wholePesos");
    else return r.value;
    return null;
  };
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(form.periodMonth)) errors.period_month = t("payslipIntake.errors.month");
  if (form.employerName.trim() === "") errors.employer_name = t("payslipIntake.errors.required");
  const rut = form.employerRut.trim();
  if (rut !== "" && !rutVerifierHolds(rut)) errors.employer_rut = t("payslipIntake.errors.rut");
  const used = form.lines.filter((l) => !isBlank(l));
  const lines = used.flatMap((l): PayslipForm["lines"] => {
    if (l.label.trim() === "") errors[`line.${l.key}.label`] = t("payslipIntake.errors.required");
    const value = amount(`line.${l.key}.amount`, l.amountText, true);
    if (l.kind === "") errors[`line.${l.key}.kind`] = t("payslipIntake.errors.kind");
    return value === null || l.kind === "" ? [] : [{ side: l.side, section: l.section, label: l.label.trim(), amount: value, kind: l.kind }];
  });
  if (form.kind === "salary" && form.pensionFund === "" && used.some((l) => l.kind === "pension")) errors.pension_fund = t("payslipIntake.errors.pensionFund");
  const body = {
    period_month: form.periodMonth,
    employer_name: form.employerName.trim(),
    employer_rut: rut === "" ? null : rut,
    kind: form.kind,
    pension_fund: form.pensionFund === "" ? null : form.pensionFund,
    health_provider: form.healthProvider === "" ? null : form.healthProvider,
    taxable_base: amount("taxable_base", form.taxableBaseText, false),
    total_earnings: amount("total_earnings", form.totalEarningsText, false),
    total_deductions: amount("total_deductions", form.totalDeductionsText, false),
    net_pay: amount("net_pay", form.netPayText, true) ?? 0,
    lines,
  };
  if (used.length === 0) errors.sums = t("payslipIntake.errors.noLines");
  else if (payslipSums(form)?.some((s) => s.stated !== null && s.stated !== s.lines)) errors.sums = t("payslipIntake.errors.sums");
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, body };
}

export const isPayslipKind = (value: string): value is ClPayslipLineKind => (CL_PAYSLIP_LINE_KINDS as readonly string[]).includes(value);
