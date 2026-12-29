import type { FlowTypeName } from "./flowTypeNames.js";
import type { RegimeSimulationErrorCode, SimulatedPayslipSegmentDto } from "./incomeRegimes.js";
import type { PaymentProcessorSlug } from "./paymentProcessors.js";
import type { DTO_SCHEMA_VERSIONS } from "./schemaVersions.js";
import type { FxConversionWarning, DisplayUnitCode } from "./core.js";

/** How the card feed typed a purchase in cuotas (server `ccCuotaPurchaseKinds.ts`). */
export type CcCuotaPurchaseKind = "cuota_comercio" | "precio_contado";

export type DepositFlowCategory = "real_estate" | "cash" | "brokerage" | "inversiones";

export interface FlowDepositRow {
  occurred_on: string;
  category: DepositFlowCategory;
  account_id: number;
  account_name: string;
  /** Account behavior kind (`afp`, `afc`, `cuenta_corriente`, …). */
  kind_slug: string;
  /** The event in the payload's unit at its own day's rate (unrounded). */
  amount: number;
  /** Bank posting date when it lies after today: listed under today, already counted. */
  posted_on?: string;
  /** The mortgage carrying taken back out of the property's dividendo deposit (negative; a gasto). */
  mortgage_carrying?: true;
  /** One leg of a switch between two pension funds (pre-tax, cancels with its other leg). */
  pension_switch?: true;
}

export interface FlowDepositChartPoint {
  as_of_date: string;
  real_estate: number;
  cash: number;
  brokerage: number;
  inversiones: number;
  total: number;
}

export type FlowsPlBucketSlug = "brokerage" | "retirement" | "cash" | "real_estate";

/** Monthly market P/L per money bucket (`YYYY-12-31` dates on yearly rows). */
export interface FlowsPlChartPoint {
  as_of_date: string;
  brokerage: number;
  retirement: number;
  /** Cash savings outside Checking accounts. */
  cash: number;
  /** The property's P/L with its mortgage carrying added back (the carrying is a gasto). */
  real_estate: number;
  total: number;
  /** Running Σ `total` within the calendar year (resets each January). */
  ytd_total: number;
  /** Running Σ `total` from the first period of the series. */
  cumulative_total: number;
}

/** One account's P/L in the payload's unit. */
export interface FlowsPlAccountRow {
  account_id: number;
  name: string;
  pl_month: number;
  pl_ytd: number;
  pl_cumulative: number;
}

export interface FlowsPlBucketBlock {
  slug: FlowsPlBucketSlug;
  group_slug: string;
  label_i18n_key: string;
  total_month: number;
  total_ytd: number;
  total_cumulative: number;
  accounts: FlowsPlAccountRow[];
}

/**
 * `GET /api/flows/pl?unit=` — monthly market P/L of the accounts the flows pages count deposits
 * for (the flows overview's P/L, `flowsPl.ts`), every amount in `unit`. Years are rolled up
 * client-side (`rollupFlowsPlChartPointsByYear`), the chart's after its Rango cut.
 */
export interface FlowsPlResponse {
  unit: string;
  chart_monthly: FlowsPlChartPoint[];
  /** Per-calendar-day P/L (Diario), windowed to the requested `days`; present only when requested. */
  chart_daily?: FlowsPlChartPoint[];
  by_bucket: FlowsPlBucketBlock[];
}

/**
 * One flows overview row: a calendar month (`period_month` YYYY-MM, `as_of_date` its month-end),
 * a calendar day (both YYYY-MM-DD) or, rolled up client-side, a year.
 */
export interface FlowsOverviewRow {
  period_month: string;
  as_of_date: string;
  income: number;
  expenses: number;
  /** income − expenses. */
  savings: number;
  /**
   * expenses less what they would be with every refund counted on the day its money came: a refund linked to its
   * purchases lowers spending where they are. Below zero where the purchase is, above where the money came.
   */
  refunds_moved: number;
  /**
   * Net deposits of the accounts outside Checking accounts (a linked mortgage deposit keeps only
   * its amortización), plus the payslips' savings deductions into the accounts only payroll funds.
   */
  deposits: number;
  /**
   * What the payroll-funded accounts (AFP, AFC, 401(k), HSA) were credited beyond the payslips'
   * deductions into them: the employer's share, a contribution paid outside payroll, a month with
   * no payslip, the shift between a payslip's month and the fund's credit. Can be negative.
   */
  contributions_outside_payslip: number;
  /** The card lines' part of expenses (a mortgage-linked card payment in full). */
  card_spent: number;
  /** Card payments out of checking, net of card top-ups into it. */
  card_paid: number;
  /** card_spent − card_paid: the card line («Tarjetas: gastado − pagado»). */
  card_net: number;
  /** The checking ledger's change over the period. */
  cash_change: number;
  /**
   * The fx result on what the checking accounts hold in another currency than the unit (in pesos
   * the dollar accounts): Σ over the days of the holding at the end of the previous day × the
   * day's change of its rate. The checking accounts' own P/L, which `pl` leaves out.
   */
  cash_fx: number;
  /** cash_change − (savings + refunds_moved − deposits + card_spent − card_paid + cash_fx). */
  cash_unexplained: number;
  /** Market P/L of the deposit accounts outside checking. */
  pl: number;
  /** deposits + contributions_outside_payslip + pl. */
  investments_change: number;
  /** savings + refunds_moved + contributions_outside_payslip + pl + cash_fx. */
  net_worth_change: number;
  /**
   * Income a declared income regime is still expected to pay in the month in progress (the
   * simulated payslip's net pay until it lands, its deductions until the payslip is on file). An
   * estimate: 0 on every other month and on day rows, and never part of the legs above.
   */
  projected_income: number;
  /** The part of `projected_income` that will be expenses (the payslip's spending deductions). */
  projected_expenses: number;
  /** The part of `projected_income` that will be deposits (its savings deductions). */
  projected_deposits: number;
  /** income + projected_income: what the headline surfaces show. */
  expected_income: number;
  /** expenses + projected_expenses. */
  expected_expenses: number;
  /** expected_income − expected_expenses. */
  expected_savings: number;
  /** deposits + projected_deposits. */
  expected_deposits: number;
}

/** One expected salary of the month in progress, amounts in the payload's unit. */
export interface FlowsOverviewProjectedSalary {
  /**
   * The payroll: `cl` one employer's monthly payslip, `us` one biweekly pay of a US W-2 regime
   * (several in a month, each its own entry).
   */
  jurisdiction: "cl" | "us";
  /** The regime in force at pay day (the last of `regime_ids`). */
  regime_id: number;
  /** Every regime of the employer the month's one payslip pays, in start order (a US pay: its regime). */
  regime_ids: number[];
  employer_name: string;
  /** The employer as a person is shown it: the regime's short name, else the legal `employer_name`. */
  display_name: string;
  /**
   * The expected pay day (YYYY-MM-DD): a Chilean payslip's is the month's last Chile bank day (the
   * month's last calendar day when the first regime starts after it); a US pay's is its pay date.
   */
  expected_on: string;
  /** The currency the pay is simulated in (the amounts below are in the payload's unit). */
  currency: string;
  /** The days of the month the payslip pays, on the 30-day payroll month (30 = a full month; a count, not money); null for a US pay. */
  days_paid: number | null;
  /** Its contracts and their days, in start order (e.g. 7 fixed-term + 23 indefinite); null for a US pay. */
  segments: SimulatedPayslipSegmentDto[] | null;
  /** Past its pay day with no salary credit and no payslip. */
  late: boolean;
  /** The salary credit is in the bank; only the payslip's deductions are still projected. */
  net_received: boolean;
  /** The credit that paid its net (null until one does): its movement, its day and its own amount (never converted). */
  received: { movement_id: number; on: string; amount: { value: number; currency: string } } | null;
  /** The simulated payslip's gross, deductions and net pay. */
  gross: number;
  deductions: number;
  net: number;
  /** What of it is still projected (the month row's `projected_*` are the sums of these). */
  income: number;
  expenses: number;
  deposits: number;
}

/**
 * An employer's payslip of the month the server could not simulate (no parameters, no AFP rate, no
 * UF, no minimum wage…): left out of `salaries`, reported once per payslip under the regime in force at pay day.
 */
export interface FlowsOverviewProjectionError {
  regime_id: number;
  employer_name: string;
  /** The employer as a person is shown it (short name, else legal name). */
  display_name: string;
  /** What the client words (i18n by code). */
  code: RegimeSimulationErrorCode;
  /** The server's diagnostic, in English. */
  message: string;
}

export interface FlowsOverviewIncomeProjection {
  period_month: string;
  salaries: FlowsOverviewProjectedSalary[];
  /** Regimes left out because they could not be simulated; empty when none. */
  errors: FlowsOverviewProjectionError[];
}

export type FlowsOverviewTotals = Omit<FlowsOverviewRow, "period_month" | "as_of_date">;

/** The trailing windows (in months) the home «Flujos» summary offers beside the month in progress. */
export const FLOWS_OVERVIEW_TRAILING_MONTHS = [1, 3, 6, 12] as const;

export type FlowsOverviewTrailingMonths = (typeof FLOWS_OVERVIEW_TRAILING_MONTHS)[number];

/**
 * One trailing window's Σ: n > 1 months = the month in progress and the n − 1 whole months before
 * it; 1 month = the last whole month (the month in progress is its own column). `row.period_month`
 * is the window's last month.
 */
export interface FlowsOverviewTrailingWindow {
  months: FlowsOverviewTrailingMonths;
  row: FlowsOverviewRow;
}

/**
 * `GET /api/flows/overview?unit=&installment_mode=&days=` — the /flows overview and the home
 * dashboard's flows section, built on the server (`flowsOverview.ts`). Years roll up client-side
 * after the Rango cut.
 */
export interface FlowsOverviewResponse {
  /** `DTO_SCHEMA_VERSIONS.flows_overview`: the client stores this payload under that version. */
  schema_version: (typeof DTO_SCHEMA_VERSIONS)["flows_overview"];
  unit: DisplayUnitCode;
  installment_mode: "split" | "total";
  /** Oldest first, contiguous through Chile today. */
  months: FlowsOverviewRow[];
  /** Full history. */
  totals: FlowsOverviewTotals;
  /**
   * The month in progress (Chile clock, through today) and each trailing window of
   * `FLOWS_OVERVIEW_TRAILING_MONTHS`, in that order.
   */
  recent: { current_month: FlowsOverviewRow; trailing: FlowsOverviewTrailingWindow[] };
  /** The month in progress' expected salaries still projected; null when none. */
  income_projection: FlowsOverviewIncomeProjection | null;
  /** Day rows inside the requested `days` window (days that carry something); null when not asked. */
  days: FlowsOverviewRow[] | null;
}

/** Slug of a tracked place (`expense_accounts` row) — data-driven, not a fixed union. */
export type ExpenseApartmentSlug = string;

/** Real-estate chart point; series data keys (`<place>__<kind>`) are dynamic keys. */
export interface FlowExpenseChartPoint {
  as_of_date: string;
  total: number;
  [dataKey: string]: number | string;
}

/** One stacked series of the real-estate chart: a place's spend on one kind of bill. */
export interface RealEstateChartSeriesDto {
  data_key: string;
  place_slug: string;
  kind:
    | "mortgage_amortization"
    | "mortgage_extra_amortization"
    | "mortgage_carrying"
    | "rent"
    | "gastos_comunes"
    | "contribuciones"
    | "management_fee"
    | "electricidad"
    | "gas"
    | "water"
    | "internet";
  /** Places alternate between the two colour schemes in date order. */
  scheme: "base" | "alternate";
}

/** The real-estate chart for one scope, its months running from its first to its last bill. */
export interface RealEstateChartScopeDto {
  series: RealEstateChartSeriesDto[];
  /** The kinds the scope draws, in stacking order (the legend's order). */
  kinds: RealEstateChartSeriesDto["kind"][];
  points: FlowExpenseChartPoint[];
}

/** One month (or year) of gastos, in the view's unit, rounded to its minor digits. */
export interface FlowCcExpenseMonthRow {
  period_month: string;
  as_of_date: string;
  gastos_mes: number;
  gastos_real_mes: number;
  abonos_mes: number;
  gastos_acumulado: number;
  gastos_real_acumulado: number;
  line_count: number;
}

export interface FlowCcExpenseChartPoint {
  as_of_date: string;
  gastos: number;
}

export interface CcExpenseCategoryDto {
  id: number;
  slug: string;
  label: string;
  label_i18n_key: string | null;
  sort_order: number;
  chart_color: string;
  /** The parent category's slug for a subcategory (one level deep); null for a top-level category. */
  parent_slug: string | null;
}

export interface CcExpenseBigGroupDto {
  slug: string;
  label: string;
  sort_order: number;
}

export type FlowCcExpenseLineSource = "cc" | "checking" | "manual" | "payslip";

/** Server `ExpenseLineOrigin` (`ccExpenseOriginLabel.ts`). */
export interface ExpenseLineOrigin {
  kind: "card" | "checking" | "manual" | "payslip";
  /** Card master or bank account name; null for manual / payslip lines. */
  account_name: string | null;
  /** The plastic that made the charge (card lines). */
  card_last4: string | null;
  /** The plastic is the additional cardholder's. */
  additional: boolean;
}

/** Installment-mode scope override; default `both`. See ccExpensePeriodMonth.ts. */
export type CcFacturadoFinancingGastosScope = "both" | "total_only" | "split_only" | "excluded";

/** A facturado paid in cuotas via a set of installment purchases. */
export interface CcFacturadoFinancingLink {
  id: number;
  financed_account_id: number;
  financed_billing_month: string;
  financing: { account_id: number; purchase_key: string }[];
}

/** Who a bank transfer went to or came from, as the bank's mail states it (server: bankTransferNotices.ts). */
/** An amount in its own currency (lowercase ISO 4217). */
export interface Money {
  value: number;
  currency: string;
}

/**
 * How a line's value in a display unit was reached: `native` (the line is in that unit), `paid` /
 * `live` / `pay_by` (a card's dollars at the rate its facturación was paid, today's while unpaid,
 * the pay-by − 1 rate when the pay-by passed with no payment on file), `day` (the day's rate).
 */
export type LineRateSource = "native" | "paid" | "live" | "pay_by" | "day";

export interface LineUnitValue {
  value: number;
  rate_source: LineRateSource;
}

/** A line's value in the requested display unit (`currency`), with how it was reached. */
export interface LineConverted {
  value: number;
  currency: string;
  rate_source: LineRateSource;
}

/**
 * A card payment named by what it paid (server `expensePaymentNames.ts`): a charge or cuota plan that
 * paid another card's facturado (`pays_card`), the payment line on the card a facturado payment paid
 * (`paid_by_card`), a card payment whose money came from a bank account (`paid_from_account`).
 * `card_brand` is the issuer's short brand («Lider», «Santander»).
 */
export type ExpenseLinePaymentName =
  | { kind: "pays_card"; card_brand: string; card_last4: string }
  | { kind: "paid_by_card"; card_brand: string; card_last4: string }
  | { kind: "paid_from_account"; account_name: string };

/** A shown name that is not a refund's: a name as text, or a card payment's (worded by the client). */
export type ShownNameBase = { kind: "text"; text: string } | ExpenseLinePaymentName;

/**
 * The one name a row shows (server `expenseShownName.ts`): the catalog's, counterparty's, cartola
 * transfer's, payslip's or receipt payee's name, else the bank's text (`text`); a card payment named
 * by what it paid; or a refund under its purchase's own name (`refund_of`). The client words it with
 * `shownNameText` and never picks another field.
 */
export type ShownName = ShownNameBase | { kind: "refund_of"; purchase: ShownNameBase };

/**
 * Provenance for the ⓘ card, present only when the shown name is not the bank's text: the text as the
 * bank prints it, the store's name when a payment name or refund wording took its place, and the
 * payment processor whose prefix the cleaner dropped («Mercado Pago», «PayU»…).
 */
export interface ShownNameDetail {
  bank_text: string;
  store_name?: string;
  processor?: string;
}

export interface TransferCounterparty {
  direction: "out" | "in" | "own";
  name: string | null;
  rut: string | null;
  bank: string | null;
  account_type: string | null;
  account_number: string | null;
  email: string | null;
  comment: string | null;
  sent_at_chile: string;
}

/** Who a charge actually paid, from the payment processor's receipt (server: paymentProcessorReceipts.ts). */
export interface PaymentReceipt {
  processor: PaymentProcessorSlug;
  processor_name: string;
  payee: string;
  payee_rut: string | null;
  payee_email: string | null;
  concept: string | null;
  order_ref: string | null;
  paid_at_chile: string;
  statement_descriptor: string | null;
  installments: number | null;
  /** Which of a split payment's charges this line is (an order charged once per seller). */
  charge: { position: number; of: number } | null;
  /** Inferred from a subscription's cycle or a monthly run, not read off a receipt. */
  guess: boolean;
  basis: string | null;
  /** The ride the charge paid for (Uber), as the receipt prints it. */
  trip: {
    from: string;
    to: string;
    started_at_chile: string | null;
    ended_at_chile: string | null;
    distance_km: number | null;
  } | null;
  /** The ride for the line, each address up to its first comma (server-built). */
  trip_label: string | null;
  /** The charge is a subscription's (a renewing App Store item, Uber One). */
  subscription: boolean;
  /** A lodging receipt's stay; null for anything else. */
  stay: { check_in: string; check_out: string; city: string | null } | null;
  /** A ticket receipt's event; null for anything else. */
  event: {
    name: string;
    starts_on: string;
    starts_at: string | null;
    ends_on: string | null;
    venue: string | null;
  } | null;
  /** A municipality's vehicle permit (permiso de circulación); null for anything else. */
  vehicle_permit: {
    permit_year: number;
    plate: string;
    cuota: number;
    cuotas: number;
    expires_on: string;
  } | null;
}

/** Server `ExpenseLinkLabel` (`expenseDisplayNames.ts`): the short label of what a line is linked to. */
export interface ExpenseLinkLabel {
  arrow: "→" | "≈" | "←" | "⇄";
  text: string;
  /** A stay's nights; the client words it. */
  nights: number | null;
  /** A ticket's event day (ISO), when the label is the event. */
  event_on?: string;
  /** Show it on the row beside the merchant (false when the merchant already says it). */
  inline: boolean;
}

/** One deposit the gastos matcher paired a checking outflow with, and the pesos it took. */
export interface DepositMatchSegmentDto {
  account_id: number;
  occurred_on: string;
  amount_clp: number; // convention-ok: a deposit the peso checking matcher paired, in pesos
  /** The deposit's movement row when it is one (twin deposits share account, day and pesos). */
  movement_id: number | null;
}

export interface FlowCcExpenseLineRow {
  source: FlowCcExpenseLineSource;
  statement_line_id: number;
  account_id: number;
  /** Calendar month bucket (YYYY-MM). */
  expense_month: string;
  /** Facturación month (CC) — the server's facturado rule; same as expense_month for checking. */
  billing_month: string;
  /**
   * The card whose facturación `billing_month` is, when not the line's own: a financed purchase's
   * «Por cuota» slice is billed by the card that financed it (`ccFacturadoFinancingProjectionLines`).
   */
  billing_account_id?: number;
  /** CC lines: on a web-paste / card-feed statement — the only lines the facturación modal can delete. */
  web_paste?: boolean;
  /** Calendar month of purchase (YYYY-MM). */
  purchase_month: string;
  line_role: "purchase" | "installment_cuota" | "installment_purchase_total";
  /** A card installment line's plan total, in its card's billing frame (the «/total» superscript). */
  installment_total?: Money | null;
  /** Installment-mode scope override (facturado-financing projection); default `both`. */
  gastos_scope?: CcFacturadoFinancingGastosScope;
  occurred_on: string;
  purchase_on: string | null;
  /**
   * CC lines: the posting date the source printed (ISO), when it printed one; null otherwise.
   * A card credit often carries the original purchase's date as its transaction date.
   */
  posting_on?: string | null;
  /**
   * CC lines: the Chile day the line's flow first reached the ledger (`flow_first_seen`, recorded
   * from 2026-11-11 on; null for lines first seen before then). Survives re-imports: it is the flow's.
   */
  first_seen_on?: string | null;
  statement_date: string;
  /** The line in the currency it happened in. */
  amount: Money;
  /**
   * The line's value in the requested display unit with how it was reached: a card's dollars in
   * pesos at the rate their facturación was paid (in another unit those pesos at the day's mid),
   * anything else at the day's rate. Null when no rate is on file for the day.
   */
  converted: LineConverted | null;
  /**
   * Card lines only: the line in its card's billing frame as the facturación counts it — its own
   * amount when it is in the frame currency, a foreign amount at its facturación's rate (paid, live,
   * pay-by), a foreign payment at what was paid for it —, whatever the display unit. The facturación
   * modal's rows and its section totals (`FlowsExpenseLinesResponse.facturacion_totals`) read it.
   */
  billing_value?: Money;
  /** The name the row shows (see `ShownName`). */
  name: ShownName;
  /** The bank's text behind `name`, for the ⓘ card only. */
  name_detail?: ShownNameDetail;
  /** A manual expense's own description, as its edit form prefills it (manual lines only). */
  manual_description?: string;
  merchant_key: string;
  installment_flag: number;
  nro_cuota_current: number | null;
  nro_cuota_total: number | null;
  category_slug: string;
  category_unique: boolean;
  /** Set when a NOTA DE CREDITO annuls or adjusts prior card charges. */
  nota_credito_role?: "annulled_purchase" | "matched_nota" | "unmatched_nota";
  /** Statement line id used for category / unique PATCH (installment purchase totals). */
  category_statement_line_id?: number | null;
  /** Stable purchase identity (cuota, one-shot, synthetic total). */
  purchase_key: string;
  /** User note for this purchase (shared across cuotas / synthetic total). */
  purchase_notes: string;
  /** Optional big expense group (trip, remodeling, etc.). */
  big_group_slug: string | null;
  /** Card last4 (CC) or full account name (checking). */
  origin_label: string;
  /** Where the line came from, as data: the row draws an icon per kind with the account in a tooltip. */
  origin: ExpenseLineOrigin;
  /** The short label of what the line is linked to (receipt payee, app, transfer counterparty). */
  link_label?: ExpenseLinkLabel;
  /** A cut branch that could be several places: the user picks one (`key`: the folded name). */
  branch_choices?: { key: string; options: string[] };
  /**
   * What a specific category rule for this line keys on: a receipt's store, an App Store app or a
   * transfer's recipient, with whether a category change writes that rule by default («Específico»).
   */
  category_link?: { kind: "receipt" | "app" | "recipient"; key: string; label: string; specific_default: boolean };
  /** A specific rule (vendor + this link) decided the category. */
  category_specific?: true;
  /**
   * The vendor whose general rule a category change on this line writes (when it is neither «Único»
   * nor «Específico»); absent when it writes none.
   */
  category_vendor?: string;
  /** Only its vendor's general rule, or having none, decides the category: it follows a change of that rule. */
  category_by_rule?: true;
  /** Physical card that made the charge; null = primary / unknown / checking. */
  origin_card_last4?: string | null;
  /** Statement billing card; null for checking / synthetic lines. */
  primary_card_last4?: string | null;
  /** Linked net-worth deposits (investment capital + mortgage amortization splits). */
  expense_deposit_links?: ExpenseDepositLinkDto[];
  /**
   * The deposits the gastos matcher paired this checking outflow with (server
   * `flowsCheckingGastos.ts`): what the auto deposit links are built from. Absent when unmatched.
   */
  deposit_match?: DepositMatchSegmentDto[];
  /**
   * The card feed typed this one-shot line as a purchase in cuotas whose count is not known yet —
   * the card page offers «¿cuántas cuotas?» on it (server `flowsExpenses.ts`).
   */
  cuota_purchase_kind?: CcCuotaPurchaseKind;
  transfer_counterparty?: TransferCounterparty;
  payment_receipt?: PaymentReceipt;
  /** A checking credit marked as a refund: a negative line in its category. */
  checking_refund?: true;
  /** A card credit no purchase annuls (merchant refund, unpaired nota): a negative line in its category. */
  card_refund?: true;
  /**
   * The purchase of a card purchase the bank annulled before billing it (`cc_annulled_purchases`):
   * the purchase on its own day, in its own category. Its annulment is the line with `annulment`.
   * Absent on every other line.
   */
  annulled?: { annulled_purchase_id: number; annulled_on: string; basis: "feed_drop" | "cupo_gap" | "statement_close" | "manual" };
  /**
   * The annulment of a card purchase the bank never billed: a refund of the same amount on the day
   * the bank dropped it, in the purchase's category. Absent on every other line.
   */
  annulment?: { annulled_purchase_id: number; purchase_date: string };
  /**
   * A refund whose purchase structured state names (the credit of a plan the bank prepaid, an
   * annulment, a nota de crédito paired with its purchase): the purchase's day, link label and
   * receipt (its name is in the refund's `name`). Absent on every other line.
   */
  refund_of?: {
    line_id: number;
    purchase_key: string;
    purchase_date: string;
    link_label?: ExpenseLinkLabel;
    payment_receipt?: PaymentReceipt;
    /** The user named the purchase (the row's «Reembolso de…»): the row may undo it. */
    manual?: true;
  };
  /**
   * A card credit with no purchase named whose only same-merchant candidate is this purchase: the
   * row offers it for one confirm (server `cardRefundLinks.ts`).
   */
  refund_suggestion?: RefundablePurchase & { amount: Money };
  /** A refund a person linked: the purchases it pays back and how much goes to each. */
  refund_purchases?: RefundedPurchase[];
  /**
   * This row is a part of a linked refund, counted where its purchase is, or (`rest`) what stays in the refund's own
   * month. `seq` tells the parts of one refund apart, `received_on` is the day the money came, `whole` the whole refund.
   */
  refund_part?: { seq: number; received_on: string; whole: Money; rest?: true };
  /** A linked refund in its purchase's category: the row does not change it. */
  category_from_purchase?: true;
  /** A purchase linked refunds paid back: the day and the part of each, and whether nothing is left of its cost. */
  refunded?: { refunds: { received_on: string; amount: Money }[]; whole: boolean };
  /** A card line the bank charged as financing (section 3), as the card's P/L counts it. */
  is_financing_cost?: true;
  /** Deducted from a payslip before the pay reached the account: the Expenses page shows it only when asked. */
  pre_tax?: true;
  /** One piece of a line broken down into pieces. */
  piece_seq?: number;
  /** What a line's pieces leave of it, on the line's own day. */
  pieces_remainder?: true;
  /** A plan's own line: the plan, and who owns it (`manual`: editable; `statement`: printed). */
  installment_purchase_id?: number;
  installment_source?: "manual" | "feed" | "statement";
  /** The flow the line is (what an assignment hangs off; server `withExpenseLineFlowIds`). */
  flow_id?: number;
  // The line's shape (server `expenseLineShapes.ts`, the pipeline's last step): the client picks these.
  /** A payment or credit: the «Abonos» section of the facturación modal. */
  abono?: boolean;
  /** A positive charge still «sin categoría» that counts: the pending-classification list. */
  pending_classification?: boolean;
  /** The row may delete it (a card-feed or pasted line). */
  can_delete?: boolean;
  /** The row may turn it into a plan (a plain one-shot card purchase). */
  can_make_installment?: boolean;
  /** The row may change its plan's count or remove the plan (a manual plan's line). */
  can_edit_installment?: boolean;
  /**
   * The row may mark it annulled by the bank: an unbilled pasted or fed charge, or a line converted to
   * cuotas (the annulment undoes the conversion in the same write).
   */
  can_annul?: boolean;
  /** The row may break it into pieces. */
  can_edit_pieces?: boolean;
  /** The row may name the purchases this refund pays back, or undo it. */
  can_link_refund?: boolean;
  /** A purchase this refund was linked to is no line any more, or nothing is left of it to pay back. */
  refund_link_broken?: true;
  /** A linked refund filed outside spending: its links do not count until it is filed back. */
  refund_links_paused?: true;
}

/** A card or checking purchase line and its pieces (`GET /api/flows/expenses/line-pieces`). */
export interface ExpenseLinePieces {
  source: "cc" | "checking";
  line_id: number;
  /** The line's own currency: the currency of `line_amount` and of every piece. */
  currency: string;
  /** The line as it reads without pieces, in `currency`. */
  line_amount: number;
  line_date: string;
  category_slug: string;
  pieces: ExpenseLinePiece[];
}

export interface ExpenseLinePiece {
  /** Absent for a piece not saved yet. */
  seq?: number;
  /** The day it was spent; null = the line's own day. */
  spent_on: string | null;
  /** In the line's currency, to its smallest coin (a dollar line's piece in dollars and cents). */
  amount: number;
  category_slug: string;
}

export interface ManualExpenseInput {
  spent_on: string;
  /** In `currency`, to its smallest coin. */
  amount: number;
  /** A core currency of `currencies` (`GET /api/currencies`). */
  currency: string;
  category_slug: string;
  description: string;
}

export interface ExpenseDepositLinkDto {
  deposit_movement_id: number;
  payment_clp: number; // convention-ok: a mortgage cuota as the lender bills it, in pesos
  amortization_clp: number; // convention-ok: a mortgage cuota as the lender bills it, in pesos
  carrying_clp: number; // convention-ok: a mortgage cuota as the lender bills it, in pesos
  depto_cuota: string | null;
  depto_occurred_on: string | null;
  link_source: "auto" | "manual";
}

export type FlowCcExpenseCategoryChartPoint = {
  as_of_date: string;
  [categorySlug: string]: string | number;
};

/**
 * Whether a person may say that someone else paid a savings deposit in, or said so. Null: no deposit, or one known to
 * come from an own debit or the tax office.
 */
export type OutsideDepositState = "can_mark" | "marked" | null;

export type DepositReconciliationStatus =
  | "linked"
  | "resolved_tax_refund"
  /** A savings deposit a person said someone else paid in: income. */
  | "resolved_outside_deposit"
  | "resolved_internal_transfer"
  | "unlinked_no_checking_source"
  /** A bank line fits it and nothing proves the pair, or several fit: it waits in the mirrors panel. */
  | "unlinked_for_person"
  | "unlinked_checking_present";

export interface DepositReconciliationRow {
  movement_id: number;
  occurred_on: string;
  account_id: number;
  account_name: string;
  category: DepositFlowCategory;
  /** In the payload's unit; null when no rate is on file for the day. */
  amount: number | null;
  status: DepositReconciliationStatus;
  /** The bank lines that may have paid it, for a person to choose; empty when none waits. */
  lines: DepositReturnCreditRow[];
  outside_deposit: OutsideDepositState;
}

/** A calendar month of a reconciliation list: its rows, newest first, and their total. */
export interface DepositReconciliationMonth<R> {
  month: string;
  /** In the payload's unit; null when a row has no value in it. */
  total: number | null;
  rows: R[];
}

/** One status' rows as the page lists them; a status with no rows has no months. */
export interface DepositReconciliationSection<S extends string, R> {
  status: S;
  count: number;
  total: number | null;
  months: DepositReconciliationMonth<R>[];
}

/** A month of «By month»: its total and each status with rows in it, in section order. */
export interface DepositReconciliationMonthStatuses {
  month: string;
  total: number | null;
  statuses: { status: DepositReconciliationStatus; total: number | null }[];
}

export type DepositRedemptionStatus =
  | "linked"
  /** A person said it was taken in cash, and part or all of it was spent: an expense line. */
  | "taken_in_cash"
  | "resolved_internal_transfer"
  | "unlinked_no_checking_source"
  /** A bank line fits it and nothing proves the pair, several fit, or its credit fits another institution's too. */
  | "unlinked_for_person"
  | "unlinked_checking_present";

export interface DepositRedemptionRow {
  movement_id: number;
  occurred_on: string;
  account_id: number;
  account_name: string;
  category: DepositFlowCategory;
  amount: number | null;
  status: DepositRedemptionStatus;
  /** Each set of bank credits that may be its money (several: one wire in parts), for a person to confirm. */
  offers: DepositReturnCreditRow[][];
  /** The bank credits a person said are its money. */
  confirmed: DepositReturnCreditRow[];
  /**
   * The cash deposits near it, when a person may say it was taken in cash, or said so and part of it is not deposited;
   * null when not. `cash/search` lists more.
   */
  cash_credits: DepositReturnCreditRow[] | null;
  /** A person said it was taken in cash; `confirmed` are then its deposits, of any amount. */
  taken_in_cash: boolean;
  /** The part of it that was spent in cash, in the payload's unit: an expense line of its day. */
  cash_spent: { occurred_on: string; amount: number | null } | null;
}

/** `GET /api/flows/deposits/reconciliation/cash/search?withdrawal=&unit=`: every cash deposit that may be part of a withdrawal, oldest first. */
export interface CashDepositSearchPayload {
  unit: string;
  /** The days searched, first and last. */
  from: string;
  to: string;
  credits: DepositReturnCreditRow[];
}

/** A line of a bank account: a credit offered or confirmed as an outgoing movement's money, or a line listed by itself. */
export interface DepositReturnCreditRow {
  movement_id: number;
  occurred_on: string;
  account_id: number;
  account_name: string;
  /** What the bank printed. */
  description: string;
  /** Signed for the bank account, in the payload's unit. */
  amount: number | null;
}

/** A wire to a fund that funded no deposit on file, and the credits that may be, or are, the bank's return of it. */
export interface DepositSentBackWireRow extends DepositReturnCreditRow {
  offers: DepositReturnCreditRow[][];
  confirmed: DepositReturnCreditRow[];
}

/** A list by month whose rows do not add up to a figure. */
export interface DepositUntotalledList<R> {
  count: number;
  months: { month: string; rows: R[] }[];
}

/** Checking outflow manually categorized as `deposits` — asserts a matching deposit exists. */
export type DepositManualAssertionStatus = "linked" | "asserted_unmatched";

export interface DepositManualAssertionRow {
  purchase_key: string;
  account_id: number;
  account_name: string;
  occurred_on: string;
  merchant: string | null;
  amount: number | null;
  deposit_movement_id: number | null;
  deposit_account_id: number | null;
  deposit_account_name: string | null;
  candidate_count: number;
  status: DepositManualAssertionStatus;
}

/** Why a bank line that names a broker has no movement of it (server `brokerNamedLines.ts`). */
export type DepositBrokerLineReason =
  /** The mirrors panel offers its other side, which no list of the page shows as waiting. */
  | "waiting_for_person"
  /** The broker has movements on file before and after it, and none is this money. */
  | "no_matching_row"
  /** Newer than the broker's last movement on file, or within the pairing window before it: not judged yet. */
  | "after_last_document"
  /** Older than the broker's first movement on file. */
  | "before_first_document";

export interface DepositBrokerLineRow {
  movement_id: number;
  occurred_on: string;
  account_id: number;
  account_name: string;
  /** What the bank printed. */
  description: string;
  /** Signed for the bank account, in the payload's unit: a credit positive, a debit negative. */
  amount: number | null;
  reason: DepositBrokerLineReason;
}

/**
 * `GET /api/flows/deposits/reconciliation?unit=` — the page's display shape, every amount in
 * `unit`: sections in the order drawn, each list by month (newest first) with counts and totals.
 */
export interface DepositsReconciliationPayload {
  unit: string;
  deposits: {
    count: number;
    total: number | null;
    sections: DepositReconciliationSection<DepositReconciliationStatus, DepositReconciliationRow>[];
    by_month: DepositReconciliationMonthStatuses[];
  };
  redemptions: {
    count: number;
    total: number | null;
    sections: DepositReconciliationSection<DepositRedemptionStatus, DepositRedemptionRow>[];
  };
  /** Checking outflows marked as deposits with no deposit found; `linked_count` found theirs. */
  manual_assertions: {
    count: number;
    total: number | null;
    linked_count: number;
    months: DepositReconciliationMonth<DepositManualAssertionRow>[];
  };
  /** Bank lines that name a broker and have no movement of it. Credits and debits: they have no total. */
  broker_lines: DepositUntotalledList<DepositBrokerLineRow>;
  /** Wires to a fund the bank may have sent back, whose credit counts as income until a person confirms it. */
  sent_back_wires: { waiting: DepositUntotalledList<DepositSentBackWireRow>; confirmed: DepositUntotalledList<DepositSentBackWireRow> };
  /** Bank lines that name an own account and have no other side on file: a credit counts as income, a debit as spending. */
  own_transfers: DepositUntotalledList<DepositReturnCreditRow>;
  fx_conversion_error: boolean;
  fx_conversion_warnings: unknown[];
}

/**
 * Which expense lines `GET /api/flows/expenses/lines` returns. Exactly one selector per request:
 *  - `facturacion`: the lines a card's facturación lists (the rule `flowLinesForFacturacionMonth`
 *    held on the client: the card's lines whose `billing_month` is the facturación; a closed
 *    facturación lists its statements' own lines, an open or provisional one adds the ledger's
 *    cuotas for the month except `split_only` financing slices; never an installment purchase total).
 *  - `uncategorized`: `pending_classification` lines.
 *  - `deposit_matched`: lines with a `deposit_match` or an `expense_deposit_links` entry.
 *  - `big_group`: lines of one big group (`big_group_slug`).
 * `include_pre_tax` (every selector but `facturacion`) keeps the payroll deductions (`pre_tax`);
 * off, they are left out, as the Expenses page's sections leave them out.
 */
export type FlowsExpenseLinesSelector =
  | { kind: "facturacion"; account_id: number; billing_month: string }
  | { kind: "uncategorized"; include_pre_tax: boolean }
  | { kind: "deposit_matched"; include_pre_tax: boolean }
  | { kind: "big_group"; slug: string; include_pre_tax: boolean };

/**
 * `GET /api/flows/expenses/lines?unit=&<selector>[&include_pre_tax=1]`, the selector being one of
 * `account_id=<id>&billing_month=YYYY-MM`, `list=uncategorized|deposit_matched`,
 * `big_group=<slug>`. Lines in the order the expense-line pipeline emits them; the client sorts.
 * Categories and big groups ride along for the pickers on each line.
 */
export interface FlowsExpenseLinesResponse {
  unit: DisplayUnitCode;
  selector: FlowsExpenseLinesSelector;
  lines: FlowCcExpenseLineRow[];
  /**
   * Present on `list=uncategorized`, the one list the server pages (`page`, `page_size`; default
   * 1 and 10, at most 100): its lines largest in pesos first, then newest, and `lines` is that page.
   * Paging params with any other selector are a 400.
   */
  page?: FlowsExpenseLinesPage;
  /**
   * Present on a facturación selector: its section totals in the card's billing frame, each the Σ
   * of its lines' `billing_value` (abonos = `abono` lines; coste financiero = the other
   * `is_financing_cost` lines; gastos = the rest).
   */
  facturacion_totals?: FacturacionLineTotals;
  categories: CcExpenseCategoryDto[];
  big_groups: CcExpenseBigGroupDto[];
}

/** A facturación modal's section totals, each in the card's billing frame. */
export interface FacturacionLineTotals {
  gastos: Money;
  financing_cost: Money;
  abonos: Money;
}

/** A purchase a refund can name. */
export interface RefundablePurchase {
  /** The purchase as a link names it. */
  flow_id: number;
  purchase_date: string;
  name: ShownName;
}

/** A purchase a refund pays back, and its part of the refund (in the refund's currency). */
export interface RefundedPurchase extends RefundablePurchase {
  amount: Money;
  /** The person said how much; absent, the app dealt it. */
  stated?: true;
}

/** One purchase a refund may pay back (`GET /api/flows/expenses/refund-candidates`). */
export interface RefundCandidate extends RefundablePurchase {
  amount: Money;
  converted: LineConverted | null;
  /** What other refunds left of its cost, in the refund's currency: the most this one can pay back. */
  refundable: Money;
  /** The card or account that paid it. */
  origin_label: string;
  /** Under the credit's own merchant. */
  merchant_match: boolean;
}

/**
 * `GET /api/flows/expenses/refund-candidates?unit=&source=&account_id=&line_id=&q=`: the purchases a refund
 * may pay back. A card credit's are its own card's, in its currency; a deposit's any card's or account's. Without
 * `q` the recent ones, with it every purchase up to the refund's day it matches (server `cardRefundLinkWrites.ts`).
 */
export interface RefundCandidatesResponse {
  unit: DisplayUnitCode;
  /** The purchases the refund names now, each with its part. */
  linked: (RefundCandidate & { part: Money; stated?: true })[];
  /** The others. */
  candidates: RefundCandidate[];
  /** More purchases fit than the list holds. */
  more: boolean;
}

/** One page of a paged expense-lines list. */
export interface FlowsExpenseLinesPage {
  /** 1-based, clamped to the last page. */
  page: number;
  page_size: number;
  /** Lines in the whole list. */
  total: number;
}

/** `GET /api/flows/expenses/summary?unit=`: what the Expenses page needs besides the lists. */
export interface FlowsExpensesSummaryResponse {
  unit: DisplayUnitCode;
  categories: CcExpenseCategoryDto[];
  big_groups: CcExpenseBigGroupDto[];
  /** Big groups some line carries, sorted: the default chart exclusion. */
  active_big_group_slugs: string[];
  /** Additional-card charges vs the reimbursements paying them back. */
  additional_cards: AdditionalCardsSummary;
}

/**
 * The Expenses page's ranges for the month-to-date chart and its day strip (`GET
 * /api/flows/expenses/spent?range=`): N days ending today, or every day since the first spend.
 */
export const EXPENSES_SPENT_RANGES = ["90d", "1y", "5y", "total"] as const;
export type ExpensesSpentRange = (typeof EXPENSES_SPENT_RANGES)[number];

/** One day of spend on the Expenses page, with its heat level (0 = nothing, 1–4 by quartile). */
export interface ExpensesSpentDay {
  /** YYYY-MM-DD. */
  day: string;
  /** What the day spent, in the payload's unit (refunds net). */
  total: number;
  level: 0 | 1 | 2 | 3 | 4;
}

/** One day of the month-to-date chart: each category's spend so far this month, and their sum. */
export interface ExpensesSpentChartDay {
  day: string;
  /** Month-to-date per category, aligned with `category_slugs`; resets on the 1st. */
  stacks: number[];
  /** Month-to-date gasto: what the month's total counts so far (a mortgage payment's carrying, never its amortization). */
  total: number;
}

/** One cell of the month × category matrix, with its bar (0–1, one scale for the whole matrix). */
export interface ExpensesSpentCell {
  value: number;
  bar: number;
}

/** One month of the Expenses page, by the day each expense was spent. */
export interface ExpensesSpentMonth {
  /** YYYY-MM. */
  month: string;
  /** Gasto del mes: what counts, excluded big groups left out. */
  total: number;
  /** Every spend line of the month, big groups and non-counting categories included. */
  total_real: number;
  line_count: number;
  /** Per category (at the request's level), aligned with `category_slugs`, with bars. */
  cells: ExpensesSpentCell[];
  /** The month's own bar on the totals row (0–1 across the payload's months). */
  total_bar: number;
  /** Every calendar day of the month through today, heat levels over the payload's months. */
  days: ExpensesSpentDay[];
}

/** A year's average monthly gasto over its complete months (YYYY-MM, inclusive). */
export interface ExpensesSpentYearAverage {
  year: string;
  from_ym: string;
  through_ym: string;
  avg: number;
}

/**
 * `GET /api/flows/expenses/spent?unit=&mode=&level=&range=&exclude_big_groups=&include_pre_tax=`:
 * the Expenses page by the day each expense was spent (server `flowsExpensesSpent.ts`). A card
 * purchase counts on its purchase day, a cuota («split») on the day its statement billed it, a
 * whole installment purchase («total») on its purchase day; nothing after today. Excluded big
 * groups are left out of everything but `total_real`.
 */
export interface FlowsExpensesSpentResponse {
  unit: DisplayUnitCode;
  mode: "split" | "total";
  level: "category" | "subcategory";
  include_pre_tax: boolean;
  excluded_big_groups: string[];
  range: ExpensesSpentRange;
  /** Chile today (YYYY-MM-DD). */
  today: string;
  /** Stack order of the chart and the matrix rows (categories with no spend in the months dropped). */
  category_slugs: string[];
  /** Every day of the range through today, oldest first. */
  chart: ExpensesSpentChartDay[];
  /** The same days' own spend and heat levels (over the range), for the strip under the chart. */
  day_strip: ExpensesSpentDay[];
  /** The last months through the current one, oldest first. */
  months: ExpensesSpentMonth[];
  /**
   * Per year the chart's days touch, the average monthly gasto over that year's complete months
   * (from the first month with spend, through last month), oldest first; a year with no complete
   * month is absent.
   */
  year_averages: ExpensesSpentYearAverage[];
  /** Big groups that hold spend in the mode (every big group counted), sorted by label. */
  big_group_usage: BigGroupUsage[];
}

/** One day of an Expenses line list, newest day first. */
export interface ExpensesSpentLinesDay {
  day: string;
  /** What the day's listed lines count toward gastos, in the unit. */
  total: number;
  lines: FlowCcExpenseLineRow[];
}

/**
 * `GET /api/flows/expenses/spent/lines?unit=&mode=&level=&month=[&day=][&category=]&exclude_big_groups=&include_pre_tax=`:
 * the lines that count toward one month (or one day of it), optionally one category at the
 * request's level, grouped by day, by the same rule as {@link FlowsExpensesSpentResponse}.
 */
export interface FlowsExpensesSpentLinesResponse {
  unit: DisplayUnitCode;
  month: string;
  day: string | null;
  category: string | null;
  total: number;
  line_count: number;
  days: ExpensesSpentLinesDay[];
  categories: CcExpenseCategoryDto[];
  big_groups: CcExpenseBigGroupDto[];
}

/** One big group's spend in an installment mode (server `bigGroupUsageByMode`). */
export interface BigGroupUsage {
  slug: string;
  label: string;
  /** In the payload's unit, rounded to its minor digits. */
  total: number;
  purchase_count: number;
}

/** One month / year of «Tarjetas adicionales» (server `additionalCardReimbursements.ts`). */
export interface AdditionalCardsPeriodRow {
  period_month: string;
  as_of_date: string;
  /** In the summary's `unit`; null when a line of the period has no value in it. */
  charges: number | null;
  charge_count: number;
  reimbursements: number | null;
  reimbursement_count: number;
  net: number | null;
  balance: number | null;
}

export interface AdditionalCardsSummary {
  /** The display unit every amount is in (the request's). */
  unit: string;
  /** Oldest first. */
  by_month: AdditionalCardsPeriodRow[];
  by_year: AdditionalCardsPeriodRow[];
  totals: {
    charges: number | null;
    reimbursements: number | null;
    balance: number | null;
  };
}

/** A checking credit the income page lists, its `amount` in the payload's unit (null with no rate on file). */
export interface FlowCheckingIncomeLine {
  movement_id: number;
  account_id: number;
  account_label: string;
  received_on: string;
  amount: number | null;
  /** The name the row shows (the expense lines' name rule over `description`). */
  name: ShownName;
  /** The bank's text behind `name`, for the ⓘ card only. */
  name_detail?: ShownNameDetail;
  source: "checking";
  transfer_counterparty?: TransferCounterparty;
}

export interface FlowExcludedCheckingIncomeLine {
  movement_id: number;
  account_id: number;
  account_label: string;
  received_on: string;
  /** In the payload's unit (null with no rate on file). */
  amount: number | null;
  /** The name the row shows (the expense lines' name rule over `description`). */
  name: ShownName;
  /** The bank's text behind `name`, for the ⓘ card only. */
  name_detail?: ShownNameDetail;
  note: string | null;
  transfer_counterparty?: TransferCounterparty;
}

export type IncomeAutoFilterReason =
  | "excluded_description"
  | "mercado_capitales_reversal"
  | "internal_withdrawal"
  | "afp_retiro_return"
  | "net_worth_capital_return";

export interface FlowFilteredCheckingIncomeLine {
  movement_id: number;
  account_id: number;
  account_label: string;
  received_on: string;
  /** In the payload's unit (null with no rate on file). */
  amount: number | null;
  /** The name the row shows (the expense lines' name rule over `description`). */
  name: ShownName;
  /** The bank's text behind `name`, for the ⓘ card only. */
  name_detail?: ShownNameDetail;
  filter_reason: IncomeAutoFilterReason;
  transfer_counterparty?: TransferCounterparty;
}

export interface FlowManualIncomeLine {
  id: number;
  received_on: string;
  /** In the payload's unit (null with no rate on file). */
  amount: number | null;
  source: string | null;
  note: string | null;
  origin: "manual";
}

/** `GET /api/income?unit=` — every line amount in `unit` (a payslip's own figures stay native). */
export interface FlowsIncomeResponse {
  unit: string;
  lines: FlowCheckingIncomeLine[];
  manual: FlowManualIncomeLine[];
  work_earnings: FlowWorkEarningRow[];
  income_kind_by_movement_id: Record<number, IncomeKind>;
  payroll_period_by_movement_id: Record<number, string>;
  excluded_lines: FlowExcludedCheckingIncomeLine[];
  filtered_lines: FlowFilteredCheckingIncomeLine[];
  /** Credits marked as refunds of spending: never income; each a negative gastos line in its category. Newest first. */
  refund_lines: (FlowCheckingIncomeLine & { category_slug: string })[];
  /** Gross pay → deductions → net pay from the payslips' lines (server-built). */
  payroll_breakdown: PayrollBreakdownPayload;
  /** Each salary payslip recomputed from the month's legal parameters vs what it printed (server-built). */
  payslip_checks: PayslipChecksRow[];
  /** The page's month rows, day points and total in the requested unit (server-built, the overview's income rule). */
  aggregates: FlowsIncomeAggregates;
  /** Each side list's sum in the payload's unit, and how many of its lines that sum leaves out (no rate on file). */
  list_totals: Record<"refund_lines" | "filtered_lines" | "excluded_lines", IncomeSideListTotal>;
}

export interface IncomeSideListTotal {
  amount: number;
  /** Lines with no rate on file for their day: listed with «—», not in `amount`. */
  unpriced: number;
}

export interface FlowsIncomeAggregates {
  unit: DisplayUnitCode;
  /** Oldest first, through Chile today (zero months after the last arrival). */
  months: FlowIncomeMonthRow[];
  /** Days carrying income, by arrival date, oldest first. */
  days: FlowIncomeChartPoint[];
  /** Full history. */
  total: number;
}

export type PayslipCheckName =
  | "taxable_base"
  | "pension"
  | "health_minimum"
  | "unemployment"
  | "income_tax"
  | "pension_credited"
  | "social_security_tax"
  | "medicare_tax"
  | "federal_withholding"
  | "deferral_limit";
export interface PayslipCheck {
  check: PayslipCheckName;
  expected: number;
  printed: number;
  difference: number;
}
export interface PayslipChecksRow {
  payslip_id: number;
  period_month: string;
  jurisdiction: PayrollJurisdiction;
  /** The checks' amounts: pesos for a liquidación, dollars for a US pay stub. */
  currency: "clp" | "usd"; // convention-ok: a liquidación's checks are in pesos, a US pay stub's in dollars (jurisdiction decides)
  pension_fund: string | null;
  origin: "document" | "rebuilt";
  checks: PayslipCheck[];
  /** The checks off by more than their rounding. */
  differences: PayslipCheck[];
  /** The month's parameters are not published yet. */
  pending: boolean;
}

export const PAYROLL_BREAKDOWN_FIELDS = [
  "gross",
  "gross_taxable",
  "gross_non_taxable",
  "gross_indemnities",
  "gross_contractor",
  "pension",
  "pension_commission",
  "health",
  "unemployment",
  "income_tax",
  "voluntary_pension",
  "social_security",
  "insurance",
  "fees",
  "advance",
  /** US: Social Security + Medicare (FICA). */
  "social_security_medicare",
  /** US: 401(k) deferrals, pre-tax and Roth. */
  "retirement_401k",
  /** US: HSA contributions. */
  "hsa",
  /** US: vested RSUs delivered as shares. */
  "stock_paid",
  "other_withheld",
  /** Insurance + fees + a finiquito's combined contributions + advances + shares paid: the deductions with no column of their own. */
  "other_deductions",
  "deductions",
  "net",
  /** US: the employer's 401(k) match (a memo line, outside gross − deductions = net). */
  "employer_retirement",
] as const;
export type PayrollBreakdownField = (typeof PAYROLL_BREAKDOWN_FIELDS)[number];
/** Every field in the payload's unit. */
export type PayrollBreakdownValues = Record<PayrollBreakdownField, number>;
export interface PayrollBreakdownRow {
  /** YYYY-MM (month rows) or YYYY (year rows). */
  period: string;
  payslips: number;
  values: PayrollBreakdownValues;
  /** The part of `values.net` paid by severance payslips (the rest is salary). */
  net_severance: number;
}
export interface PayrollBreakdownPayload {
  /** The display unit every value is in (the request's). */
  unit: string;
  payslips: {
    payslip_id: number;
    period_month: string;
    employer_name: string;
    earning_type: PayrollEarningType;
    origin: "document" | "rebuilt";
    jurisdiction: PayrollJurisdiction;
    values: PayrollBreakdownValues;
  }[];
  months: PayrollBreakdownRow[];
  years: PayrollBreakdownRow[];
}

export type PayrollEarningType = "salary" | "severance";
/** A payslip's law: a Chilean liquidación or a US W-2 pay stub. */
export type PayrollJurisdiction = "cl" | "us";
export type PayrollLinkSource = "auto" | "manual";

export interface FlowWorkEarningRow {
  id: number;
  period_month: string;
  employer_name: string;
  employer_rut: string | null;
  pay_period_label: string | null;
  earning_type: PayrollEarningType;
  jurisdiction: PayrollJurisdiction;
  pay_period: "monthly" | "biweekly" | "semi_monthly";
  /** A US pay stub's pay date; null for a liquidación. */
  pay_date: string | null;
  base_salary_clp: number | null; // convention-ok: a liquidación's printed line item, in pesos as the payslip states it
  colacion_clp: number | null; // convention-ok: a liquidación's printed line item, in pesos as the payslip states it
  movilizacion_clp: number | null; // convention-ok: a liquidación's printed line item, in pesos as the payslip states it
  gratificacion_clp: number | null; // convention-ok: a liquidación's printed line item, in pesos as the payslip states it
  total_imponible_clp: number | null; // convention-ok: a liquidación's printed line item, in pesos as the payslip states it
  total_no_imponible_clp: number | null; // convention-ok: a liquidación's printed line item, in pesos as the payslip states it
  total_haberes_clp: number | null; // convention-ok: a liquidación's printed line item, in pesos as the payslip states it
  desc_afp_clp: number | null; // convention-ok: a liquidación's printed line item, in pesos as the payslip states it
  desc_health_clp: number | null; // convention-ok: a liquidación's printed line item, in pesos as the payslip states it
  desc_tax_clp: number | null; // convention-ok: a liquidación's printed line item, in pesos as the payslip states it
  desc_cesantia_clp: number | null; // convention-ok: a liquidación's printed line item, in pesos as the payslip states it
  desc_apv_clp: number | null; // convention-ok: a liquidación's printed line item, in pesos as the payslip states it
  desc_other_clp: number | null; // convention-ok: a liquidación's printed line item, in pesos as the payslip states it
  total_descuentos_clp: number | null; // convention-ok: a liquidación's printed line item, in pesos as the payslip states it
  wire_received_on: string | null;
  uf_mes: number | null;
  utm_mes: number | null;
  tope_previsional_uf: number | null;
  tope_cesantia_uf: number | null;
  source_pdf: string;
  movement_id: number | null;
  link_source: PayrollLinkSource | null;
  linked_received_on: string | null;
  linked_account_label: string | null;
  /** `read` off its document as printed; `confirmed`: a person settled what was read; `typed`: with no document. */
  entry: "read" | "confirmed" | "typed";
  /** The totals it does not print, summed from its lines (`PAYSLIP_COMPUTED_TOTALS`). */
  computed_totals: string[];
  /** Net pay in the payload's unit (a dollar contract's own dollars; pesos at the pay day's rate). */
  liquido: number | null;
  /** The paired deposit's pesos in the payload's unit. */
  linked_amount: number | null;
}

export type IncomeKind = PayrollEarningType | "other" | "parent_gift" | "rent";

/** One month of income, in the aggregates' unit, rounded to its minor digits. */
export interface FlowIncomeMonthRow {
  period_month: string;
  as_of_date: string;
  salary: number;
  severance: number;
  parent_gift: number;
  /** Rent of the tracked places (income kind `rent`). */
  rent: number;
  other: number;
  total: number;
  line_count: number;
  cumulative: number;
  /** The month's income legs, newest first (what `line_count` counts). */
  lines: FlowIncomeMonthLine[];
}

/**
 * One income leg of a month: a checking credit (`lines`), a manual entry (`manual`) or a dollar
 * wire with no bank movement (`work_earnings`), with its kind and its amount in the payload's unit.
 */
export interface FlowIncomeMonthLine {
  source: "checking" | "manual" | "work_earning";
  /** The movement id, the manual entry's id or the payslip's id, by `source`. */
  id: number;
  received_on: string;
  income_kind: IncomeKind;
  amount: number;
}

export interface FlowIncomeChartPoint {
  as_of_date: string;
  salary: number;
  severance: number;
  parent_gift: number;
  rent: number;
  other: number;
  total: number;
}

export type RealEstateExpenseLinkSource = "auto" | "manual";

export interface RealEstateExpenseLinkDto {
  purchase_key: string;
  link_source: RealEstateExpenseLinkSource;
  merchant: string | null;
  purchase_on: string | null;
  amount: number;
  /** The currency of the row's amounts: the one the place's bills are kept in. */
  currency: string;
  origin_label: string;
  source: FlowCcExpenseLineSource;
}

export interface RealEstateBillSlot {
  /** Null for read-only rows derived from the depto ledger (mortgage). */
  expense_entry_id: number | null;
  account_slug: ExpenseApartmentSlug;
  bill_month: string;
  spent_on: string;
  kind: string;
  expected_amount: number;
  /** The currency of the row's amounts: the one the place's bills are kept in. */
  currency: string;
  link: RealEstateExpenseLinkDto | null;
  /** A stored link that no longer holds (purchase gone, or outside the bill's +0..+2 window). */
  broken_link: { purchase_key: string; problem: "missing_purchase" | "outside_window" } | null;
  display_amount: number;
  note: string | null;
  kwh: number | null;
  m3: number | null;
  /** Months the payment covers, ending at `bill_month` (1 = that month alone); the chart spreads it. */
  months_covered: number;
  /** First month the payment covers (`bill_month` when it covers one). */
  covers_from: string;
  /** A mortgage cuota as paid: amortización, extra amortization and carrying (interés + seguros). */
  mortgage_parts: { amortization: number; /** Null in a fixed payment, which has none. */ extra_amortization: number | null; carrying: number } | null;
  can_link: boolean;
}

/** `GET /api/flows/expenses/real-estate/unlinked-purchases` rows (purchase-first assign pool). */
export interface RealEstateUnlinkedPurchaseDto {
  purchase_key: string;
  merchant: string | null;
  purchase_on: string | null;
  purchase_month: string;
  amount: number;
  /** The currency of the row's amounts: the one the place's bills are kept in. */
  currency: string;
  origin_label: string;
  source: FlowCcExpenseLineSource;
  category_slug: string;
  merchant_matches: boolean;
}

/** One tracked place (`expense_accounts` row under the real_estate group). */
export interface RealEstatePlaceDto {
  slug: string;
  label: string;
  sort_order: number;
  active_from: string | null;
  active_to: string | null;
  property_account_id: number | null;
  /** A DFL-2 «vivienda económica»: its rent is not declared, its contribuciones are halved for a window. */
  dfl2: boolean;
  /** Built area and the building's reception year: set with the flag, and only with it. */
  dfl2_built_m2: number | null;
  dfl2_reception_year: number | null;
  /** The last year of the contribuciones halving; null when not DFL-2. */
  dfl2_contribuciones_halved_through: number | null;
}

/** `GET /api/income/rent-places`: the places a rent credit can name, and the place each rent line names. */
export interface IncomeRentPlacesResponse {
  places: { slug: string; label: string; dfl2: boolean }[];
  place_by_movement_id: Record<number, string>;
}

export interface RealEstateExpenseAccountBlock {
  account_slug: ExpenseApartmentSlug;
  label: string;
  /** The place's bills by billed month, newest first; a month's total counts what was paid. */
  months: { bill_month: string; total: number; slots: RealEstateBillSlot[] }[];
  total: number;
  /** The currency of the row's amounts: the one the place's bills are kept in. */
  currency: string;
}

/** `GET /api/flows/expenses/real-estate` — bill slots linked to gastos purchases. */
export interface RealEstateExpensesResponse {
  places: RealEstatePlaceDto[];
  slots: RealEstateBillSlot[];
  by_account: Record<string, RealEstateExpenseAccountBlock>;
  /**
   * Keyed `all` and by place slug. Monthly only — the chart rolls years up after its Rango cut
   * (`clipMonthsThenRollup`), counted back from the scope's last point.
   */
  chart_scopes: Record<string, RealEstateChartScopeDto>;
  total: number;
  /** The currency of the row's amounts: the one the place's bills are kept in. */
  currency: string;
}

export interface RealEstateLinkCandidateDto {
  purchase_key: string;
  merchant: string | null;
  purchase_on: string | null;
  amount: number;
  /** The currency of the row's amounts: the one the place's bills are kept in. */
  currency: string;
  origin_label: string;
  source: FlowCcExpenseLineSource;
  merchant_matches: boolean;
  /** Months from bill month (0 = same month, 1–2 = later card payment). */
  purchase_month_offset: number;
}

/**
 * The page bundle's `latest_movements` (home «Últimos movimientos»): the newest movements, each on
 * the day it happened (`on`). Expense lines go out whole (every line the Expenses page lists in
 * «Total» mode, whether it counts toward gastos or not; cuota lines never), income as its own row.
 */
export interface LatestMovementsResponse {
  /** `DTO_SCHEMA_VERSIONS.latest_movements`: the client stores this payload under that version. */
  schema_version: (typeof DTO_SCHEMA_VERSIONS)["latest_movements"];
  /** Newest first (by `on`): the newest `limit`. */
  rows: LatestMovementRow[];
  /** More rows follow inside the list's 100-row window: a longer `limit` would show them. */
  has_more: boolean;
  categories: CcExpenseCategoryDto[];
  big_groups: CcExpenseBigGroupDto[];
}

export type LatestMovementRow = (
  | {
      kind: "expense";
      /** The day the movement happened (ISO): a credit's arrival, never a backdated transaction date. */
      on: string;
      line: FlowCcExpenseLineRow;
    }
  | {
      kind: "income";
      on: string;
      income: LatestIncomeMovement;
    }
  | {
      kind: "card_payment";
      on: string;
      payment: LatestCardPayment;
    }
  | {
      kind: "movement";
      /** The movement's own day (`occurred_on`); the list's order is its flow's first-seen stamp. */
      on: string;
      movement: LatestLedgerMovement;
    }
) & {
  /**
   * Which way the money went, for the row's direction icon and its unsigned amount: `in` (income, and
   * spending coming back: a refund, a credit note, an annulment), `out` (a purchase, a debit) or
   * `neutral` (a card paid with another card, a transfer between own accounts, a deposit into an own
   * account: nothing left the user's accounts).
   */
  direction: LatestMovementDirection;
  /**
   * A `neutral` row where cash came back into an own account from something else the user owns (a
   * share, coin or fund sold): its neutral icon is drawn green. Null on every other row.
   */
  neutral_tone: "in" | null;
  /**
   * Money out that is no new expense: a card paid from a bank account. The cash left, the purchases
   * it pays are rows of their own. The row draws an out arrow; any other `out` row draws none.
   */
  pays_debt: boolean;
  /** Money in that is not income: a refund or credit note, or the annulment of a purchase. */
  credit_kind: LatestMovementCreditKind | null;
  /**
   * What makes the row the same row for the arrival animation: its flow (`flow:<id>`), which a
   * re-import, a cartola replacing the daily row or a payment conversion keeps; a row with no flow,
   * its own key.
   */
  arrival_key: string;
};

export type LatestMovementDirection = "in" | "out" | "neutral";
export type LatestMovementCreditKind = "refund" | "annulment";

/**
 * A card payment, once: the `pago_tarjeta` transfer that paid a card — from a bank account, or from
 * another card (a facturado paid with a charge or a cuota plan there). Its evidence lines (the PAGO
 * on the card paid, the paying charge or plan) ride along for their category and note controls and
 * are not listed as rows of their own.
 */
export interface LatestCardPayment {
  /** `movement:<id>`. */
  key: string;
  movement_id: number;
  from: { kind: "card"; card_brand: string; card_last4: string } | { kind: "account"; account_name: string };
  to: { card_brand: string; card_last4: string };
  amount: Money;
  /** Its value in the requested display unit (null with no rate on file). */
  converted: LineConverted | null;
  lines: FlowCcExpenseLineRow[];
}

/** One side of a ledger movement: the account, and the net-worth bucket it files under (null: none). */
export interface LatestLedgerAccount {
  id: number;
  name: string;
  bucket_slug: string | null;
}

/**
 * A ledger movement no other row of «Últimos movimientos» lists (a trade, a dividend, a pension or
 * unemployment-fund credit, a transfer between own accounts, an fx exchange), drawn like a row of
 * the flows table: a transfer once, from its origin to its target; a single-leg movement on its
 * account.
 */
export interface LatestLedgerMovement {
  /** `movement:<id>`. */
  key: string;
  movement_id: number;
  /** The flows table's type (`movementFlowTypeFromRow`, `internalTransferFlowType` for a transfer) and its label. */
  flow_type: string;
  flow_type_name: FlowTypeName;
  /** The stored kind (`movements.flow_kind`); null on a plain movement. */
  flow_kind: string | null;
  /** A transfer's origin; null on a single-leg movement. */
  from: LatestLedgerAccount | null;
  /** A transfer's target, or the single-leg movement's account. */
  to: LatestLedgerAccount;
  /** Unsigned, in the movement's currency (a transfer: its from-leg). */
  amount: Money;
  /** A cross-currency transfer's to-leg (an fx exchange's dollars); null otherwise. */
  counter_amount: Money | null;
  /** Its value in the requested display unit: null when already in it; its other leg when that is in it, else at its day's rate. */
  converted: LineConverted | null;
  /** Units the movement moves (shares bought or sold, cuotas); null when none. */
  units_delta: number | null;
  /** A fund switch's to-leg units (the new fund's cuotas); null on every other row. */
  counter_units_delta: number | null;
  /** The money per unit moved (a share's price, a cuota's value), in `amount`'s currency; null without units or money. */
  unit_price: Money | null;
  /** A conversion's rate (`quote` per unit of `base`, the same from either side); null on a one-currency movement. */
  rate: { rate: number; base: string; quote: string } | null;
  /** The name the row shows (the flows table's), null when the movement has no note. */
  name: ShownName | null;
  name_detail?: ShownNameDetail;
}

/** An income credit (checking) or a hand-entered income, as the income page counts it. */
export interface LatestIncomeMovement {
  /** Stable row key: `checking:<movement id>` or `manual:<id>`. */
  key: string;
  source: "checking" | "manual";
  /** Checking account label; null for manual income. */
  account_label: string | null;
  /** The name the row shows (checking: through the expense lines' name rule; manual: its source, else its note). */
  name: ShownName;
  /** The bank's text behind `name`, for the ⓘ card only. */
  name_detail?: ShownNameDetail;
  /** The credit in its own currency: a dollar checking account's in dollars, any other in pesos. */
  amount: Money;
  /** Its value in the requested display unit (another currency at the day's rate; null with no rate). */
  converted: LineConverted | null;
  income_kind: IncomeKind | null;
  transfer_counterparty?: TransferCounterparty;
  /** The payer's short label when the shown name does not already carry it. */
  link_label?: ExpenseLinkLabel;
}

/**
 * `GET /api/flows/deposits` — amounts may be negative (withdrawals). Monthly chart blocks only:
 * the chart rolls years up after its Rango cut (`clipMonthsThenRollup`).
 */
export interface FlowsDepositsResponse {
  /** The display unit every amount is in (the request's). */
  unit: string;
  rows: FlowDepositRow[];
  chart_monthly: FlowDepositChartPoint[];
  /** Diario: one point per day carrying a deposit, oldest first (server-built). */
  chart_daily: FlowDepositChartPoint[];
  /** Sum of all row amounts (the flows overview's deposits + contributions_outside_payslip). */
  net_total: number;
  /** The credits of the accounts only payroll funds (AFP, AFC, 401(k), HSA) and the rest (Σ = net total). */
  pre_tax_total: number;
  post_tax_total: number;
  fx_conversion_warnings?: FxConversionWarning[];
  /** Each category's deposits by calendar month (newest first), with the server's sums. */
  by_category: Record<
    DepositFlowCategory,
    { total: number; months: { month: string; total: number; rows: FlowDepositRow[] }[] }
  >;
}
