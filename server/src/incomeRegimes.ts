/**
 * Declared income regimes (`income_regimes` + `income_regime_lines`, migration 398): a salaried
 * job's contract values, from which a month's payslip is simulated (`simulatedPayslip.ts`) and the
 * month in progress' expected salary projected (`incomeProjection.ts`).
 *
 * - A regime pays a month's salary when it has started by the month's expected pay day and has not
 *   ended before it (`activeRegimesForMonth`): a fixed term that ends before pay day pays a
 *   finiquito, not a salary. The only pay-day rule is the month's last Chile bank day.
 * - A month is simulated with the newest stored `payroll_parameters` month on or before it
 *   (Previred publishes a month's figures early the next month, so the month in progress normally
 *   reads the month before: the intended estimate) and the UF of the pay day (`ufProjector`, the
 *   future-UF estimate «Próximos pagos» uses). No parameters at all is an error.
 * - Only pesos are simulated (a Chilean payslip); an Isapre plan is priced in UF or pesos.
 * - `regimePrefillFromLatestPayslip` reads a new regime's values off the newest Chilean monthly
 *   salary payslip on file (structured lines only), for the form.
 */
import { isIsoDate } from "nw-tracker-contracts";
import type { PayslipPrefillErrorCode } from "nw-tracker-contracts/dto/incomeRegimes";
import { HOME_CURRENCY, isHomeCurrency } from "nw-tracker-contracts/dto/apiConstants";
import { lastChileBankDayOfMonth } from "./checkingCartolaMonthBounds.js";
import { db } from "./db.js";
import { InputError } from "./inputError.js";
import { loadPayrollParameters, type PayrollParametersRow } from "./payrollParametersApply.js";
import { legalHealthClp, payslipHaberIsTaxable, type ClPayslipLineKind, type PayslipLineKind, type PayslipLineSide } from "./payslipLineKinds.js";
import { RegimeSimulationError, simulatePayslip, type SimulatedPayslip, type SimulatedRegimeLine } from "./simulatedPayslip.js";
import { ufProjector } from "./ufProjection.js";
import { employerMatchTokens } from "./payrollWorkEarningsLinking.js";

export type IncomeRegimeLine = SimulatedRegimeLine & { position: number };

/** A regime's values as declared (or prefilled), without what the store adds. */
export type IncomeRegimeDraft = {
  employer_name: string;
  employer_rut: string | null;
  starts_on: string;
  ends_on: string | null;
  pay_period: "monthly";
  pay_day_rule: "last_business_day";
  contract_type: "indefinite" | "fixed_term";
  base_salary: number;
  currency: string;
  gratification: "legal" | "none";
  pension_fund: string;
  health_plan_amount: number | null;
  health_plan_currency: string | null;
  lines: IncomeRegimeLine[];
};

export type IncomeRegime = IncomeRegimeDraft & { id: number; created_at: string };

/** A new regime's form values read off a payslip: the AFP may be missing from it. */
export type IncomeRegimePrefill = Omit<IncomeRegimeDraft, "pension_fund"> & { pension_fund: string | null };

/** A regime as a request states it (shape already checked by the contracts schema). */
export type IncomeRegimeInput = {
  employer_name: string;
  employer_rut?: string | null;
  starts_on: string;
  ends_on?: string | null;
  pay_period?: "monthly";
  pay_day_rule?: "last_business_day";
  contract_type: "indefinite" | "fixed_term";
  base_salary: number;
  currency: string;
  gratification: "legal" | "none";
  pension_fund: string;
  health_plan_amount?: number | null;
  health_plan_currency?: string | null;
  lines?: readonly { side: "haber" | "descuento"; kind: string; taxable?: boolean | null; label: string; amount: number; currency: string }[];
};

/** The extra line kinds a regime may declare, by side (the simulation computes the rest). */
const LINE_KINDS: Readonly<Record<"haber" | "descuento", readonly ClPayslipLineKind[]>> = {
  haber: ["bonus", "allowance", "life_insurance_benefit"],
  descuento: ["voluntary_pension", "life_insurance"],
};

/* ------------------------------------ reading ------------------------------------ */

type RegimeRow = Omit<IncomeRegime, "lines">;
type LineRow = { regime_id: number; position: number; side: "haber" | "descuento"; kind: ClPayslipLineKind; taxable: number | null; label: string; amount: number; currency: string };

function lineFromRow(r: LineRow): IncomeRegimeLine {
  return { position: r.position, side: r.side, kind: r.kind, taxable: r.taxable == null ? null : r.taxable === 1, label: r.label, amount: r.amount, currency: r.currency };
}

const REGIME_COLUMNS = `id, employer_name, employer_rut, starts_on, ends_on, pay_period, pay_day_rule, contract_type, base_salary, currency,
  gratification, pension_fund, health_plan_amount, health_plan_currency, created_at`;

/** Every declared regime, by start then id, with its lines. */
export function listIncomeRegimes(): IncomeRegime[] {
  const rows = db.prepare(`SELECT ${REGIME_COLUMNS} FROM income_regimes ORDER BY starts_on, id`).all() as RegimeRow[];
  const linesBy = new Map<number, IncomeRegimeLine[]>();
  for (const l of db.prepare(`SELECT * FROM income_regime_lines ORDER BY regime_id, position`).all() as LineRow[]) {
    const list = linesBy.get(l.regime_id) ?? [];
    list.push(lineFromRow(l));
    linesBy.set(l.regime_id, list);
  }
  return rows.map((r) => ({ ...r, lines: linesBy.get(r.id) ?? [] }));
}

export function getIncomeRegime(id: number): IncomeRegime | null {
  const row = db.prepare(`SELECT ${REGIME_COLUMNS} FROM income_regimes WHERE id = ?`).get(id) as RegimeRow | undefined;
  if (!row) return null;
  const lines = (db.prepare(`SELECT * FROM income_regime_lines WHERE regime_id = ? ORDER BY position`).all(id) as LineRow[]).map(lineFromRow);
  return { ...row, lines };
}

/* ----------------------------------- validation ----------------------------------- */

/** The newest stored parameters month on or before `periodMonth`; throws when none is. */
export function payrollParametersForMonth(periodMonth: string, params = loadPayrollParameters()): PayrollParametersRow {
  const month = [...params.keys()].filter((m) => m <= periodMonth).sort().at(-1);
  if (month == null) throw new RegimeSimulationError("no_parameters", `income regime: no payroll parameters on or before ${periodMonth} — run import:previred-indicators`);
  return params.get(month)!;
}

/** The AFP keys with a published worker rate in the newest parameters month, sorted (the form's choices). */
export function regimePensionFunds(): string[] {
  const params = loadPayrollParameters();
  const newest = [...params.keys()].sort().at(-1);
  return newest == null ? [] : Object.keys(params.get(newest)!.afp_worker_rates).sort();
}

/**
 * A request's regime, checked against what only the database knows and normalized: pesos only,
 * days in order, the AFP with a published worker rate in the newest parameters month, a known line
 * kind per side, a UF on file for a plan in UF. Each refusal is an `InputError` naming its field.
 */
export function validateIncomeRegimeInput(input: IncomeRegimeInput): IncomeRegimeDraft {
  const employer = input.employer_name.trim();
  if (!employer) throw new InputError("employer_name required");
  const rut = input.employer_rut?.trim() || null;
  if (!isIsoDate(input.starts_on)) throw new InputError("starts_on must be a YYYY-MM-DD day");
  const endsOn = input.ends_on ?? null;
  if (endsOn != null) {
    if (!isIsoDate(endsOn)) throw new InputError("ends_on must be a YYYY-MM-DD day");
    if (endsOn < input.starts_on) throw new InputError("ends_on must not be before starts_on");
  }
  if ((input.pay_period ?? "monthly") !== "monthly") throw new InputError("pay_period must be monthly");
  if ((input.pay_day_rule ?? "last_business_day") !== "last_business_day") throw new InputError("pay_day_rule must be last_business_day");
  if (!(input.base_salary > 0)) throw new InputError("base_salary must be positive");
  if (!isHomeCurrency(input.currency)) throw new InputError(`currency: only a salary in ${HOME_CURRENCY} is simulated`);

  const params = loadPayrollParameters();
  const newest = [...params.keys()].sort().at(-1);
  if (newest == null) throw new InputError("pension_fund: no payroll parameters on file — run import:previred-indicators");
  const fund = input.pension_fund.trim().toLowerCase();
  if (params.get(newest)!.afp_worker_rates[fund] == null) {
    throw new InputError(`pension_fund: ${fund || "(none)"} has no worker rate in the ${newest} parameters`);
  }

  const planAmount = input.health_plan_amount ?? null;
  const planCurrency = input.health_plan_currency ?? null;
  if ((planAmount == null) !== (planCurrency == null)) throw new InputError("health_plan_amount and health_plan_currency go together");
  if (planAmount != null && !(planAmount > 0)) throw new InputError("health_plan_amount must be positive");
  if (planCurrency != null && !isHomeCurrency(planCurrency)) {
    if (planCurrency !== "uf") throw new InputError(`health_plan_currency: a plan is priced in UF or ${HOME_CURRENCY}`); // convention-ok: an Isapre plan is priced in UF by its contract
    if (db.prepare(`SELECT 1 FROM uf_daily LIMIT 1`).get() == null) throw new InputError("health_plan_currency: no UF on file to price the plan");
  }

  const lines: IncomeRegimeLine[] = (input.lines ?? []).map((l, position) => {
    const at = `lines[${position}]`;
    if (!(LINE_KINDS[l.side] as readonly string[]).includes(l.kind)) {
      throw new InputError(`${at}.kind: a ${l.side} line is one of ${LINE_KINDS[l.side].join(", ")}`);
    }
    if (l.side === "haber" && l.taxable == null) throw new InputError(`${at}.taxable: a haber says whether it is taxable`);
    if (l.side === "descuento" && l.taxable != null) throw new InputError(`${at}.taxable: only a haber is taxable or not`);
    const label = l.label.trim();
    if (!label) throw new InputError(`${at}.label required`);
    if (!(l.amount > 0)) throw new InputError(`${at}.amount must be positive`);
    if (!isHomeCurrency(l.currency)) throw new InputError(`${at}.currency: only ${HOME_CURRENCY} lines are simulated`);
    return { position, side: l.side, kind: l.kind as ClPayslipLineKind, taxable: l.side === "haber" ? l.taxable! : null, label, amount: l.amount, currency: l.currency };
  });

  return {
    employer_name: employer,
    employer_rut: rut,
    starts_on: input.starts_on,
    ends_on: endsOn,
    pay_period: "monthly",
    pay_day_rule: "last_business_day",
    contract_type: input.contract_type,
    base_salary: input.base_salary,
    currency: input.currency,
    gratification: input.gratification,
    pension_fund: fund,
    health_plan_amount: planAmount,
    health_plan_currency: planCurrency,
    lines,
  };
}

/* ------------------------------------- writes ------------------------------------- */

const insertLine = () =>
  db.prepare(
    `INSERT INTO income_regime_lines (regime_id, position, side, kind, taxable, label, amount, currency)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );

function writeLines(regimeId: number, lines: readonly IncomeRegimeLine[]): void {
  db.prepare(`DELETE FROM income_regime_lines WHERE regime_id = ?`).run(regimeId);
  const ins = insertLine();
  for (const l of lines) ins.run(regimeId, l.position, l.side, l.kind, l.taxable == null ? null : l.taxable ? 1 : 0, l.label, l.amount, l.currency);
}

const regimeParams = (d: IncomeRegimeDraft) => [
  d.employer_name, d.employer_rut, d.starts_on, d.ends_on, d.pay_period, d.pay_day_rule, d.contract_type, d.base_salary, d.currency,
  d.gratification, d.pension_fund, d.health_plan_amount, d.health_plan_currency,
];

export function createIncomeRegime(input: IncomeRegimeInput): IncomeRegime {
  const d = validateIncomeRegimeInput(input);
  assertNoOverlappingRegime(d, null);
  const id = db.transaction(() => {
    const r = db
      .prepare(
        `INSERT INTO income_regimes (employer_name, employer_rut, starts_on, ends_on, pay_period, pay_day_rule, contract_type, base_salary,
           currency, gratification, pension_fund, health_plan_amount, health_plan_currency)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(...regimeParams(d));
    const newId = Number(r.lastInsertRowid);
    writeLines(newId, d.lines);
    return newId;
  })();
  return getIncomeRegime(id)!;
}

/** Replaces a regime's values and its lines whole; 404 when there is no such regime. */
export function updateIncomeRegime(id: number, input: IncomeRegimeInput): IncomeRegime {
  if (!getIncomeRegime(id)) throw new InputError(`no income regime ${id}`, 404);
  const d = validateIncomeRegimeInput(input);
  assertNoOverlappingRegime(d, id);
  db.transaction(() => {
    db.prepare(
      `UPDATE income_regimes SET employer_name = ?, employer_rut = ?, starts_on = ?, ends_on = ?, pay_period = ?, pay_day_rule = ?,
         contract_type = ?, base_salary = ?, currency = ?, gratification = ?, pension_fund = ?, health_plan_amount = ?, health_plan_currency = ?
       WHERE id = ?`
    ).run(...regimeParams(d), id);
    writeLines(id, d.lines);
  })();
  return getIncomeRegime(id)!;
}

/** Deletes a regime and its lines; 404 when there is no such regime. */
export function deleteIncomeRegime(id: number): void {
  const r = db.prepare(`DELETE FROM income_regimes WHERE id = ?`).run(id);
  if (r.changes === 0) throw new InputError(`no income regime ${id}`, 404);
}

/* ------------------------------ months and simulation ------------------------------ */

/** The day a regime's salary of `periodMonth` is expected (the only rule: the month's last Chile bank day). */
export function expectedPayDay(periodMonth: string): string {
  return lastChileBankDayOfMonth(periodMonth);
}

/** Whether the regime pays `periodMonth`'s salary: started by its pay day and not ended before it. */
export function regimePaysMonth(regime: Pick<IncomeRegimeDraft, "starts_on" | "ends_on">, periodMonth: string): boolean {
  const payDay = expectedPayDay(periodMonth);
  return regime.starts_on <= payDay && (regime.ends_on == null || regime.ends_on >= payDay);
}

export function activeRegimesForMonth(periodMonth: string): IncomeRegime[] {
  return listIncomeRegimes().filter((r) => regimePaysMonth(r, periodMonth));
}

/** The regime's simulated payslip for `periodMonth` (parameters and UF as the module header says). */
export function simulateRegimePayslip(regime: IncomeRegimeDraft, periodMonth: string): SimulatedPayslip {
  const payDay = expectedPayDay(periodMonth);
  const params = payrollParametersForMonth(periodMonth);
  let ufClp: number;
  try {
    ufClp = ufProjector().ufOn(payDay);
  } catch (e) {
    // The UF projector throws only for a series it cannot read the day from (empty, or no year of history).
    throw new RegimeSimulationError("no_uf", `income regime: no UF for ${payDay} (${e instanceof Error ? e.message : String(e)})`, { cause: e });
  }
  return simulatePayslip({ regime, periodMonth, payDay, params, ufClp });
}

/* ------------------------------------ employers ------------------------------------ */

const normalizeRut = (rut: string) => rut.replace(/[^0-9kK]/g, "").toUpperCase();
const normalizeEmployerName = (name: string) => name.replace(/\s+/g, "").toLowerCase();

/** One employer: by RUT when both name one, else by name ignoring case and spacing. */
export function sameEmployer(a: { name: string; rut: string | null }, b: { name: string; rut: string | null }): boolean {
  if (a.rut && b.rut) return normalizeRut(a.rut) === normalizeRut(b.rut);
  return normalizeEmployerName(a.name) === normalizeEmployerName(b.name);
}

/** A payslip's employer as the regime matching reads it. */
export type PayslipEmployer = { employer_name: string; employer_rut: string | null };

/** The month's Chilean monthly salary payslips in pesos that are not a contractor's (no `contractor_fee` line). */
export function regimeSalaryPayslipsOfMonth(periodMonth: string): PayslipEmployer[] {
  return db
    .prepare(
      `SELECT employer_name, employer_rut FROM payroll_work_earnings p
        WHERE period_month = ? AND jurisdiction = 'cl' AND earning_type = 'salary' AND pay_period = 'monthly' AND liquido_currency = ?
          AND NOT EXISTS (SELECT 1 FROM payslip_lines l WHERE l.payslip_id = p.id AND l.kind = 'contractor_fee')`
    )
    .all(periodMonth, HOME_CURRENCY) as PayslipEmployer[];
}

/**
 * Whether one of the month's payslips is the regime's: with one regime active that month any of
 * them is (the employer's printed name need not be the one declared); with several, by RUT when
 * both name one, else by the employer-name tokens the payroll linker reads (`employerMatchTokens`).
 */
export function payslipOnFileForRegime(
  regime: Pick<IncomeRegimeDraft, "employer_name" | "employer_rut">,
  payslips: readonly PayslipEmployer[],
  activeRegimeCount: number
): boolean {
  if (activeRegimeCount === 1) return payslips.length > 0;
  const regimeTokens = new Set(employerMatchTokens(regime.employer_name));
  return payslips.some((p) => {
    if (regime.employer_rut && p.employer_rut) return normalizeRut(regime.employer_rut) === normalizeRut(p.employer_rut);
    return employerMatchTokens(p.employer_name).some((t) => regimeTokens.has(t));
  });
}

/** Whether two regimes' date ranges (an open end runs on) share a day. */
function datesOverlap(a: Pick<IncomeRegimeDraft, "starts_on" | "ends_on">, b: Pick<IncomeRegimeDraft, "starts_on" | "ends_on">): boolean {
  return a.starts_on <= (b.ends_on ?? "9999-12-31") && b.starts_on <= (a.ends_on ?? "9999-12-31");
}

/** Refuses a regime whose dates overlap another regime of the same employer (`InputError` naming `starts_on`). */
function assertNoOverlappingRegime(draft: IncomeRegimeDraft, selfId: number | null): void {
  for (const other of listIncomeRegimes()) {
    if (other.id === selfId) continue;
    if (!sameEmployer({ name: draft.employer_name, rut: draft.employer_rut }, { name: other.employer_name, rut: other.employer_rut })) continue;
    if (datesOverlap(draft, other)) {
      throw new InputError(
        `starts_on: ${draft.starts_on} – ${draft.ends_on ?? "…"} overlaps regime ${other.id} of the same employer (${other.starts_on} – ${other.ends_on ?? "…"})`
      );
    }
  }
}

/* ------------------------------------- prefill ------------------------------------- */

/**
 * The newest payslip cannot be read as a regime (no base-salary line, a line without its kind, an
 * Isapre plan without the payslip's UF): the form gets no prefill and says why. Anything else is a bug.
 */
export class PayslipPrefillError extends Error {
  readonly code: PayslipPrefillErrorCode;
  constructor(code: PayslipPrefillErrorCode, message: string) {
    super(message);
    this.name = "PayslipPrefillError";
    this.code = code;
  }
}

type PayslipRow = {
  id: number;
  period_month: string;
  employer_name: string;
  employer_rut: string | null;
  pension_fund: string | null;
  uf_mes: number | null;
  total_imponible_clp: number | null;
};
type PayslipLineRow = { side: PayslipLineSide; section: string | null; kind: PayslipLineKind | null; label: string; amount: number };

/**
 * A new regime's values read off the newest Chilean monthly salary payslip in pesos that is not a
 * contractor's (no `contractor_fee` line): its base salary line, a gratification line (legal), its
 * allowances and bonuses (taxable as printed), its AFP, an Isapre plan above the legal 7 % (in UF at
 * the payslip's UF), an unemployment line (indefinite, else fixed term), its APV and life insurance
 * lines, its employer; the start is the first month on file from that employer. Null without one.
 */
export function regimePrefillFromLatestPayslip(): IncomeRegimePrefill | null {
  const latest = db
    .prepare(
      `SELECT id FROM payroll_work_earnings p
        WHERE jurisdiction = 'cl' AND earning_type = 'salary' AND pay_period = 'monthly' AND liquido_currency = ?
          AND NOT EXISTS (SELECT 1 FROM payslip_lines l WHERE l.payslip_id = p.id AND l.kind = 'contractor_fee')
        ORDER BY period_month DESC, id DESC LIMIT 1`
    )
    .get(HOME_CURRENCY) as { id: number } | undefined;
  return latest ? regimePrefillFromPayslip(latest.id) : null;
}

/** A regime's values read off one payslip, as {@link regimePrefillFromLatestPayslip} reads the newest. */
export function regimePrefillFromPayslip(payslipId: number): IncomeRegimePrefill {
  const p = db
    .prepare(`SELECT id, period_month, employer_name, employer_rut, pension_fund, uf_mes, total_imponible_clp FROM payroll_work_earnings WHERE id = ?`)
    .get(payslipId) as PayslipRow | undefined;
  if (!p) throw new Error(`income regime prefill: no payslip ${payslipId}`);
  const lines = db
    .prepare(`SELECT side, section, kind, label, amount FROM payslip_lines WHERE payslip_id = ? ORDER BY position`)
    .all(p.id) as PayslipLineRow[];
  const sum = (side: PayslipLineSide, kind: PayslipLineKind) => lines.filter((l) => l.side === side && l.kind === kind).reduce((s, l) => s + l.amount, 0);

  const baseSalary = sum("haber", "base_salary");
  if (!(baseSalary > 0)) throw new PayslipPrefillError("no_base_salary", `income regime prefill: payslip ${p.id} (${p.period_month}) has no base salary line`);
  const taxablePay = lines.filter(payslipHaberIsTaxable).reduce((s, l) => s + l.amount, 0);
  const taxableBase = p.total_imponible_clp ?? taxablePay;
  const healthPaid = sum("descuento", "health") + sum("descuento", "health_additional");
  let planAmount: number | null = null;
  let planCurrency: string | null = null;
  // Health above the legal 7 % (more than its rounding) is an Isapre plan, priced in UF.
  if (healthPaid > legalHealthClp(taxableBase) + 1) {
    if (p.uf_mes == null || !(p.uf_mes > 0)) throw new PayslipPrefillError("plan_without_uf", `income regime prefill: payslip ${p.id} (${p.period_month}) has an Isapre plan but no UF`);
    planAmount = Math.round((healthPaid / p.uf_mes) * 10_000) / 10_000;
    planCurrency = "uf";
  }

  const extra: IncomeRegimeLine[] = [];
  for (const l of lines) {
    if (l.kind == null) throw new PayslipPrefillError("line_without_kind", `income regime prefill: payslip ${p.id} has a line without a kind — re-run the payslip import`);
    if (l.side !== "haber" && l.side !== "descuento") continue;
    if (!(LINE_KINDS[l.side] as readonly PayslipLineKind[]).includes(l.kind) || !(l.amount > 0)) continue;
    extra.push({
      position: extra.length,
      side: l.side,
      kind: l.kind as ClPayslipLineKind,
      taxable: l.side === "haber" ? payslipHaberIsTaxable(l) : null,
      label: l.label,
      amount: l.amount,
      currency: HOME_CURRENCY,
    });
  }

  const employerMonths = db
    .prepare(`SELECT period_month, employer_name, employer_rut FROM payroll_work_earnings WHERE jurisdiction = 'cl' ORDER BY period_month`)
    .all() as { period_month: string; employer_name: string; employer_rut: string | null }[];
  const first = employerMonths.find((r) =>
    sameEmployer({ name: r.employer_name, rut: r.employer_rut }, { name: p.employer_name, rut: p.employer_rut })
  )!;

  return {
    employer_name: p.employer_name,
    employer_rut: p.employer_rut,
    starts_on: `${first.period_month}-01`,
    ends_on: null,
    pay_period: "monthly",
    pay_day_rule: "last_business_day",
    contract_type: sum("descuento", "unemployment") > 0 ? "indefinite" : "fixed_term",
    base_salary: baseSalary,
    currency: HOME_CURRENCY,
    gratification: lines.some((l) => l.side === "haber" && l.kind === "gratification") ? "legal" : "none",
    pension_fund: p.pension_fund,
    health_plan_amount: planAmount,
    health_plan_currency: planCurrency,
    lines: extra,
  };
}
