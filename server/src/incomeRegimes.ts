/**
 * Declared income regimes (`income_regimes` + `income_regime_lines`, migration 398): a salaried
 * job's contract values, from which a month's payslip is simulated (`simulatedPayslip.ts`) and the
 * month in progress' expected salary projected (`incomeProjection.ts`).
 *
 * - A regime pays every month it covers a day of (`regimeDaysPaid` > 0, `activeRegimesForMonth`),
 *   counted on the 30-day payroll month: a full month is 30 days; a regime starting on day S pays
 *   30 − (S − 1) (S capped at 30); one ending on day E pays min(E, 30), a month's last calendar day
 *   being a full 30; both in one month, the overlap. Working through a month's last calendar day is
 *   paid through day 30, so February's last days count up to 30 (Feb 10 → 28 = 21 days). The
 *   simulation prorates its earnings by days ÷ 30.
 * - ONE payslip per employer and month (`payslipGroupsForMonth`): the regimes of one employer
 *   (`sameEmployer`, joined as connected components) paying days of a month — a fixed term ending on
 *   the 7th, then an indefinite contract from the 8th — are the segments of one simulated payslip
 *   (`simulatePayslipGroup`), in start order, the last being the contract in force at pay day. The
 *   days are worked out per group: walking the regimes in start order, each pays at most 30 − the
 *   days of the earlier ones (a contract worked through the 30th of a 31-day month leaves the next
 *   one's 31st at 0 days: that regime is no segment of the payslip, though the payslip is still
 *   its). An employer's regimes never share a day (the store refuses it), so a group never pays
 *   more than 30 days. One name with two different RUTs is refused at the store, so a name names
 *   one employer and `sameEmployer` is consistent.
 * - The money is expected on the month's last Chile bank day (`expectedPayDay`), also in the month
 *   a regime ends before that day (its prorated days are paid with the month's payroll); when the
 *   payslip's first regime starts after that day, on the month's last calendar day (no bank day of
 *   the month is left; it never reads late inside the month) — `groupExpectedPayDay`.
 * - The UF caps (pension, unemployment) are not prorated in a partial month: a 24-of-30-day
 *   payslip charges the AFP on its whole prorated taxable pay, above what a 24/30 cap allows.
 * - A month is simulated with the newest stored `payroll_parameters` month on or before it
 *   (Previred publishes a month's figures early the next month, so the month in progress normally
 *   reads the month before: the intended estimate) and the UF of the pay day (`ufProjector`, the
 *   future-UF estimate «Upcoming» uses). No parameters at all is an error. The legal
 *   gratification's cap reads the newest stored minimum wage on or before the month
 *   (`payrollMinimumWageForMonth`; it may come from an older parameters month); none stored is the
 *   `no_minimum_wage` error, only for a payslip with a legal gratification.
 * - Only pesos are simulated (a Chilean payslip); an Isapre plan is priced in UF or pesos.
 * - `regimePrefillFromLatestPayslip` reads a new regime's values off the newest Chilean monthly
 *   salary payslip on file (structured lines only), for the form.
 */
import { isIsoDate } from "nw-tracker-contracts";
import type { PayslipPrefillErrorCode } from "nw-tracker-contracts/dto/incomeRegimes";
import { HOME_CURRENCY, isHomeCurrency } from "nw-tracker-contracts/dto/apiConstants";
import { monthEndUtcYmd } from "nw-tracker-contracts";
import { lastChileBankDayOfMonth } from "./checkingCartolaMonthBounds.js";
import { PAYROLL_MONTH_DAYS } from "./legalParameters.js";
import { db } from "./db.js";
import { InputError } from "./inputError.js";
import { loadPayrollParameters, type PayrollParametersRow } from "./payrollParametersApply.js";
import { legalHealthClp, payslipHaberIsTaxable, type ClPayslipLineKind, type PayslipLineKind, type PayslipLineSide } from "./payslipLineKinds.js";
import { RegimeSimulationError, simulatePayslip, type SimulatedPayslip, type SimulatedRegimeLine, type SimulatedSegment } from "./simulatedPayslip.js";
import { ufProjector } from "./ufProjection.js";
import { US_FILING_STATUSES, type UsFilingStatus } from "./usLegalParameters.js";
import { usBiweeklyPayDates } from "./usBankCalendar.js";
import { usRegimePaysOfMonth } from "./usRegimePays.js";
import { employerMatchTokens } from "./payrollWorkEarningsLinking.js";
import { PAYSLIP_LINES_SQL } from "./payslipLines.js";

export type IncomeRegimeLine = SimulatedRegimeLine & { position: number };

/**
 * The payroll a regime is paid under (migration 404, docs/history/us-income-regime-plan.md): Chilean
 * (monthly, AFP, Isapre, gratificación, pesos) or US federal W-2 (biweekly from an anchor pay date,
 * the W-4 and benefit elections, dollars). The payroll's, never the person's tax residency.
 */
export type RegimeJurisdiction = "cl" | "us";

/** A Chilean regime's values as declared (or prefilled), without what the store adds. `base_salary` is monthly. */
export type ClIncomeRegimeDraft = {
  jurisdiction: "cl";
  employer_name: string;
  /** How the app names the employer to a person; null = the legal name. */
  short_name: string | null;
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

/** A US W-2 employee's elections: the W-4 and the benefit deductions (per pay period, in the regime's currency). */
export type UsRegimeElections = {
  w4_filing_status: UsFilingStatus;
  /** Pre-tax 401(k) deferral, a fraction of gross. */
  retirement_401k_rate: number;
  /** The employer's match, a fraction of gross while the employee defers. */
  employer_match_rate: number;
  medical: number;
  dental_vision: number;
  hsa: number;
};

/**
 * A US W-2 regime's values: `employer_rut` is the employer's EIN (required, «NN-NNNNNNN»),
 * `base_salary` the ANNUAL salary, paid every 14 days from `pay_anchor_date` (a pay date on or
 * after the start).
 */
export type UsIncomeRegimeDraft = {
  jurisdiction: "us";
  employer_name: string;
  short_name: string | null;
  employer_rut: string;
  starts_on: string;
  ends_on: string | null;
  pay_period: "biweekly";
  pay_day_rule: "anchor";
  pay_anchor_date: string;
  base_salary: number;
  currency: string;
  us_elections: UsRegimeElections;
};

export type IncomeRegimeDraft = ClIncomeRegimeDraft | UsIncomeRegimeDraft;

type Stored = { id: number; created_at: string };
export type ClIncomeRegime = ClIncomeRegimeDraft & Stored;
export type UsIncomeRegime = UsIncomeRegimeDraft & Stored;
export type IncomeRegime = ClIncomeRegime | UsIncomeRegime;

export function isClRegime<R extends IncomeRegimeDraft>(r: R): r is Extract<R, { jurisdiction: "cl" }> {
  return r.jurisdiction === "cl";
}

/** A new regime's form values read off a payslip: the AFP may be missing from it. */
export type IncomeRegimePrefill = Omit<ClIncomeRegimeDraft, "pension_fund"> & { pension_fund: string | null };

/** A regime as a request states it (shape already checked by the contracts schema). */
export type IncomeRegimeInput = ClIncomeRegimeInput | UsIncomeRegimeInput;

export type UsIncomeRegimeInput = {
  jurisdiction: "us";
  employer_name: string;
  short_name?: string | null;
  employer_rut: string;
  starts_on: string;
  ends_on?: string | null;
  pay_period?: "biweekly";
  pay_day_rule?: "anchor";
  pay_anchor_date: string;
  base_salary: number;
  currency: string;
  us_elections: UsRegimeElections;
};

export type ClIncomeRegimeInput = {
  jurisdiction: "cl";
  employer_name: string;
  short_name?: string | null;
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

/** A stored row: the Chilean columns are null on a US regime, the anchor null on a Chilean one. */
type RegimeRow = {
  id: number;
  jurisdiction: RegimeJurisdiction;
  employer_name: string;
  short_name: string | null;
  employer_rut: string | null;
  starts_on: string;
  ends_on: string | null;
  pay_period: "monthly" | "biweekly";
  pay_day_rule: "last_business_day" | "anchor";
  pay_anchor_date: string | null;
  contract_type: "indefinite" | "fixed_term" | null;
  base_salary: number;
  currency: string;
  gratification: "legal" | "none" | null;
  pension_fund: string | null;
  health_plan_amount: number | null;
  health_plan_currency: string | null;
  created_at: string;
};
type ElectionsRow = UsRegimeElections & { regime_id: number };
type LineRow = { regime_id: number; position: number; side: "haber" | "descuento"; kind: ClPayslipLineKind; taxable: number | null; label: string; amount: number; currency: string };

function lineFromRow(r: LineRow): IncomeRegimeLine {
  return { position: r.position, side: r.side, kind: r.kind, taxable: r.taxable == null ? null : r.taxable === 1, label: r.label, amount: r.amount, currency: r.currency };
}

const REGIME_COLUMNS = `id, jurisdiction, employer_name, short_name, employer_rut, starts_on, ends_on, pay_period, pay_day_rule, pay_anchor_date,
  contract_type, base_salary, currency, gratification, pension_fund, health_plan_amount, health_plan_currency, created_at`;

const ELECTION_COLUMNS = `regime_id, w4_filing_status, retirement_401k_rate, employer_match_rate, medical, dental_vision, hsa`;

/** A stored row as its jurisdiction's regime; throws on a row the schema's CHECKs should have refused. */
function regimeFromRow(r: RegimeRow, lines: IncomeRegimeLine[], elections: ElectionsRow | undefined): IncomeRegime {
  const common = { id: r.id, created_at: r.created_at, employer_name: r.employer_name, short_name: r.short_name, starts_on: r.starts_on, ends_on: r.ends_on, base_salary: r.base_salary, currency: r.currency };
  if (r.jurisdiction === "us") {
    if (!elections) throw new Error(`income regime ${r.id}: a US regime without its elections`);
    if (lines.length > 0) throw new Error(`income regime ${r.id}: a US regime with payslip lines`);
    const { regime_id: _regimeId, ...us_elections } = elections;
    return { ...common, jurisdiction: "us", employer_rut: r.employer_rut!, pay_period: "biweekly", pay_day_rule: "anchor", pay_anchor_date: r.pay_anchor_date!, us_elections };
  }
  if (elections) throw new Error(`income regime ${r.id}: a Chilean regime with US elections`);
  return {
    ...common,
    jurisdiction: "cl",
    employer_rut: r.employer_rut,
    pay_period: "monthly",
    pay_day_rule: "last_business_day",
    contract_type: r.contract_type!,
    gratification: r.gratification!,
    pension_fund: r.pension_fund!,
    health_plan_amount: r.health_plan_amount,
    health_plan_currency: r.health_plan_currency,
    lines,
  };
}

/** Every declared regime, by start then id, with its lines or elections. */
export function listIncomeRegimes(): IncomeRegime[] {
  const rows = db.prepare(`SELECT ${REGIME_COLUMNS} FROM income_regimes ORDER BY starts_on, id`).all() as RegimeRow[];
  const linesBy = new Map<number, IncomeRegimeLine[]>();
  for (const l of db.prepare(`SELECT * FROM income_regime_lines ORDER BY regime_id, position`).all() as LineRow[]) {
    const list = linesBy.get(l.regime_id) ?? [];
    list.push(lineFromRow(l));
    linesBy.set(l.regime_id, list);
  }
  const electionsBy = new Map(
    (db.prepare(`SELECT ${ELECTION_COLUMNS} FROM income_regime_us_elections`).all() as ElectionsRow[]).map((e) => [e.regime_id, e])
  );
  return rows.map((r) => regimeFromRow(r, linesBy.get(r.id) ?? [], electionsBy.get(r.id)));
}

/** The Chilean regimes, by start then id (what the monthly payslip grouping and the prefill read). */
export function listClIncomeRegimes(): ClIncomeRegime[] {
  return listIncomeRegimes().filter(isClRegime);
}

export function getIncomeRegime(id: number): IncomeRegime | null {
  const row = db.prepare(`SELECT ${REGIME_COLUMNS} FROM income_regimes WHERE id = ?`).get(id) as RegimeRow | undefined;
  if (!row) return null;
  const lines = (db.prepare(`SELECT * FROM income_regime_lines WHERE regime_id = ? ORDER BY position`).all(id) as LineRow[]).map(lineFromRow);
  const elections = db.prepare(`SELECT ${ELECTION_COLUMNS} FROM income_regime_us_elections WHERE regime_id = ?`).get(id) as ElectionsRow | undefined;
  return regimeFromRow(row, lines, elections);
}

/* ----------------------------------- validation ----------------------------------- */

/** The newest stored parameters month on or before `periodMonth`; throws when none is. */
export function payrollParametersForMonth(periodMonth: string, params = loadPayrollParameters()): PayrollParametersRow {
  const month = [...params.keys()].filter((m) => m <= periodMonth).sort().at(-1);
  if (month == null) throw new RegimeSimulationError("no_parameters", `income regime: no payroll parameters on or before ${periodMonth} — run import:previred-indicators`);
  return params.get(month)!;
}

/**
 * The newest stored minimum wage on or before `periodMonth` (it may come from an older parameters
 * month than the one the other figures come from); null when no month on or before it has one.
 */
export function payrollMinimumWageForMonth(periodMonth: string, params = loadPayrollParameters()): number | null {
  const month = [...params.entries()]
    .filter(([m, row]) => m <= periodMonth && row.minimum_wage != null)
    .map(([m]) => m)
    .sort()
    .at(-1);
  return month == null ? null : params.get(month)!.minimum_wage;
}

/** The AFP keys with a published worker rate in the newest parameters month, sorted (the form's choices). */
export function regimePensionFunds(): string[] {
  const params = loadPayrollParameters();
  const newest = [...params.keys()].sort().at(-1);
  return newest == null ? [] : Object.keys(params.get(newest)!.afp_worker_rates).sort();
}

/** A short name is for one-line rows: longer than this it is not short. */
export const SHORT_NAME_MAX = 40;

/** How the app names a regime's employer to a person: its short name when set, else the legal name (matching by employer reads `employer_name`). */
export function regimeDisplayName(r: Pick<IncomeRegimeDraft, "employer_name" | "short_name">): string {
  return r.short_name ?? r.employer_name;
}

/** The employer's name, trimmed, and the regime's days in order; each refusal names its field. */
function validateCommon(input: { employer_name: string; short_name?: string | null; starts_on: string; ends_on?: string | null }): {
  employer: string;
  shortName: string | null;
  endsOn: string | null;
} {
  const employer = input.employer_name.trim();
  if (!employer) throw new InputError("employer_name required");
  if (!isIsoDate(input.starts_on)) throw new InputError("starts_on must be a YYYY-MM-DD day");
  const endsOn = input.ends_on ?? null;
  if (endsOn != null) {
    if (!isIsoDate(endsOn)) throw new InputError("ends_on must be a YYYY-MM-DD day");
    if (endsOn < input.starts_on) throw new InputError("ends_on must not be before starts_on");
  }
  const shortName = input.short_name?.trim() || null;
  if (shortName != null && shortName.length > SHORT_NAME_MAX) throw new InputError(`short_name: at most ${SHORT_NAME_MAX} characters`);
  return { employer, shortName, endsOn };
}

/**
 * A request's regime, checked against what only the database knows and normalized, per
 * jurisdiction (`validateClRegime`, `validateUsRegime`). Each refusal is an `InputError` naming its field.
 */
export function validateIncomeRegimeInput(input: IncomeRegimeInput): IncomeRegimeDraft {
  return input.jurisdiction === "us" ? validateUsRegime(input) : validateClRegime(input);
}

/** An EIN as the IRS prints it: nine digits, «NN-NNNNNNN». */
const EIN = /^(\d{2})-?(\d{7})$/;

/**
 * A US W-2 regime: dollars only (the simulator is the US federal payroll), an EIN, a pay anchor on
 * the regime's days, a W-4 status, deferral and match rates between 0 and 1, cafeteria amounts not
 * negative.
 */
function validateUsRegime(input: UsIncomeRegimeInput): UsIncomeRegimeDraft {
  const { employer, shortName, endsOn } = validateCommon(input);
  const ein = EIN.exec(input.employer_rut.trim());
  if (!ein) throw new InputError("employer_rut: a US employer is named by its EIN (NN-NNNNNNN)");
  if ((input.pay_period ?? "biweekly") !== "biweekly") throw new InputError("pay_period: a US regime is paid biweekly");
  if ((input.pay_day_rule ?? "anchor") !== "anchor") throw new InputError("pay_day_rule: a US regime is paid from an anchor pay date");
  if (!isIsoDate(input.pay_anchor_date)) throw new InputError("pay_anchor_date must be a YYYY-MM-DD day");
  if (input.pay_anchor_date < input.starts_on) throw new InputError("pay_anchor_date must not be before starts_on");
  if (endsOn != null && input.pay_anchor_date > endsOn) throw new InputError("pay_anchor_date must not be after ends_on");
  if (!(input.base_salary > 0)) throw new InputError("base_salary must be positive");
  if (input.currency !== "usd") throw new InputError("currency: a US W-2 salary is in usd"); // convention-ok: the US federal payroll pays dollars
  const e = input.us_elections;
  if (!(US_FILING_STATUSES as readonly string[]).includes(e.w4_filing_status)) {
    throw new InputError(`us_elections.w4_filing_status is one of ${US_FILING_STATUSES.join(", ")}`);
  }
  for (const key of ["retirement_401k_rate", "employer_match_rate"] as const) {
    if (!(e[key] >= 0 && e[key] <= 1)) throw new InputError(`us_elections.${key} must be a fraction between 0 and 1`);
  }
  for (const key of ["medical", "dental_vision", "hsa"] as const) {
    if (!(e[key] >= 0) || !Number.isFinite(e[key])) throw new InputError(`us_elections.${key} must not be negative`);
  }
  return {
    jurisdiction: "us",
    employer_name: employer,
    short_name: shortName,
    employer_rut: `${ein[1]}-${ein[2]}`,
    starts_on: input.starts_on,
    ends_on: endsOn,
    pay_period: "biweekly",
    pay_day_rule: "anchor",
    pay_anchor_date: input.pay_anchor_date,
    base_salary: input.base_salary,
    currency: input.currency,
    us_elections: {
      w4_filing_status: e.w4_filing_status,
      retirement_401k_rate: e.retirement_401k_rate,
      employer_match_rate: e.employer_match_rate,
      medical: e.medical,
      dental_vision: e.dental_vision,
      hsa: e.hsa,
    },
  };
}

/**
 * A Chilean regime: pesos only, the AFP with a published worker rate in the newest parameters
 * month, a known line kind per side, a UF on file for a plan in UF.
 */
function validateClRegime(input: ClIncomeRegimeInput): ClIncomeRegimeDraft {
  const { employer, shortName, endsOn } = validateCommon(input);
  const rut = input.employer_rut?.trim() || null;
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
    jurisdiction: "cl",
    employer_name: employer,
    short_name: shortName,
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

/** The row's columns in `REGIME_WRITE_COLUMNS` order: a US regime leaves the Chilean ones null, a Chilean one the anchor. */
const REGIME_WRITE_COLUMNS = [
  "jurisdiction", "employer_name", "short_name", "employer_rut", "starts_on", "ends_on", "pay_period", "pay_day_rule", "pay_anchor_date",
  "contract_type", "base_salary", "currency", "gratification", "pension_fund", "health_plan_amount", "health_plan_currency",
] as const;

function regimeParams(d: IncomeRegimeDraft): (string | number | null)[] {
  const cl = isClRegime(d) ? d : null;
  return [
    d.jurisdiction, d.employer_name, d.short_name, d.employer_rut, d.starts_on, d.ends_on, d.pay_period, d.pay_day_rule,
    cl ? null : (d as UsIncomeRegimeDraft).pay_anchor_date,
    cl?.contract_type ?? null, d.base_salary, d.currency, cl?.gratification ?? null, cl?.pension_fund ?? null,
    cl?.health_plan_amount ?? null, cl?.health_plan_currency ?? null,
  ];
}

/** A regime's lines (Chilean) or elections (US), replacing what the regime had under either jurisdiction. */
function writeDetails(regimeId: number, d: IncomeRegimeDraft): void {
  writeLines(regimeId, isClRegime(d) ? d.lines : []);
  db.prepare(`DELETE FROM income_regime_us_elections WHERE regime_id = ?`).run(regimeId);
  if (isClRegime(d)) return;
  const e = d.us_elections;
  db.prepare(
    `INSERT INTO income_regime_us_elections (regime_id, w4_filing_status, retirement_401k_rate, employer_match_rate, medical, dental_vision, hsa)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(regimeId, e.w4_filing_status, e.retirement_401k_rate, e.employer_match_rate, e.medical, e.dental_vision, e.hsa);
}

export function createIncomeRegime(input: ClIncomeRegimeInput): ClIncomeRegime;
export function createIncomeRegime(input: UsIncomeRegimeInput): UsIncomeRegime;
export function createIncomeRegime(input: IncomeRegimeInput): IncomeRegime;
export function createIncomeRegime(input: IncomeRegimeInput): IncomeRegime {
  const d = validateIncomeRegimeInput(input);
  assertNoOverlappingRegime(d, null);
  const id = db.transaction(() => {
    const r = db
      .prepare(`INSERT INTO income_regimes (${REGIME_WRITE_COLUMNS.join(", ")}) VALUES (${REGIME_WRITE_COLUMNS.map(() => "?").join(", ")})`)
      .run(...regimeParams(d));
    const newId = Number(r.lastInsertRowid);
    writeDetails(newId, d);
    return newId;
  })();
  return getIncomeRegime(id)!;
}

/** Replaces a regime's values and its lines or elections whole (its jurisdiction too); 404 when there is no such regime. */
export function updateIncomeRegime(id: number, input: ClIncomeRegimeInput): ClIncomeRegime;
export function updateIncomeRegime(id: number, input: UsIncomeRegimeInput): UsIncomeRegime;
export function updateIncomeRegime(id: number, input: IncomeRegimeInput): IncomeRegime;
export function updateIncomeRegime(id: number, input: IncomeRegimeInput): IncomeRegime {
  const existing = getIncomeRegime(id);
  if (!existing) throw new InputError(`no income regime ${id}`, 404);
  const validated = validateIncomeRegimeInput(input);
  // An edit that leaves the short name out (a tab from before the field existed) keeps the stored
  // one; only an explicit null or blank clears it.
  const d: IncomeRegimeDraft = input.short_name === undefined ? { ...validated, short_name: existing.short_name } : validated;
  assertNoOverlappingRegime(d, id);
  db.transaction(() => {
    db.prepare(`UPDATE income_regimes SET ${REGIME_WRITE_COLUMNS.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).run(...regimeParams(d), id);
    writeDetails(id, d);
  })();
  return getIncomeRegime(id)!;
}

/** Deletes a regime and its lines or elections; 404 when there is no such regime. */
export function deleteIncomeRegime(id: number): void {
  const r = db.prepare(`DELETE FROM income_regimes WHERE id = ?`).run(id);
  if (r.changes === 0) throw new InputError(`no income regime ${id}`, 404);
}

/* ------------------------------ months and simulation ------------------------------ */

/** The day a regime's salary of `periodMonth` is expected (the only rule: the month's last Chile bank day). */
export function expectedPayDay(periodMonth: string): string {
  return lastChileBankDayOfMonth(periodMonth);
}

/**
 * The days of `periodMonth` the regime pays, on the 30-day payroll month (module header): 0 when it
 * covers no day of the month, else 1–30.
 */
export function regimeDaysPaid(regime: Pick<IncomeRegimeDraft, "starts_on" | "ends_on">, periodMonth: string): number {
  const first = `${periodMonth}-01`;
  const last = monthEndUtcYmd(periodMonth);
  if (regime.starts_on > last || (regime.ends_on != null && regime.ends_on < first)) return 0;
  const startDay = regime.starts_on >= first ? Math.min(Number(regime.starts_on.slice(8, 10)), PAYROLL_MONTH_DAYS) : 1;
  const endDay =
    regime.ends_on != null && regime.ends_on < last ? Math.min(Number(regime.ends_on.slice(8, 10)), PAYROLL_MONTH_DAYS) : PAYROLL_MONTH_DAYS;
  // Working through the month's last calendar day is paid through day 30 of the payroll month, so
  // February's last days count up to 30 (the 10th to the 28th = 21 days, the 28th alone = 3).
  return Math.max(0, endDay - (startDay - 1));
}

/** Whether the regime pays any of `periodMonth` (`regimeDaysPaid` > 0). */
export function regimePaysMonth(regime: Pick<IncomeRegimeDraft, "starts_on" | "ends_on">, periodMonth: string): boolean {
  return regimeDaysPaid(regime, periodMonth) > 0;
}

/**
 * The day an employer's payslip of `periodMonth` is expected: the month's last Chile bank day; the
 * month's last calendar day when its first regime (`regimes` in start order) starts after that day.
 */
export function groupExpectedPayDay(regimes: readonly Pick<IncomeRegimeDraft, "starts_on" | "ends_on">[], periodMonth: string): string {
  const payDay = expectedPayDay(periodMonth);
  const firstStart = regimes[0]?.starts_on;
  if (firstStart == null) throw new Error(`income regime: no regime in the payslip of ${periodMonth}`);
  if (firstStart.slice(0, 7) === periodMonth && firstStart > payDay) return monthEndUtcYmd(periodMonth);
  return payDay;
}

/**
 * The Chilean regimes paying days of `periodMonth` (the monthly payslip grouping's input). US
 * regimes are projected per pay date (docs/history/us-income-regime-plan.md, W3), not here.
 */
export function activeRegimesForMonth(periodMonth: string): ClIncomeRegime[] {
  return listClIncomeRegimes().filter((r) => regimePaysMonth(r, periodMonth));
}

/** A Chilean regime (stored, or a draft with no id) as a segment of a month's payslip. */
export type PayslipGroupRegime = ClIncomeRegimeDraft & { id: number | null };

/**
 * One employer's regimes paying days of a month, in start order (then id), and the days each pays
 * in this payslip (0 for a regime whose days the earlier ones already took: no segment, still a member).
 */
export type PayslipGroup<R extends PayslipGroupRegime = ClIncomeRegime> = { regimes: R[]; days: number[] };

const byStart = (a: PayslipGroupRegime, b: PayslipGroupRegime) =>
  a.starts_on.localeCompare(b.starts_on) || (a.id ?? Number.MAX_SAFE_INTEGER) - (b.id ?? Number.MAX_SAFE_INTEGER);

const employerOf = (r: Pick<IncomeRegimeDraft, "employer_name" | "employer_rut">) => ({ name: r.employer_name, rut: r.employer_rut });

/**
 * The month's payslips (module header): the regimes that pay days of `periodMonth`, joined into
 * connected components of `sameEmployer`, each in start order with its days worked out per group
 * (each at most 30 − the earlier ones' days); groups in the order of their first regime.
 */
export function payslipGroupsForMonth<R extends PayslipGroupRegime>(regimes: readonly R[], periodMonth: string): PayslipGroup<R>[] {
  const active = [...regimes].sort(byStart).filter((r) => regimeDaysPaid(r, periodMonth) > 0);
  // Union-find over the employer relation: a group is a connected component.
  const parent = active.map((_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!)));
  for (let i = 0; i < active.length; i++) {
    for (let j = 0; j < i; j++) {
      if (sameEmployer(employerOf(active[i]!), employerOf(active[j]!))) parent[root(i)] = root(j);
    }
  }
  const byRoot = new Map<number, R[]>();
  active.forEach((r, i) => byRoot.set(root(i), [...(byRoot.get(root(i)) ?? []), r]));
  return [...byRoot.values()].map((members) => {
    let taken = 0;
    const days = members.map((r) => {
      const d = Math.min(regimeDaysPaid(r, periodMonth), PAYROLL_MONTH_DAYS - taken);
      taken += d;
      return d;
    });
    // Unreachable by construction (each regime takes at most what is left): an assertion.
    if (taken > PAYROLL_MONTH_DAYS) throw new Error(`income regime: a payslip of ${periodMonth} pays ${taken} days`);
    return { regimes: members, days };
  });
}

/** The employer's one simulated payslip for `periodMonth` (parameters, minimum wage and UF as the module header says). */
export function simulatePayslipGroup(group: PayslipGroup<PayslipGroupRegime>, periodMonth: string): SimulatedPayslip {
  if (group.regimes.length === 0) throw new Error(`income regime: an empty payslip group of ${periodMonth}`);
  const payDay = groupExpectedPayDay(group.regimes, periodMonth);
  const all = loadPayrollParameters();
  const params = payrollParametersForMonth(periodMonth, all);
  const minimumWage = payrollMinimumWageForMonth(periodMonth, all);
  let ufClp: number;
  try {
    ufClp = ufProjector().ufOn(payDay);
  } catch (e) {
    // The UF projector throws only for a series it cannot read the day from (empty, or no year of history).
    throw new RegimeSimulationError("no_uf", `income regime: no UF for ${payDay} (${e instanceof Error ? e.message : String(e)})`, { cause: e });
  }
  const segments: SimulatedSegment[] = group.regimes
    .map((regime, i) => ({ regimeId: regime.id, regime, daysPaid: group.days[i]! }))
    .filter((seg) => seg.daysPaid > 0);
  return simulatePayslip({ segments, periodMonth, payDay, params, minimumWage, ufClp });
}

/** A month's payslip of a regime's employer, or why the data cannot simulate it. */
export type RegimeMonthSimulation = {
  /** The employer's payslip of the month (null when it cannot be simulated, and for a US regime). */
  simulated: SimulatedPayslip | null;
  expected_on: string;
  simulation_error: { code: RegimeSimulationError["code"]; message: string } | null;
  /** A US regime's pays of the month, oldest first; null for a Chilean regime. */
  us_pays: UsRegimePayView[] | null;
};

/** A US pay as the regime view shows it: the deposit day, and the simulated stub unless one is on file. */
export type UsRegimePayView = {
  pay_date: string;
  on_file: boolean;
  stub: { currency: string; gross: number; deductions: number; net: number; lines: { side: PayslipLineSide; kind: string; label: string; amount: number }[] } | null;
};

/**
 * A US regime's month: its pays landing in the month (`usRegimePaysOfMonth`), expected on the first
 * one's day; null when none lands in it. A pay the law table cannot simulate is the error.
 */
function usRegimeMonthSimulation(regime: UsIncomeRegimeDraft, periodMonth: string): RegimeMonthSimulation | null {
  const dates = usBiweeklyPayDates(regime.pay_anchor_date, `${periodMonth}-01`, monthEndUtcYmd(periodMonth), regime.ends_on);
  if (dates.length === 0) return null;
  const expectedOn = dates[0]!.paid;
  try {
    const pays = usRegimePaysOfMonth(regime, periodMonth).map(
      (p): UsRegimePayView => ({
        pay_date: p.date.paid,
        on_file: p.on_file,
        stub: p.stub && {
          currency: regime.currency,
          gross: p.stub.gross,
          deductions: p.stub.deductions,
          net: p.stub.net,
          lines: p.stub.lines.map((l) => ({ side: l.side, kind: l.kind, label: l.label, amount: l.amount })),
        },
      })
    );
    return { simulated: null, expected_on: expectedOn, simulation_error: null, us_pays: pays };
  } catch (e) {
    if (!(e instanceof RegimeSimulationError)) throw e;
    return { simulated: null, expected_on: expectedOn, simulation_error: { code: e.code, message: e.message }, us_pays: [] };
  }
}

/**
 * The month's payslip a regime (stored or a draft) is part of: the regime with the OTHER stored
 * regimes of its employer paying days of the month (every one but `selfId`, the stored regime the
 * draft is). Null when the regime pays no day of the month. A US regime has no monthly payslip: its
 * pays of the month (`usRegimeMonthSimulation`).
 */
export function regimeMonthSimulation(regime: IncomeRegimeDraft, selfId: number | null, periodMonth: string): RegimeMonthSimulation | null {
  // A US regime's pays decide its month: one scheduled on its start may land in the month before it.
  if (!isClRegime(regime)) return usRegimeMonthSimulation(regime, periodMonth);
  if (!regimePaysMonth(regime, periodMonth)) return null;
  // The projection's own grouping over every stored Chilean regime, the draft in its stored self's place.
  const self: PayslipGroupRegime = { ...regime, id: selfId };
  const stored: PayslipGroupRegime[] = listClIncomeRegimes().filter((o) => o.id !== selfId);
  const group = payslipGroupsForMonth([...stored, self], periodMonth).find((g) => g.regimes.includes(self))!;
  const expectedOn = groupExpectedPayDay(group.regimes, periodMonth);
  try {
    return { simulated: simulatePayslipGroup(group, periodMonth), expected_on: expectedOn, simulation_error: null, us_pays: null };
  } catch (e) {
    if (!(e instanceof RegimeSimulationError)) throw e;
    return { simulated: null, expected_on: expectedOn, simulation_error: { code: e.code, message: e.message }, us_pays: null };
  }
}

/**
 * The form's preview: a request's regime (validated) combined with its employer's other stored
 * regimes for `periodMonth`; `id` = the stored regime being edited (404 when there is none). Dates
 * overlapping another regime of the employer are refused as on save.
 */
export function previewIncomeRegimeMonth(input: IncomeRegimeInput, id: number | null, periodMonth: string): RegimeMonthSimulation | null {
  if (id != null && !getIncomeRegime(id)) throw new InputError(`no income regime ${id}`, 404);
  const draft = validateIncomeRegimeInput(input);
  assertNoOverlappingRegime(draft, id);
  return regimeMonthSimulation(draft, id, periodMonth);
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
 * Whether one of the month's payslips is the regime's: with one employer's payslip expected that
 * month (one payslip group) any of them is (the employer's printed name need not be the one
 * declared); with several, by RUT when both name one, else by the employer-name tokens the payroll
 * linker reads (`employerMatchTokens`).
 */
export function payslipOnFileForRegime(
  regime: Pick<IncomeRegimeDraft, "employer_name" | "employer_rut">,
  payslips: readonly PayslipEmployer[],
  activeGroupCount: number
): boolean {
  if (activeGroupCount === 1) return payslips.length > 0;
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

/**
 * Refuses a regime whose dates overlap another regime of the same employer (`InputError` naming
 * `starts_on`), and one whose employer name is another regime's of the same jurisdiction while both
 * state different RUTs (`InputError` naming `employer_rut`): one name names one employer within a
 * payroll, so `sameEmployer` is consistent. A Chilean RUT and a US EIN under one name are two legal
 * entities of one company (an intra-company transfer), never the same employer.
 */
export function assertNoOverlappingRegime(draft: IncomeRegimeDraft, selfId: number | null): void {
  for (const other of listIncomeRegimes()) {
    if (other.id === selfId) continue;
    if (
      draft.jurisdiction === other.jurisdiction &&
      draft.employer_rut &&
      other.employer_rut &&
      normalizeEmployerName(draft.employer_name) === normalizeEmployerName(other.employer_name) &&
      normalizeRut(draft.employer_rut) !== normalizeRut(other.employer_rut)
    ) {
      throw new InputError(
        `employer_rut: ${draft.employer_rut} differs from regime ${other.id}'s ${other.employer_rut} under the same employer name «${other.employer_name}»`
      );
    }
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
        ORDER BY period_month DESC, source_pdf DESC LIMIT 1`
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
    .prepare(`SELECT side, section, kind, label, amount FROM ${PAYSLIP_LINES_SQL} WHERE payslip_id = ? ORDER BY position`)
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
    jurisdiction: "cl",
    employer_name: p.employer_name,
    short_name: null,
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
