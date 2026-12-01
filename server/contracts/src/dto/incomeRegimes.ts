/**
 * DTOs for /api/income/regimes (see server incomeRegimes.ts, simulatedPayslip.ts). A Chilean
 * payslip is pesos by nature: a simulated payslip's amounts are pesos, whatever the display unit.
 */

/**
 * Why a regime cannot be simulated for a month (the client words it by code; `message` is an
 * English diagnostic): no payroll parameters on or before the month, no worker rate for its AFP in
 * the parameters month used, no UF for the pay day, a currency the simulation does not read, no
 * minimum wage stored on or before the month for a payslip with a legal gratification.
 */
export type RegimeSimulationErrorCode = "no_parameters" | "no_pension_rate" | "no_uf" | "unsupported_currency" | "no_minimum_wage" | "no_us_tax_year";

/** Why the newest payslip cannot be read as a regime: no base-salary line, a line without its kind, an Isapre plan without the payslip's UF. */
export type PayslipPrefillErrorCode = "no_base_salary" | "line_without_kind" | "plan_without_uf";

export interface RegimeSimulationErrorDto {
  code: RegimeSimulationErrorCode;
  message: string;
}

export interface PayslipPrefillErrorDto {
  code: PayslipPrefillErrorCode;
  message: string;
}

/** One extra payslip line of a regime, in its currency. */
export interface IncomeRegimeLineDto {
  position: number;
  side: "haber" | "descuento";
  /** A payslip line kind (`payslipLineKinds.ts`). */
  kind: string;
  /** A haber: whether it is taxable pay; null on a descuento. */
  taxable: boolean | null;
  label: string;
  amount: number;
  currency: string;
}

/**
 * A Chilean regime's contract values as declared (or prefilled), without what the store adds:
 * monthly, `base_salary` per month, AFP, Isapre, gratificación.
 */
export interface ClIncomeRegimeDraftDto {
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
  /** An Isapre plan's price in its currency (UF or pesos); null = the legal 7 % only. */
  health_plan_amount: number | null;
  health_plan_currency: string | null;
  lines: IncomeRegimeLineDto[];
}

/** A US W-2 employee's elections: the W-4 status, rates as fractions of gross, cafeteria amounts per pay period. */
export interface UsRegimeElectionsDto {
  w4_filing_status: "single" | "married_jointly";
  retirement_401k_rate: number;
  employer_match_rate: number;
  medical: number;
  dental_vision: number;
  hsa: number;
}

/**
 * A US W-2 regime's values: `employer_rut` holds the EIN, `base_salary` the ANNUAL salary, paid
 * every 14 days from `pay_anchor_date`, in the regime's currency (dollars).
 */
export interface UsIncomeRegimeDraftDto {
  jurisdiction: "us";
  employer_name: string;
  /** How the app names the employer to a person; null = the legal name. */
  short_name: string | null;
  employer_rut: string;
  starts_on: string;
  ends_on: string | null;
  pay_period: "biweekly";
  pay_day_rule: "anchor";
  pay_anchor_date: string;
  base_salary: number;
  currency: string;
  us_elections: UsRegimeElectionsDto;
}

/** A regime of either payroll (`jurisdiction`: the payroll's, never the person's tax residency). */
export type IncomeRegimeDraftDto = ClIncomeRegimeDraftDto | UsIncomeRegimeDraftDto;

type StoredRegimeDto = { id: number; created_at: string };
export type ClIncomeRegimeDto = ClIncomeRegimeDraftDto & StoredRegimeDto;
export type UsIncomeRegimeDto = UsIncomeRegimeDraftDto & StoredRegimeDto;
export type IncomeRegimeDto = ClIncomeRegimeDto | UsIncomeRegimeDto;

/** One line of a simulated payslip, in pesos. */
export interface SimulatedPayslipLineDto {
  side: "haber" | "descuento";
  kind: string;
  label: string;
  amount: number;
  taxable?: boolean;
}

/** One contract a simulated payslip pays days of. */
export interface SimulatedPayslipSegmentDto {
  /** The stored regime; null for the unsaved draft of a preview. */
  regime_id: number | null;
  contract_type: "indefinite" | "fixed_term";
  /** Its days of the month, on the 30-day payroll month (a count, not money). */
  days_paid: number;
}

/**
 * The ONE payslip an employer is expected to print for a month, in pesos: every regime of that
 * employer paying days of the month is a segment of it (a fixed term to the 7th and an indefinite
 * contract from the 8th are one payslip of 7 + 23 days).
 */
export interface SimulatedPayslipDto {
  period_month: string;
  pay_day: string;
  /** The days of the month paid, Σ of the segments' on the 30-day payroll month (30 = a full month; a start or end month's earnings are prorated by days ÷ 30). */
  days_paid: number;
  /** The contracts it pays, in start order (the last is the one in force at pay day). */
  segments: SimulatedPayslipSegmentDto[];
  lines: SimulatedPayslipLineDto[];
  gross: number;
  deductions: number;
  net: number;
  expense_deductions: number;
  payroll_savings: number;
  voluntary_savings: number;
}

/**
 * A regime with the current month's simulated payslip (null when the regime pays no salary this
 * month, or cannot be simulated): its employer's one payslip of the month, the same on every regime
 * of that employer paying days of it. A US regime has no monthly payslip: `simulated` is null and
 * `us_pays` lists its biweekly pays of the month, `expected_on` the first one's day.
 */
/** One line of a simulated US pay stub, in the regime's currency (`memo`: the employer's match, outside the sums). */
export interface SimulatedUsPayStubLineDto {
  side: "haber" | "descuento" | "memo";
  kind: string;
  label: string;
  amount: number;
}

/** A simulated US pay stub, in `currency` (the regime's), to the cent. */
export interface SimulatedUsPayStubDto {
  currency: string;
  gross: number;
  deductions: number;
  net: number;
  lines: SimulatedUsPayStubLineDto[];
}

/** One biweekly pay of a US regime in the month: on file (its stub is the real one, `stub` null) or simulated. */
export interface UsRegimePayDto {
  /** The day the deposit lands (the US bank business day on or before the scheduled date). */
  pay_date: string;
  on_file: boolean;
  stub: SimulatedUsPayStubDto | null;
}

export type RegimeMonthSimulationDto = {
  simulated: SimulatedPayslipDto | null;
  /** The current month's expected pay day of the employer's payslip; null when the regime pays no salary this month. */
  expected_on: string | null;
  /** Why this month's data cannot simulate the regime; null otherwise. */
  simulation_error: RegimeSimulationErrorDto | null;
  /** A US regime's pays landing this month, oldest first (empty when none); null for a Chilean regime. */
  us_pays: UsRegimePayDto[] | null;
};
/** How the app names the regime's employer to a person (`regimeDisplayName`: the short name, else the legal name). */
type RegimeDisplayNameDto = { display_name: string };
export type ClIncomeRegimeViewDto = ClIncomeRegimeDto & RegimeMonthSimulationDto & RegimeDisplayNameDto;
export type UsIncomeRegimeViewDto = UsIncomeRegimeDto & RegimeMonthSimulationDto & RegimeDisplayNameDto;
export type IncomeRegimeViewDto = ClIncomeRegimeViewDto | UsIncomeRegimeViewDto;

/** A new regime's form values read off a Chilean payslip: the payslip may not name its AFP. */
export interface IncomeRegimePrefillDto extends Omit<ClIncomeRegimeDraftDto, "pension_fund"> {
  pension_fund: string | null;
}

/** `GET /api/income/regimes`. */
export interface IncomeRegimesResponse {
  regimes: IncomeRegimeViewDto[];
  /** Contract values read from the newest Chilean salary payslip on file, for a new regime's form; null without one. */
  prefill: IncomeRegimePrefillDto | null;
  /** Why the newest payslip cannot be read as a regime; null when it can or there is none. */
  prefill_error: PayslipPrefillErrorDto | null;
  /** The AFP keys with a published worker rate in the newest parameters month, sorted (the form's choices). */
  pension_funds: string[];
}

/**
 * `POST /api/income/regimes/simulate`: the current month's payslip of the body's regime combined with
 * the other stored regimes of its employer (all but the body's `id`, the regime being edited), nothing stored.
 */
export type IncomeRegimeSimulateResponse = RegimeMonthSimulationDto;
