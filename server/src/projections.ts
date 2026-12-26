/**
 * Net-worth projections (/projections): one **real** (today's-money) trajectory in the display
 * unit — accumulation compounds the invested portion monthly and adds the aporte; the
 * non-invested remainder (real estate, cash) holds its purchasing power flat — then, from the
 * retirement month, three comparable drawdown strategies over the total balance. Nominal lines
 * derive from the real path with the unit's inflation input: projecting two independent nominal
 * paths per currency would drift incoherently, so both currency views share the real trajectory.
 *
 * The engine is pure (`runProjectionEngine`); the endpoint seeds defaults from history
 * (`buildProjectionsPayload`): base = last dashboard overview point, aporte = trailing-24-month
 * average of personal deposits into retirement + brokerage accounts.
 */
import { getDashboardOverviewBlock, type TsUnit } from "./valuationTimeseries.js";
import { loadMergedDisplayDepositInflowEvents } from "./accountDeposits.js";
import { accountIdsInPortfolioGroupForTotals } from "./portfolioGroupTree.js";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import { coreCurrencyCodes, roundToCurrency } from "./displayUnits.js";
import { convertCurrency, hasStoredRates } from "./rates.js";
import { NoDataYetError, requireLedgerData } from "./noDataYet.js";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import {
  PROJECTION_INFLATION_BOUNDS,
  PROJECTION_MONEY_BOUNDS,
  PROJECTION_NUMBER_PARAM_BOUNDS,
  PROJECTION_RETIRE_AGE,
} from "nw-tracker-contracts/dto/apiConstants";
import type {
  ProjectionsChartLine,
  ProjectionsCompositionSegment,
  ProjectionsGlance,
  ProjectionsStrategy,
} from "nw-tracker-contracts/dto/projections";

/** User's birth month — retirement age is measured from here. */
export const PROJECTION_BIRTH_MONTH = "1992-01";
export { PROJECTION_RETIRE_AGE };

/** USD reference levels for the projection horizon (superset of the patrimonio milestones). */
export const PROJECTION_USD_MILESTONES = [250_000, 500_000, 750_000, 1_000_000, 1_500_000, 2_000_000] as const;

/**
 * The projection's parameters, every money input in the RESPONSE's unit (today's money). A
 * request may type a money input in another currency (`<key>_currency`); it is converted into
 * the unit at today's stored rate (`projectionParamsFromQuery`).
 */
export type ProjectionParams = {
  /** Annual real return during accumulation (%). */
  real_return_pct: number;
  /** Monthly aporte, today's money. */
  monthly_aporte: number;
  /** Annual inflation (%) per core currency: the nominal line of a unit uses its own. */
  inflation_pct: Record<string, number>;
  /** Annual real return after retirement (%). */
  retire_return_pct: number;
  end_age: number;
  /** Strategy 1: X% of the retirement balance per year, constant in real terms. */
  swr_pct: number;
  /** Strategy 2: Y% of the current balance per year. */
  pct_balance_pct: number;
  /** Strategy 3: desired TOTAL real monthly income, today's money (0 = SWR income + rent). */
  monthly_income: number;
  /** Share of the non-invested remainder (RE, cash) liquidated into the drawdown pot at retirement. */
  liquidate_other_pct: number;
  /** Passive real monthly income during retirement (e.g. rent), today's money. Adds to every
   * strategy's income; the fixed-income pot only funds the target minus this. */
  monthly_rent: number;
};

/** The plain numeric parameters (no currency); their bounds are the contracts' (shared with the form). */
export { PROJECTION_INFLATION_BOUNDS, PROJECTION_MONEY_BOUNDS, PROJECTION_NUMBER_PARAM_BOUNDS };

export type ProjectionNumberParam = keyof typeof PROJECTION_NUMBER_PARAM_BOUNDS;

/** The money parameters: an amount in the currency the request names (`<key>_currency`, default the unit). */
export const PROJECTION_MONEY_PARAMS = ["monthly_aporte", "monthly_income", "monthly_rent"] as const;
export type ProjectionMoneyParam = (typeof PROJECTION_MONEY_PARAMS)[number];


/**
 * Default annual inflation per core currency — ASSUMPTIONS, not forecasts: CLP 3,5 % (the
 * Banco Central's 3 % target plus the recent overshoot), USD 2,5 % (a developed-market rate a
 * little above the Fed's 2 %), EUR 2,0 % (the ECB's medium-term target). A core currency
 * without a default fails the request: add its row here when `currencies` gains one.
 */
export const PROJECTION_INFLATION_DEFAULT_PCT: Readonly<Record<string, number>> = {
  clp: 3.5,
  usd: 2.5,
  eur: 2.0,
};

/** The query key of a currency's inflation input (`inflation_eur_pct`). */
export function projectionInflationParamKey(code: string): string {
  return `inflation_${code}_pct`;
}

/** A request parameter out of its bounds or naming an unknown currency (the route answers 400). */
export class ProjectionParamError extends Error {}

function monthAdd(mk: string, n: number): string {
  const [y, m] = mk.split("-").map(Number);
  const d = new Date(Date.UTC(y!, m! - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

function monthsBetween(fromMk: string, toMk: string): number {
  const [fy, fm] = fromMk.split("-").map(Number);
  const [ty, tm] = toMk.split("-").map(Number);
  return (ty! - fy!) * 12 + (tm! - fm!);
}

function monthEndYmd(mk: string): string {
  const [y, m] = mk.split("-").map(Number);
  return new Date(Date.UTC(y!, m!, 0)).toISOString().slice(0, 10);
}

/** Age in whole years at the given month. */
export function ageAtMonth(mk: string): number {
  return Math.floor(monthsBetween(PROJECTION_BIRTH_MONTH, mk) / 12);
}

function monthlyRate(annualPct: number): number {
  return Math.pow(1 + annualPct / 100, 1 / 12) - 1;
}

export type ProjectionEngineInput = {
  /** Total net worth and invested portion, display unit, today's money. */
  base_total: number;
  base_invested: number;
  /** First projected month (YYYY-MM). */
  start_month: string;
  monthly_aporte: number;
  real_return_pct: number;
  retire_return_pct: number;
  /** The display unit's inflation (nominal line derivation). */
  inflation_pct: number;
  end_age: number;
  swr_pct: number;
  pct_balance_pct: number;
  /** Desired TOTAL real monthly income; 0 → SWR income + rent. */
  monthly_income: number;
  /** Share (0–100) of the non-invested remainder liquidated into the pot at retirement. */
  liquidate_other_pct: number;
  /** Passive real monthly income during retirement (display unit). */
  monthly_rent: number;
};

export type ProjectionEngineResult = {
  points: Record<string, string | number | null>[];
  retire_month: string;
  /** Months of accumulation, each adding one aporte (the first projected month through the retirement month). */
  accumulation_months: number;
  /** The drawdown pot at retirement: invested + liquidate_other_pct% of the remainder. */
  balance_at_retire: number;
  invested_at_retire: number;
  total_at_retire: number;
  /** Passive income echoed back (summary incomes below include it). */
  monthly_rent: number;
  swr_monthly_income: number;
  pct_balance_initial_monthly_income: number;
  fixed_monthly_income: number;
  /** Age when the strategy's balance hits zero; null = lasts past end_age. */
  swr_depletion_age: number | null;
  fixed_income_depletion_age: number | null;
};

export function runProjectionEngine(input: ProjectionEngineInput): ProjectionEngineResult {
  const retireMonth = monthAdd(PROJECTION_BIRTH_MONTH, PROJECTION_RETIRE_AGE * 12);
  const endMonth = monthAdd(PROJECTION_BIRTH_MONTH, input.end_age * 12);
  if (input.start_month >= retireMonth) {
    throw new Error(`start_month ${input.start_month} is past the retirement month ${retireMonth}`);
  }
  const rAcc = monthlyRate(input.real_return_pct);
  const rRet = monthlyRate(input.retire_return_pct);
  const inflM = monthlyRate(input.inflation_pct);
  const other = input.base_total - input.base_invested;

  const points: Record<string, string | number | null>[] = [];

  // Accumulation: invested compounds + aporte; "other" (RE, cash) holds real value flat.
  let invested = input.base_invested;
  let monthsFromStart = 0;
  for (let mk = input.start_month; mk <= retireMonth; mk = monthAdd(mk, 1)) {
    invested = invested * (1 + rAcc) + input.monthly_aporte;
    monthsFromStart += 1;
    const real = invested + other;
    points.push({
      as_of_date: monthEndYmd(mk),
      proj_nw: Math.round(real),
      proj_invested: Math.round(invested),
      proj_nw_nominal: Math.round(real * Math.pow(1 + inflM, monthsFromStart)),
    });
  }

  const investedAtRetire = invested;
  const totalAtRetire = invested + other;
  const balanceAtRetire =
    investedAtRetire + (totalAtRetire - investedAtRetire) * (input.liquidate_other_pct / 100);
  const rent = Math.max(0, input.monthly_rent);
  // Pot withdrawals: SWR / %-of-balance are pot-defined (rent adds on top of the income);
  // the fixed strategy targets TOTAL income, so the pot only funds the part rent doesn't cover.
  const swrMonthly = (balanceAtRetire * input.swr_pct) / 100 / 12;
  const fixedTargetTotal = input.monthly_income > 0 ? input.monthly_income : swrMonthly + rent;
  const fixedMonthly = Math.max(0, fixedTargetTotal - rent);
  const pctInitialMonthly = (balanceAtRetire * input.pct_balance_pct) / 100 / 12;

  // Decumulation: each strategy runs on its own copy of the total balance.
  let swr = balanceAtRetire;
  let pctBal = balanceAtRetire;
  let fixed = balanceAtRetire;
  let swrDepletion: number | null = null;
  let fixedDepletion: number | null = null;
  const retirePoint = points[points.length - 1]!;
  retirePoint.proj_swr = Math.round(swr);
  retirePoint.proj_pct_balance = Math.round(pctBal);
  retirePoint.proj_fixed_income = Math.round(fixed);

  for (let mk = monthAdd(retireMonth, 1); mk <= endMonth; mk = monthAdd(mk, 1)) {
    const row: Record<string, string | number | null> = { as_of_date: monthEndYmd(mk) };
    if (swr > 0) {
      swr = swr * (1 + rRet) - swrMonthly;
      if (swr <= 0) {
        swr = 0;
        if (swrDepletion == null) swrDepletion = ageAtMonth(mk);
      }
      row.proj_swr = Math.round(swr);
    }
    pctBal = pctBal * (1 + rRet) - (pctBal * input.pct_balance_pct) / 100 / 12;
    row.proj_pct_balance = Math.round(pctBal);
    if (fixed > 0) {
      fixed = fixed * (1 + rRet) - fixedMonthly;
      if (fixed <= 0) {
        fixed = 0;
        if (fixedDepletion == null) fixedDepletion = ageAtMonth(mk);
      }
      row.proj_fixed_income = Math.round(fixed);
    }
    points.push(row);
  }

  return {
    points,
    retire_month: retireMonth,
    accumulation_months: monthsFromStart,
    balance_at_retire: Math.round(balanceAtRetire),
    invested_at_retire: Math.round(investedAtRetire),
    total_at_retire: Math.round(totalAtRetire),
    monthly_rent: Math.round(rent),
    swr_monthly_income: Math.round(swrMonthly + rent),
    pct_balance_initial_monthly_income: Math.round(pctInitialMonthly + rent),
    fixed_monthly_income: Math.round(fixedTargetTotal),
    swr_depletion_age: swrDepletion,
    fixed_income_depletion_age: fixedDepletion,
  };
}

/** Trailing-24-month average of personal deposits into retirement + brokerage accounts (CLP/month). */
export function defaultMonthlyAporteClp(): number {
  const ids = [
    ...accountIdsInPortfolioGroupForTotals("retirement"),
    ...accountIdsInPortfolioGroupForTotals("brokerage"),
  ];
  if (ids.length === 0) return 0;
  const cutoff = monthAdd(chileCalendarTodayYmd().slice(0, 7), -24);
  let total = 0;
  for (const events of loadMergedDisplayDepositInflowEvents(ids).values()) {
    for (const e of events) {
      if (e.occurred_on.slice(0, 7) >= cutoff && e.amt > 0) total += e.amt;
    }
  }
  return Math.round(total / 24);
}

export const PROJECTION_DEFAULTS = {
  real_return_pct: 5,
  retire_return_pct: 4,
  end_age: 95,
  swr_pct: 4,
  pct_balance_pct: 5,
  liquidate_other_pct: 0,
} as const satisfies Record<ProjectionNumberParam, number>;

/** Each core currency's default inflation; throws for a core currency without one. */
export function projectionInflationDefaults(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const code of coreCurrencyCodes()) {
    const v = PROJECTION_INFLATION_DEFAULT_PCT[code];
    if (v == null) throw new Error(`projections: no default inflation for core currency ${code}`);
    out[code] = v;
  }
  return out;
}

function parseBoundedNumber(key: string, raw: unknown, [min, max]: readonly [number, number]): number | null {
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new ProjectionParamError(`${key} must be a number in [${min}, ${max}]`);
  }
  return n;
}

/**
 * The parameters a `GET /api/projections` query asks for, in `unit`: the numeric inputs as given
 * (else their defaults), one inflation per core currency (`inflation_<code>_pct`), and each money
 * input converted from the currency it was typed in (`<key>_currency`, default `unit`) at today's
 * stored rate. The default aporte (trailing deposits) is pesos, converted the same way. Throws
 * `ProjectionParamError` on a bad value.
 */
export function projectionParamsFromQuery(query: Record<string, unknown>, unit: TsUnit): ProjectionParams {
  const today = chileCalendarTodayYmd();
  const numbers = { ...PROJECTION_DEFAULTS } as Record<ProjectionNumberParam, number>;
  for (const key of Object.keys(PROJECTION_NUMBER_PARAM_BOUNDS) as ProjectionNumberParam[]) {
    const v = parseBoundedNumber(key, query[key], PROJECTION_NUMBER_PARAM_BOUNDS[key]);
    if (v != null) numbers[key] = v;
  }
  const inflation_pct = projectionInflationDefaults();
  for (const code of Object.keys(inflation_pct)) {
    const key = projectionInflationParamKey(code);
    const v = parseBoundedNumber(key, query[key], PROJECTION_INFLATION_BOUNDS);
    if (v != null) inflation_pct[code] = v;
  }
  const core = coreCurrencyCodes();
  const money = (key: ProjectionMoneyParam, fallback: () => { amount: number; currency: string }): number => {
    const amount = parseBoundedNumber(key, query[key], PROJECTION_MONEY_BOUNDS);
    if (amount == null) {
      const d = fallback();
      return atTodaysStoredRate(d.amount, d.currency, unit, today);
    }
    const rawCurrency = query[`${key}_currency`];
    const currency = rawCurrency == null || rawCurrency === "" ? unit : String(rawCurrency);
    if (!core.includes(currency)) {
      throw new ProjectionParamError(`${key}_currency must be one of ${core.join(", ")}`);
    }
    return atTodaysStoredRate(amount, currency, unit, today);
  };
  return {
    ...numbers,
    inflation_pct,
    monthly_aporte: money("monthly_aporte", () => ({ amount: defaultMonthlyAporteClp(), currency: "clp" })),
    monthly_income: money("monthly_income", () => ({ amount: 0, currency: unit })),
    monthly_rent: money("monthly_rent", () => ({ amount: 0, currency: unit })),
  };
}

/** The page's named lines, in legend order (the client words them by `dataKey`). */
const LINE_SPECS: { dataKey: string; valueSeriesType: "data" | "reference" }[] = [
  { dataKey: "total_nw", valueSeriesType: "data" },
  { dataKey: "invested", valueSeriesType: "data" },
  { dataKey: "proj_nw", valueSeriesType: "reference" },
  { dataKey: "proj_invested", valueSeriesType: "reference" },
  { dataKey: "proj_nw_nominal", valueSeriesType: "reference" },
  { dataKey: "proj_swr", valueSeriesType: "reference" },
  { dataKey: "proj_pct_balance", valueSeriesType: "reference" },
  { dataKey: "proj_fixed_income", valueSeriesType: "reference" },
];

/**
 * The page's figures from an engine run (pure): net worth at retirement split into today's net
 * worth, the contributions to come and real growth; the pot the strategies draw from; and each
 * strategy's monthly income with how long its pot lasts. `baseTotal` is today's net worth, the
 * engine's `base_total`.
 */
export function projectionsGlance(
  engine: ProjectionEngineResult,
  input: Pick<
    ProjectionEngineInput,
    "base_total" | "monthly_aporte" | "end_age" | "swr_pct" | "pct_balance_pct" | "liquidate_other_pct"
  >
): ProjectionsGlance {
  const total = engine.total_at_retire;
  const today = Math.round(input.base_total);
  // Growth is rounded from the unrounded parts (a zero real return reads 0, not the ±1 three
  // separate roundings can leave); the contributions take the remainder, so the three add up.
  // (Never below zero: a tie in the two roundings goes to growth.)
  const contributions = Math.max(
    0,
    total - today - Math.round(total - input.base_total - input.monthly_aporte * engine.accumulation_months)
  );
  const growth = total - today - contributions;
  const span = input.end_age - PROJECTION_RETIRE_AGE;
  const lastsOf = (depletionAge: number | null): Pick<ProjectionsStrategy, "lasts" | "lasts_share"> =>
    depletionAge == null
      ? { lasts: { kind: "end_age", age: input.end_age }, lasts_share: 1 }
      : {
          lasts: { kind: "depleted", age: depletionAge },
          lasts_share: Math.min(1, Math.max(0, (depletionAge - PROJECTION_RETIRE_AGE) / span)),
        };
  // An empty pot funds nothing: a strategy that needs a withdrawal has run out at retirement
  // (the engine's walk never starts on it, so it reports no depletion).
  const potEmpty = engine.balance_at_retire <= 0;
  const unfunded: Pick<ProjectionsStrategy, "lasts" | "lasts_share"> = {
    lasts: { kind: "depleted", age: PROJECTION_RETIRE_AGE },
    lasts_share: 0,
  };
  // The fixed income needs no pot only when a passive rent covers its whole target.
  const fixedNeedsPot = !(engine.monthly_rent > 0 && engine.fixed_monthly_income <= engine.monthly_rent);
  return {
    net_worth_at_retire: total,
    composition: today > 0 && total > 0 ? compositionOf(today, contributions, growth) : null,
    invested_at_retire: engine.invested_at_retire,
    other_at_retire: total - engine.invested_at_retire,
    pot_at_retire: engine.balance_at_retire,
    liquidate_other_pct: input.liquidate_other_pct,
    monthly_rent: engine.monthly_rent,
    retire_age: PROJECTION_RETIRE_AGE,
    end_age: input.end_age,
    strategies: [
      {
        kind: "swr",
        line_key: "proj_swr",
        pct: input.swr_pct,
        monthly_income: engine.swr_monthly_income,
        income_is_initial: false,
        ...(potEmpty ? unfunded : lastsOf(engine.swr_depletion_age)),
      },
      {
        kind: "pct_balance",
        line_key: "proj_pct_balance",
        pct: input.pct_balance_pct,
        monthly_income: engine.pct_balance_initial_monthly_income,
        income_is_initial: true,
        ...(potEmpty ? unfunded : { lasts: { kind: "always" as const }, lasts_share: 1 }),
      },
      {
        kind: "fixed_income",
        line_key: "proj_fixed_income",
        pct: null,
        monthly_income: engine.fixed_monthly_income,
        income_is_initial: false,
        ...(potEmpty && fixedNeedsPot ? unfunded : lastsOf(engine.fixed_income_depletion_age)),
      },
    ],
  };
}

/**
 * The bar's segments: today, contributions and growth side by side at their shares of the total;
 * with negative growth the scale is today + contributions and the loss covers its tail.
 */
function compositionOf(today: number, contributions: number, growth: number): NonNullable<ProjectionsGlance["composition"]> {
  const total = today + contributions + growth;
  const scale = growth < 0 ? today + contributions : total;
  const segments: ProjectionsCompositionSegment[] = [
    { kind: "today", start: 0, share: today / scale },
    { kind: "contributions", start: today / scale, share: contributions / scale },
  ];
  if (growth > 0) segments.push({ kind: "growth", start: (today + contributions) / scale, share: growth / scale });
  if (growth < 0) segments.push({ kind: "loss", start: total / scale, share: -growth / scale });
  return { today, contributions, growth, value_share: total / scale, segments: segments.filter((s) => s.share > 0) };
}

/** The display unit's inflation input (every core currency has one). */
export function inflationPctForUnit(unit: TsUnit, params: ProjectionParams): number {
  const v = params.inflation_pct[unit];
  if (v == null) throw new Error(`projections: no inflation input for ${unit}`);
  return v;
}

/**
 * `amount` of `from` in `unit` at today's STORED rate (the close on or before Chile today, never
 * the live quote — the projection is one rate for the whole horizon, today's money): the
 * `rates.ts` walk at the mid, read as of tomorrow. Throws when a rate is not on file.
 */
function atTodaysStoredRate(amount: number, from: string, unit: TsUnit, today: string): number {
  const asOfTomorrow = new Date(`${chileCalendarAddDays(today, 1)}T16:00:00Z`);
  const out = convertCurrency(amount, from, unit, today, { side: "mid", now: asOfTomorrow });
  if (out == null) throw new Error(`projections: no ${from}→${unit} rate on or before ${today}`);
  return out;
}

export function buildProjectionsPayload(unit: TsUnit, params: ProjectionParams) {
  requireLedgerData();
  // The milestones are dollar levels, whatever the unit.
  if (!hasStoredRates(HOME_CURRENCY, "usd")) throw new NoDataYetError("dollar_rate");
  const today = chileCalendarTodayYmd();
  const overview = getDashboardOverviewBlock(unit);
  const historical = overview.points.filter(
    (p) => typeof p.total_nw === "number" && Number.isFinite(p.total_nw)
  );
  const last = historical[historical.length - 1];
  if (!last) throw new Error("no historical net-worth points to project from");
  const baseTotal = Number(last.total_nw);
  const baseInvested = typeof last.invested === "number" ? last.invested : 0;

  const startMonth = monthAdd(String(last.as_of_date).slice(0, 7), 1);

  const engine = runProjectionEngine({
    base_total: baseTotal,
    base_invested: baseInvested,
    start_month: startMonth,
    monthly_aporte: params.monthly_aporte,
    real_return_pct: params.real_return_pct,
    retire_return_pct: params.retire_return_pct,
    inflation_pct: inflationPctForUnit(unit, params),
    end_age: params.end_age,
    swr_pct: params.swr_pct,
    pct_balance_pct: params.pct_balance_pct,
    monthly_income: params.monthly_income,
    liquidate_other_pct: params.liquidate_other_pct,
    monthly_rent: params.monthly_rent,
  });

  // Milestones as constant reference columns over the whole x-range (USD levels; another unit
  // converts at today's rate — every line on this chart is today's money).
  const milestoneCols: Record<string, number> = {};
  for (const usd of PROJECTION_USD_MILESTONES) {
    milestoneCols[`usd_${usd / 1000}k`] = Math.round(atTodaysStoredRate(usd, "usd", unit, today));
  }
  const decorate = (row: Record<string, string | number | null>) => ({ ...row, ...milestoneCols });

  const histRows = historical.map((p) => {
    const asOfDate = p.as_of_date;
    const totalNw = p.total_nw;
    if (asOfDate === undefined || totalNw === undefined) {
      throw new Error("projections: a historical net-worth point lacks as_of_date or total_nw");
    }
    return decorate({ as_of_date: asOfDate, total_nw: totalNw, invested: p.invested ?? null });
  });
  const points = [...histRows, ...engine.points.map(decorate)];

  const lines: ProjectionsChartLine[] = [
    ...LINE_SPECS.map((l) => ({ ...l, milestone: null })),
    ...PROJECTION_USD_MILESTONES.map((usd) => ({
      dataKey: `usd_${usd / 1000}k`,
      valueSeriesType: "reference" as const,
      milestone: { value: usd, currency: "usd" },
    })),
  ];

  return {
    unit,
    // Echoed in the unit's minor digits (what the form shows); the engine ran on the exact amounts.
    params: {
      ...params,
      monthly_aporte: roundToCurrency(params.monthly_aporte, unit),
      monthly_income: roundToCurrency(params.monthly_income, unit),
      monthly_rent: roundToCurrency(params.monthly_rent, unit),
    },
    inflation_default_pct: projectionInflationDefaults(),
    retire_month: engine.retire_month,
    retire_age: PROJECTION_RETIRE_AGE,
    glance: projectionsGlance(engine, {
      base_total: baseTotal,
      monthly_aporte: params.monthly_aporte,
      end_age: params.end_age,
      swr_pct: params.swr_pct,
      pct_balance_pct: params.pct_balance_pct,
      liquidate_other_pct: params.liquidate_other_pct,
    }),
    chart: { points, lines },
  };
}
