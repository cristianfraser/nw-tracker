/** GET /api/tax-return — the local Formulario 22 (server: f22/payload.ts). */

export type TaxReturnRowSection =
  | "income"
  | "subtotal"
  | "deduction"
  | "tax"
  | "credit"
  | "result"
  | "memo"
  | "payment"
  | "other";

/** Where a code sits in the list the page draws: the groups follow each other in this order. */
export type TaxReturnRowGroup = "income" | "base" | "tax" | "result" | "payment" | "other";

export type TaxReturnRow = {
  code: number;
  section: TaxReturnRowSection;
  group: TaxReturnRowGroup;
  filed: number | null;
  informed: number | null;
  draft: number | null;
  changed: boolean;
  /** Draft less filed whenever both state the code (0 when they agree); null when either is missing, and in the payment section. */
  difference: number | null;
  informed_mismatch: boolean;
  /** The third-party figure is unlike the value it stands beside: the filed one, or the draft's in a year with no filed form. */
  informed_differs: boolean;
  /** Listed by the «differences» view and marked in the list: a changed code, or one whose third-party figure differs. */
  flagged: boolean;
  /** Every source that states the code (filed, informed, draft) states the same value. */
  sources_agree: boolean;
  estimated: boolean;
  /** Why a non-resident year does not declare the code a third party informed (empty otherwise). */
  not_declared: TaxReturnExcludedReason[];
};

export type TaxReturnCryptoSale = {
  date: string;
  coin: string;
  units: number;
  proceeds_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  cost_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  cost_reajustado_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  gain_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  december_pct: number;
  gain_december_clp: number; // convention-ok: an F22 figure is stated in pesos by law
};

export type TaxReturnDividend = {
  date: string;
  net_usd: number; // convention-ok: the foreign document's own dollars, stated beside the F22 pesos
  /** Null until the broker document with the gross / withholding split is imported. */
  gross_usd: number | null; // convention-ok: the foreign document's own dollars, stated beside the F22 pesos
  withholding_usd: number | null; // convention-ok: the foreign document's own dollars, stated beside the F22 pesos
  gross_clp: number | null; // convention-ok: an F22 figure is stated in pesos by law
  withholding_clp: number | null; // convention-ok: an F22 figure is stated in pesos by law
};

/** A dividend of the year a broker's document prints and the ledger lacks, on a day whose dividends the return declares: in none of its figures. Empty when none is known. */
export type TaxReturnMissingDividend = { date: string; ticker: string; net: number; currency: string };

export type TaxReturnForeignShareSale = {
  date: string;
  account_name: string;
  units: number;
  gain_usd: number; // convention-ok: the foreign document's own dollars, stated beside the F22 pesos
  result_clp: { usd_31dic: number; clp_ipc: number }; // convention-ok: an F22 figure is stated in pesos by law
};

/** An art. 107 LIR instrument: a fund unit (code 1813, art. 107 N°2) or a share (code 1809, N°1). */
export type TaxReturnArt107Sale = {
  date: string;
  account_name: string;
  ticker: string;
  kind: "fund" | "share";
  units: number;
  proceeds_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  cost_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  cost_reajustado_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  /** The 31-December close option's cost; null when no close is stored or the lot was bought in an open year. */
  cost_close_dec31_clp: number | null; // convention-ok: an F22 figure is stated in pesos by law
  /** The result under each resident cost option; `close_dec31` is null when its cost is. */
  result_clp: { cost_paid: number; close_dec31: number | null }; // convention-ok: an F22 figure is stated in pesos by law
  /** By sale date: `tax_10pct` before 2027, `inr` (ingreso no renta, no code) from 2027. */
  regime: "tax_10pct" | "inr";
};

export type TaxReturnArt107Distribution = {
  date: string;
  account_name: string;
  amount_clp: number; // convention-ok: an F22 figure is stated in pesos by law
};

/** GET /api/tax-return `art107`: the art. 107 LIR fund and share sales and the fund distributions (server: f22/art107.ts). */
export type TaxReturnArt107 = {
  lot_method: "fifo" | "lifo" | "average";
  provisional: boolean;
  /** The sale date from which the mayor valor is ingreso no renta (the reform's vigencia). */
  inr_from: string;
  default_option: "cost_paid" | "close_dec31";
  sales: TaxReturnArt107Sale[];
  /** Results of the `tax_10pct` sales only, under each cost option. */
  totals_clp: { cost_paid: number; close_dec31: number | null }; // convention-ok: an F22 figure is stated in pesos by law
  /** F22 1814: the year's net art. 107 result under the default option. */
  result_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  /** F22 1815: the carried-forward loss, reajustada (≤ 0). */
  carried_loss_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  /** Where the carried loss came from: the filed previous return, the app's own result, or none. */
  carried_loss_source: "filed" | "app" | null;
  /** F22 1816: the art. 107 base or loss. */
  base_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  /** F22 1830: the 10% single tax on the base (line 66), added to the settlement (305). */
  tax_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  /** DJ 1891 «Monto Total Ventas» for the fund units, beside the app's proceeds. */
  informed_sales_clp: number | null; // convention-ok: an F22 figure is stated in pesos by law
  /** DJ 1922 B1 «…que cumplen requisitos art. 107 LIR (actualizada)»: the informed art. 107 difference. */
  informed_result_clp: number | null; // convention-ok: an F22 figure is stated in pesos by law
  distributions: TaxReturnArt107Distribution[];
  /** The estimate behind code 105 (dividends afectos al IGC): the cash the fund credited. */
  distributions_clp: number; // convention-ok: an F22 figure is stated in pesos by law
};

export type TaxReturnLossOffsetSource = "crypto" | "foreign_shares" | "foreign_dividends" | "funds_interest" | "foreign_fx";

/** A realized disposal of foreign currency bought with pesos (server: f22/foreignFx.ts): proceeds and cost at its Banco Central observado. */
export type TaxReturnForeignFxDisposal = {
  date: string;
  account_name: string;
  /** ISO code of the currency that left (lowercase). */
  currency: string;
  amount: number;
  /** Distinct purchase dates of the lots consumed, oldest first. */
  purchase_dates: string[];
  proceeds_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  /** Nominal pesos, no IPC reajuste. */
  cost_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  gain_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  /** The December reajuste on the result (IPC from the month before the disposal), never negative. */
  december_pct: number;
  gain_december_clp: number; // convention-ok: an F22 figure is stated in pesos by law
};

/** GET /api/tax-return `foreign_fx`: the year's exchange result on the foreign currency bought with pesos, every currency. */
export type TaxReturnForeignFx = {
  /** Where it goes on the form: art. 20 N°5 income (line 58 d, code 1901 + IDPC credited back) or the crypto's 1032 / 169. */
  route: "idpc_1901" | "igc_1032";
  /** Which outflows realize it: Oficio 2573 (spending foreign currency sells it), Oficio 2390 (only to a third party / pesos), none. */
  posture: "oficio_2573" | "oficio_2390" | "none";
  purchase_cost: "observado" | "pesos_paid";
  /** The income year's November IPC is not published: the reajuste runs to `reajuste_to_month`. */
  provisional: boolean;
  reajuste_to_month: string;
  disposals: TaxReturnForeignFxDisposal[];
  /** Money charged as fees: its cost is lost, never deducted. */
  fees: { date: string; account_name: string; currency: string; amount: number; cost_lost_clp: number }[]; // convention-ok: an F22 figure is stated in pesos by law
  fees_lost_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  /** What the other posture would have realized (information only). */
  deferred: { date: string; account_name: string; currency: string; amount: number; gain_clp: number }[]; // convention-ok: an F22 figure is stated in pesos by law
  deferred_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  /** How many rows the section lists: the realized outflows and the fees (the deferred ones are one total). */
  listed_lines: number;
  /** Each currency's share of the year, in pesos (the codes take their sum). */
  by_currency: {
    currency: string;
    disposals: number;
    result: number;
    result_december: number;
    fees_lost: number;
    deferred: number;
  }[];
  result_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  result_december_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  /** The pesos the route puts in each code; null when the code is not used (a loss under 1901 states nothing). */
  codes: { 1901: number | null; idpc_clp: number | null; 1032: number | null; loss169: number | null }; // convention-ok: an F22 figure is stated in pesos by law
};

/** Gains and losses that offset each other within one year, and what is left on either side. */
export type TaxReturnOffsetBalance = {
  gains_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  losses_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  deducted_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  unused_loss_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  taxed_gain_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  /** IGC at stake for the unused loss or the taxed gain; null without a tax chain. */
  tax_effect_clp: number | null; // convention-ok: an F22 figure is stated in pesos by law
};

/** The year's code-169 pool (F22 line 17): losses deduct only from these gains, in the same year. */
export type TaxReturnLossOffset = TaxReturnOffsetBalance & {
  parts: { source: TaxReturnLossOffsetSource; gain_clp: number; loss_clp: number }[]; // convention-ok: an F22 figure is stated in pesos by law
  /**
   * What makes up the year's result, source by source in `parts` order: each crypto sale, foreign
   * share sale and estimated fund redemption (`sale`, result in December pesos), then what a source
   * has with no sale behind it (dividends, interest, a filed figure): `rest` after its sales,
   * `total` when it lists none. A
   * source's rows add up to its gain less loss (foreign shares: their own net).
   */
  items: { source: TaxReturnLossOffsetSource; kind: "sale" | "rest" | "total"; date: string | null; name: string | null; result_clp: number }[]; // convention-ok: an F22 figure is stated in pesos by law
};

/** One place's rent of the year (server: f22/rentals.ts), reajustada to December. */
export type TaxReturnRentalPlace = {
  slug: string;
  label: string;
  /** DFL-2: the rent is not declared (DFL N° 2 art. 15); otherwise it is code 1849. */
  dfl2: boolean;
  credits: number;
  rent_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  /** Contribuciones paid in the year (they credit the IGC only on a taxable place). */
  property_tax_paid_clp: number; // convention-ok: an F22 figure is stated in pesos by law
};

/** GET /api/tax-return `rentals`: the year's rents, taxable (1849 → 955, credit 1637) and exempt DFL-2. */
export type TaxReturnRentals = {
  provisional: boolean;
  places: TaxReturnRentalPlace[];
  taxable_rent_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  exempt_rent_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  /** Línea 39: the contribuciones paid on the taxable places, the cap (IGC on the rent) and the credit; null without taxable rent. */
  property_tax_credit: { paid_clp: number; cap_clp: number; credit_clp: number } | null; // convention-ok: an F22 figure is stated in pesos by law
};

/**
 * GET /api/tax-return `foreign_income` (server: f22/foreignIncome.ts): a salary earned abroad (US pay
 * stubs → code 1030, its credit 748 / 1018 under art. 41 A and the Chile–US treaty) and a foreign
 * broker's interest (in 1104).
 */
export type TaxReturnForeignIncome = {
  salary: {
    /** The year's closing observado is not published yet: the latest one is used. */
    provisional: boolean;
    stubs: number;
    /** Gross pay, dollars (nothing deducted: FICA is not a Chilean-law contribution, Circular 31/2021). */
    income_usd: number; // convention-ok: the foreign document's own dollars, stated beside the F22 pesos
    /** The same in pesos at the year-end observado (art. 41 A N°7 letra a), no reajuste). */
    gross_clp: number; // convention-ok: an F22 figure is stated in pesos by law
    /** The 1040's line 24 (total tax): the filed return's, or the draft's. */
    us_tax_usd: number; // convention-ok: the foreign document's own dollars, stated beside the F22 pesos
    /** `nonresident_alien_not_drafted`: a nonresident alien's 1040-NR is not drafted — no credit until the filed return is stored. */
    us_tax_source: "filed" | "draft" | "nonresident_alien_not_drafted" | null;
    us_tax_clp: number; // convention-ok: an F22 figure is stated in pesos by law
    /** Code 1030: gross less the US tax. */
    net_clp: number; // convention-ok: an F22 figure is stated in pesos by law
    /** min(US tax, 35 % of the gross): the incremento in 748 and the credit before its cap. */
    credit_clp: number; // convention-ok: an F22 figure is stated in pesos by law
    /** The IGC on this income (the credit's cap, no refund) and what 1018 took; null without a credit. */
    credit_cap_clp: number | null; // convention-ok: an F22 figure is stated in pesos by law
    credit_applied_clp: number | null; // convention-ok: an F22 figure is stated in pesos by law
  };
  interest: {
    lines: { date: string; account_name: string; usd: number }[];
    usd: number;
    /** At the year-end observado, in 1104. */
    clp: number;
  };
};

export type TaxJurisdiction = "cl" | "us";

/** A declared tax residency period (server: taxResidency.ts; GET|POST /api/tax-residency). */
export type TaxResidencyPeriodDto = {
  id: number;
  jurisdiction: TaxJurisdiction;
  from: string;
  /** Null: the open period. */
  to: string | null;
  note: string | null;
};

/** The regime of an income year under the declared residency: Chile the whole year, none of it, or the departure year. */
export type TaxReturnRegime = "resident" | "nonresident" | "split";

export type TaxReturnDateWindow = { from: string; through: string };

/** Why an item of a non-resident window enters no code (server: f22/draft.ts, «Residency»). */
export type TaxReturnExcludedReason = "nonresident" | "treaty_art13_8" | "fund_unico_withheld" | "withheld_at_source" | "no_igc";

export type TaxReturnExcludedKind =
  | "us_salary"
  | "foreign_dividends"
  | "foreign_interest"
  | "foreign_shares"
  | "options"
  | "foreign_fx"
  | "crypto"
  | "fund_redemptions"
  | "fund_distributions"
  | "chile_interest"
  | "mortgage_interest"
  | "apv"
  | "property_tax_credit";

/** An item the non-resident part does not declare, kept in the payload with its amount and reason. */
export type TaxReturnExcludedItem = {
  kind: TaxReturnExcludedKind;
  reason: TaxReturnExcludedReason;
  clp: number;
  /** Lines, sales, stubs… behind the amount (0 for a yearly DJ figure). */
  count: number;
  window: TaxReturnDateWindow;
};

/** The declared residency the draft was built on. */
export type TaxReturnResidency = {
  regime: TaxReturnRegime;
  /** A declared period covers the year (false: Chile, the undeclared default). */
  declared: boolean;
  cl: "full" | "none" | { through: string };
  us: "full" | "none" | { from: string };
  /** The assumption the return states when a residency is declared (the client shows its own translation); null otherwise. */
  assumption: string | null;
  periods: TaxResidencyPeriodDto[];
  resident_window: TaxReturnDateWindow | null;
  art103_departure_return_built: false;
};

/** The non-resident part: the Impuesto Adicional (línea 72, codes 32 / 34) on the Chilean-source items of its window. */
export type TaxReturnNonresidentPart = {
  window: TaxReturnDateWindow;
  tax_computed: boolean;
  /** 1849 / 955 / 158 / 32 / 34 and the art. 107 codes of this part (zeros left out). */
  codes: Record<string, number>;
  taxable_rent_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  exempt_rent_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  places: { slug: string; label: string; dfl2: boolean; credits: number; rent_clp: number }[]; // convention-ok: an F22 figure is stated in pesos by law
  /** Art. 107 sales of the window at the general-rule cost, the 10 % único (withheld by the broker, art. 107 N°6). */
  art107: { sales: number; result_clp: number; tax_clp: number }; // convention-ok: an F22 figure is stated in pesos by law
};

/**
 * GET /api/tax-return/years — what the page's year picker and Chile / US switch offer. Its own
 * request, drafting nothing, so it answers while a year's return fails.
 */
export type TaxReturnYearsResponse = {
  default_tax_year: number;
  /** Newest first. `us_tax_year` is the income year's US tax year when it has a 1040; null otherwise. */
  years: { tax_year: number; us_tax_year: number | null }[];
};

export type TaxReturnResponse = {
  tax_year: number;
  income_year: number;
  provisional: boolean;
  base: "filed" | "informed" | "payroll" | "fees" | "none";
  regime: TaxReturnRegime;
  residency: TaxReturnResidency;
  /** The non-resident part (a non-resident year, or the departure year's second part); null for a resident year. */
  nonresident: TaxReturnNonresidentPart | null;
  excluded: TaxReturnExcludedItem[];
  tax_computed: boolean;
  uta_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  uta_provisional: boolean;
  salary: {
    months: number;
    taxable_pay_clp: number; // convention-ok: an F22 figure is stated in pesos by law
    withheld_tax_clp: number; // convention-ok: an F22 figure is stated in pesos by law
    incomplete_months: string[];
    provisional: boolean;
  };
  /** The fees box drafted from the boletas de honorarios issued (null: none, or a filed year). */
  fees: {
    receipts: number;
    gross_clp: number; // convention-ok: an F22 figure is stated in pesos by law
    presumed_expenses_clp: number; // convention-ok: an F22 figure is stated in pesos by law
    apv_clp: number; // convention-ok: an F22 figure is stated in pesos by law
    net_clp: number; // convention-ok: an F22 figure is stated in pesos by law
    retention_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  } | null;
  year_end_observado: number;
  /** How the filed form was settled: its refund or payment against the linked bank movements. */
  settlement: {
    expected: { kind: "refund" | "payment"; amount: number } | null;
    links: {
      kind: "refund" | "payment" | "offset_kept" | "offset_paid";
      account_id: number | null;
      account_name: string | null;
      movement_id: number | null;
      /** An offset's other tax year: the debt it paid (`offset_kept`) or the refund that paid it (`offset_paid`). */
      other_tax_year: number | null;
      occurred_on: string;
      amount: number;
      description: string;
    }[];
    settled: number;
    difference: number | null;
  } | null;
  /** The year's salary payslips: tax withheld vs the monthly table on each payslip's taxable amount. */
  payroll_withholding: {
    income_year: number;
    payslips: number;
    withheld: number;
    by_table: number;
    difference: number;
    months_with_differences: string[];
    /** The payslips checked against the table (a payslip waiting for its month's parameters is not): the rows of `months`. */
    checked_payslips: number;
    /** Some checked payslip withheld something other than the table's tax. */
    differs: boolean;
    months: { payslip_id: number; period_month: string; origin: "document" | "rebuilt"; withheld: number; by_table: number; difference: number; differs: boolean }[];
    /**
     * The year the withholding is a credit against, from the draft's codes: the base (170), the IGC
     * on it (157), the withheld tax actualizado (162), the other credits 304 subtracts, the IGC
     * determined (304), the form's other items (305 − 304: fee retentions, art. 107 tax,
     * contributions) and the result (305; negative = a refund). Null where the draft computes no IGC.
     */
    year: {
      taxable_base_clp: number; // convention-ok: an F22 figure is stated in pesos by law
      igc_clp: number; // convention-ok: an F22 figure is stated in pesos by law
      withheld_clp: number; // convention-ok: an F22 figure is stated in pesos by law
      other_credits_clp: number; // convention-ok: an F22 figure is stated in pesos by law
      igc_determined_clp: number; // convention-ok: an F22 figure is stated in pesos by law
      other_items_clp: number; // convention-ok: an F22 figure is stated in pesos by law
      result_clp: number; // convention-ok: an F22 figure is stated in pesos by law
    } | null;
  };
  rows: TaxReturnRow[];
  /** The income tax determined as filed / as drafted: the IGC (304) plus the Impuesto Adicional (34). */
  tax_filed: number | null;
  tax_draft: number | null;
  /** `tax_draft` less `tax_filed`; null unless both are stated. */
  tax_difference: number | null;
  /** How many codes the draft changes against the filed form. */
  changed_codes: number;
  /** How many rows the «differences» view lists (`flagged`). */
  flagged_codes: number;
  crypto: {
    method: "fifo" | "lifo" | "average";
    fee_policy: "excluded" | "included";
    informed_sales_clp: number | null; // convention-ok: an F22 figure is stated in pesos by law
    sales_clp: number; // convention-ok: an F22 figure is stated in pesos by law
    gain_december_clp: number; // convention-ok: an F22 figure is stated in pesos by law
    provisional: boolean;
    reajuste_to_month: string;
    sales: TaxReturnCryptoSale[];
  };
  dividends: TaxReturnDividend[];
  /** The dividends' gross in pesos, the ones with their broker detail (the rest are pending). */
  dividends_gross_clp: number; // convention-ok: an F22 figure is stated in pesos by law
  /** How many dividends wait for their broker detail. */
  dividends_pending: number;
  missing_dividends: TaxReturnMissingDividend[];
  /**
   * Fund goals that moved money in the year and are known only from their mails: no fund and no
   * cuotas are on file, so the fund-redemption estimate leaves them out until they are declared.
   */
  funds_not_estimated: { account_id: number; name: string; first_day: string }[];
  /**
   * Interest the ledger cannot state while the banks' report (DJ 1890) is not on file, so the
   * estimate leaves it out. `deposit_number` is null for a row of the account that names none.
   */
  bank_interest_not_estimated: {
    reason: "payout" | "renewals" | "unmatched" | "currency" | "unmarked";
    deposit_number: string | null;
    from: string;
    to: string | null;
  }[];
  loss_offset: TaxReturnLossOffset;
  /** Foreign share sales netted among themselves: a loss offsets nothing else. */
  foreign_share_offset: TaxReturnOffsetBalance;
  foreign_shares: {
    default_mode: "usd_31dic" | "clp_ipc";
    provisional: boolean;
    total_clp: { usd_31dic: number; clp_ipc: number }; // convention-ok: an F22 figure is stated in pesos by law
    idpc_clp: number; // convention-ok: an F22 figure is stated in pesos by law
    sales: TaxReturnForeignShareSale[];
  };
  art107: TaxReturnArt107;
  rentals: TaxReturnRentals;
  foreign_income: TaxReturnForeignIncome;
  foreign_fx: TaxReturnForeignFx;
};

/** GET /api/tax-return/us — the local Form 1040 (server: us1040/payload.ts). */
export type UsTaxReturnRowSection = "income" | "subtotal" | "deduction" | "tax" | "credit" | "payment" | "result";

/** Where a 1040 line sits in the list the page draws, in the form's order. */
export type UsTaxReturnRowGroup = "income" | "deductions" | "tax" | "payments" | "result";

/** One 1040 line; whole dollars. `line` is the role (the 2024 form's numbering: «1a», «12», «35a»), `printed_line` the year's number («12e» on the 2025 form). */
export type UsTaxReturnRow = {
  line: string;
  printed_line: string;
  section: UsTaxReturnRowSection;
  group: UsTaxReturnRowGroup;
  /** Null without a filed return; a line the filed return leaves out reads 0. */
  filed: number | null;
  draft: number;
  /** Filed and draft both present and different. */
  changed: boolean;
  /** Draft less filed whenever a filed return states the line (0 when they agree); null without one. */
  difference: number | null;
};

/** A W-2 rebuilt from the year's pay stubs (dollars to the cent). */
export type UsTaxReturnW2 = {
  employer: string;
  ein: string;
  stubs: number;
  box1_wages: number;
  box2_federal_withheld: number;
  box3_social_security_wages: number;
  box4_social_security_tax: number;
  box5_medicare_wages: number;
  box6_medicare_tax: number;
  /** Box 12 code D: pre-tax 401(k). */
  box12_d: number;
  /** Box 12 code AA: Roth 401(k). */
  box12_aa: number;
  /** Box 12 code W: HSA through the cafeteria plan. */
  box12_w: number;
};

export type UsTaxReturnNote =
  | "no_state_return"
  | "open_year"
  | "law_provisional"
  | "residency_undeclared"
  | "dual_status"
  | "dual_status_statement_tax_line_16"
  | "withholding_1042s_line_25c"
  | "qualified_holding_period_not_tested"
  | "wash_sales_not_modelled"
  | "no_step_up_on_residency"
  | "pfic_outside_schedule_d"
  | "treaty_pensions_deferred"
  | "fx_daily_spot"
  | "section_988_not_modelled"
  | "form_2210_not_modelled"
  | "foreign_accounts_month_end"
  | "depreciation_pre_residency_allowable"
  | "depreciation_land_share_assumed"
  | "life_insurance_not_deducted"
  | "passive_loss_suspended"
  | "pfic_mark_to_market"
  | "pfic_part_v_possible"
  | "pfic_capital_loss_term_assumed"
  | "ftc_accrued_yearly_average"
  | "ftc_carryback_not_modelled"
  | "form_8833_treaty_credit"
  | "unico_art107_not_creditable"
  | "no_ftc_against_niit"
  | "foreign_dividend_withholding_not_credited"
  | "options_written_short_term"
  | "covered_call_straddle_not_modelled";

/** How the US treats the person in the year (from the declared tax residency). */
export type UsTaxReturnResidency = { kind: "full" | "dual_status" | "nonresident" | "undeclared"; from: string | null };

/** A schedule or worksheet of the return: its lines as the form numbers them, whole dollars (the worksheet's 15 % / 20 % lines to the cent). */
export type UsTaxReturnScheduleForm = "schedule_1" | "schedule_2" | "schedule_3" | "schedule_b" | "schedule_d" | "qdcg_worksheet" | "form_8960";
export type UsTaxReturnSchedule = { form: UsTaxReturnScheduleForm; lines: { line: string; amount: number }[] };

/** One Schedule B payer row (Part I interest or Part II dividends). */
export type UsTaxReturnPayerRow = { payer: string; items: number; usd: number };

/** One Form 8949 row; whole dollars. */
export type UsTaxReturnForm8949Row = {
  box: string;
  term: "short_term" | "long_term";
  description: string;
  acquired: string;
  sold: string;
  proceeds: number;
  cost: number;
  adjustment_code: string | null;
  adjustment: number;
  gain: number;
  source: string;
};

export type UsTaxReturnDualStatusStatement = {
  /** The residency starting day; the statement covers January 1 through the day before. */
  from: string;
  rows: { date: string; instrument: string; gross_usd: number; rate_pct: number; tax_usd: number; withheld_usd: number }[]; // convention-ok: a Form 1040 figure is stated in dollars by law
  gross_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  /** Whole dollars, added to line 16. */
  tax: number;
  /** Whole dollars, in line 25c. */
  withheld: number;
};

/** Schedule B Part III and the FBAR / Form 8938 flags (month-end values in dollars; the app files neither). */
export type UsTaxReturnForeignAccounts = {
  accounts: { name: string; year_end_usd: number; peak_month_end_usd: number }[]; // convention-ok: a Form 1040 figure is stated in dollars by law
  year_end_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  peak_month_end_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  fbar_required: boolean;
  form8938_required: boolean;
};

/** Schedule E Part I, one rented place (whole dollars): 3 rents, 9 insurance, 11 management fees, 12 mortgage interest, 16 taxes, 17 utilities, 18 depreciation, 19 other, 20 total expenses, 21 income or loss. */
export type UsTaxReturnScheduleEPlace = {
  label: string;
  lines: { line: string; amount: number }[];
  depreciation: {
    /** Land + building basis in dollars (cost at the purchase day's rate, or the lesser of cost and value on a home's conversion). */
    basis_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
    basis_origin: "purchase_cost" | "lesser_of_cost_and_value_at_conversion";
    building_basis_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
    /** The day the 30-year ADS schedule runs from. */
    start_date: string;
    reading: "from_placed_in_service" | "fresh_on_arrival" | "placed_in_window";
    months_in_window: number;
    amount_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  };
};

/** Form 8582 for the rentals (whole dollars). */
export type UsTaxReturnForm8582 = {
  magi_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  allowance_before_phase_out_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  allowance_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  prior_suspended_loss_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  limited_loss_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  allowed_loss_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  suspended_loss_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  prior_loss_absorbed_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  /** Schedule 1 line 5. */
  included_in_income_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
};

/** Form 1116, passive category (dollars; the Chilean taxes also in pesos as the F22 states them). */
export type UsTaxReturnForm1116 = {
  /** Where Chile's taxes come from: the F22 of the same income year (its non-resident part); null when Chile taxed nothing in the US-resident months. */
  chile: { tax_year: number; adicional_clp: number; adicional_source: "filed" | "draft"; unico_art107_clp: number } | null; // convention-ok: Chile's tax as the F22 states it (pesos) and the rate the 1040 translates it at
  rate_clp_per_usd: number; // convention-ok: Chile's tax as the F22 states it (pesos) and the rate the 1040 translates it at
  taxes: { item: "adicional_on_rent" | "unico_on_etf_sale" | "unico_on_fund_redemption" | "unico_on_fund_distribution"; amount_usd: number; creditable: boolean; unverified: boolean; form8833: boolean }[]; // convention-ok: a Form 1040 figure is stated in dollars by law
  foreign_passive_gross_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  foreign_passive_deductions_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  foreign_passive_taxable_income_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  taxable_income_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  us_tax_before_credits_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  limit_fraction: number;
  limit_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  taxes_accrued_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  available_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  /** Schedule 3 line 1, whole dollars. */
  credit_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  carryovers_in: { tax_year: number; amount_usd: number }[]; // convention-ok: a Form 1040 figure is stated in dollars by law
  carryovers_out: { tax_year: number; amount_usd: number }[]; // convention-ok: a Form 1040 figure is stated in dollars by law
  expired_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
};

/** Form 8621 Part IV for one PFIC holding (dollars). */
export type UsTaxReturnForm8621 = {
  label: string;
  start_units: number;
  start_basis_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  basis_before_mark_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  fmv_year_end_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  inclusion_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  deduction_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  disallowed_loss_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  disposals: { date: string; units: number; proceeds_usd: number; basis_usd: number; ordinary_gain_usd: number; ordinary_loss_usd: number; capital_loss_usd: number }[]; // convention-ok: a Form 1040 figure is stated in dollars by law
  /** To Schedule 1 line 8z. */
  ordinary_income_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  /** The sales' part of `ordinary_income_usd`: the disposals' ordinary gains less their ordinary losses. */
  disposals_ordinary_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  capital_loss_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  end_units: number;
  end_basis_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  unreversed_inclusions_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  part_v_possible: boolean;
};

export type UsTaxReturnResponse = {
  jurisdiction: "us";
  /** The calendar tax year. */
  tax_year: number;
  /** False for a nonresident year with US pay stubs: a Form 1040-NR filer, not drafted (rows empty). */
  drafted: boolean;
  not_drafted_reason: "nonresident_alien" | null;
  residency: UsTaxReturnResidency;
  /** The window whose worldwide income the return declares; null when not drafted. */
  resident_window: { from: string; through: string } | null;
  /** The year has not ended: the stubs to date. */
  provisional: boolean;
  /** Whose law the draft applied: the tax year, or the latest listed year for an open year. */
  law_year: number;
  filing_status: "single" | "married_jointly";
  stubs: number;
  notes: UsTaxReturnNote[];
  missing_dividends: TaxReturnMissingDividend[];
  w2s: UsTaxReturnW2[];
  /** Social Security and Medicare withheld (W-2 boxes 4 and 6): reported, not part of the 1040's tax. */
  fica: { social_security: number; medicare: number; total: number; additional_medicare_tax: number };
  rows: UsTaxReturnRow[];
  /** The schedules and worksheets behind the lines (empty when not drafted). */
  schedules: UsTaxReturnSchedule[];
  /** `lines`: how many payer rows the two parts list together. */
  schedule_b: { interest: UsTaxReturnPayerRow[]; dividends: UsTaxReturnPayerRow[]; qualified_dividends: number; lines: number } | null;
  form_8949: UsTaxReturnForm8949Row[];
  /** Capital loss carried in from last year and out to next year (positive losses). */
  capital_loss_carryover: { in: { short_term: number; long_term: number }; out: { short_term: number; long_term: number } } | null;
  dual_status_statement: UsTaxReturnDualStatusStatement | null;
  foreign_accounts: UsTaxReturnForeignAccounts | null;
  /** Tax another country withheld on dividends, dollars (shown, not credited). */
  foreign_tax_withheld_usd: number; // convention-ok: a Form 1040 figure is stated in dollars by law
  /** Schedule E per rented place, and its net before the passive limit; null when there is none. */
  schedule_e: { places: UsTaxReturnScheduleEPlace[]; net_usd: number } | null; // convention-ok: a Form 1040 figure is stated in dollars by law
  form_8582: UsTaxReturnForm8582 | null;
  form_1116: UsTaxReturnForm1116 | null;
  form_8621: UsTaxReturnForm8621[];
  /** Line 24 (total tax) as filed / as drafted. */
  tax_filed: number | null;
  tax_draft: number;
  /** `tax_draft` less `tax_filed`; null without a filed return. */
  tax_difference: number | null;
  /** How many lines the draft changes against the filed return. */
  changed_lines: number;
  /** Line 35a / line 37 of the draft. */
  refund_draft: number;
  owed_draft: number;
  filed: { filed_on: string; filing_status: "single" | "married_jointly"; source_file: string } | null;
  /** How the filed return was settled: its refund or payment against the linked movements. */
  settlement: {
    expected: { kind: "refund" | "payment"; amount: number } | null;
    links: {
      kind: "refund" | "payment";
      account_id: number;
      account_name: string;
      movement_id: number;
      occurred_on: string;
      amount: number;
      description: string;
    }[];
    settled: number;
    difference: number | null;
  } | null;
};

/**
 * GET /api/tax/us-estate-exposure — what a US estate tax would reach if the person died today, as a
 * nonresident not a US citizen (server: usEstateExposure.ts, law usEstateTaxLaw.ts). Dollars, the
 * statute's currency, in every display unit.
 */
export type UsEstateExposureClass = "counted" | "ambiguous" | "excluded";

/** Why a row is in its class; the client words it. */
export type UsEstateExposureReason =
  /** Stock (or a fund's shares) of a US issuer: US-situs, §2104(a). */
  | "us_issuer"
  /** A money-market fund: US shares, but a deposit-like holding; shown apart. */
  | "money_market_fund"
  /** A long option contract on a US-listed stock: its situs is unsettled. */
  | "option_contract"
  /** Dollars held at a broker: a sweep into US shares or a deposit, depending on the broker. */
  | "broker_cash"
  /** Dollars in an account with no stated bank or broker behind it. */
  | "cash_holder_unknown"
  /** Stock of a foreign issuer: the ISIN names another country. */
  | "foreign_issuer"
  /** A depositary receipt or other line with a US ISIN whose issuer is foreign, by the SEC's facts (or a hand correction). */
  | "foreign_issuer_us_isin"
  /** A US bank deposit not effectively connected with a US business: not US-situs, §2105(b)(1). */
  | "us_bank_deposit"
  /** Dollars at a bank outside the US. */
  | "foreign_bank_deposit"
  /** A written (short) option: a liability, not an asset of the estate. */
  | "short_option";

export type UsEstateExposureRow = {
  account_id: number;
  account_name: string;
  /** The instrument's display symbol, the option's OCC symbol, or null for cash. */
  symbol: string | null;
  isin: string | null;
  class: UsEstateExposureClass;
  reason: UsEstateExposureReason;
  /** For `foreign_issuer_us_isin`: the issuer's country as the SEC (or the correction) names it; else null. */
  issuer_country: string | null;
  /** Today's value in dollars (a short option's is negative). */
  value: number;
};

export type UsEstateExposureTotals = {
  counted: number;
  ambiguous: number;
  /** counted + ambiguous: what the estate would hold if every uncertain line is US-situs. */
  counted_with_ambiguous: number;
  excluded: number;
  /** The estimated tax on the counted value: §2001(c) less the US$13,000 credit, never below 0. */
  tax_counted: number;
  /** The same on the counted and ambiguous values together. */
  tax_with_ambiguous: number;
  /** counted ÷ the filing threshold, and (counted + ambiguous) ÷ it; not capped. */
  threshold_share_counted: number;
  threshold_share_with_ambiguous: number;
  over_threshold_counted: boolean;
  over_threshold_with_ambiguous: boolean;
  /** Rows per class, for the headings. */
  counts: Record<UsEstateExposureClass, number>;
};

export type UsEstateExposureResidency = {
  /** `meter`: the estate is measured as a nonresident's; `us_domicile`: a US residency period is open today. */
  mode: "meter" | "us_domicile";
  jurisdiction: "cl" | "us";
  /** False when no residency period is declared (Chile is assumed). */
  declared: boolean;
  /** The first day of the period covering today, when one does. */
  since: string | null;
};

export type UsEstateExposureResponse = {
  as_of_date: string;
  currency: "usd";
  residency: UsEstateExposureResidency;
  filing_threshold: number;
  unified_credit: number;
  /** Null in `us_domicile` mode: the meter is not the rule there. */
  totals: UsEstateExposureTotals | null;
  /** Counted, then ambiguous, then excluded; each by value, largest first. Empty in `us_domicile` mode. */
  rows: UsEstateExposureRow[];
};

/** Why the DJ 1929 cannot be built until the owner sets a fact (`dj1929/build.ts`). */
export type Dj1929ProblemCode =
  | "isin_missing"
  | "name_missing"
  | "issuer_missing"
  | "dividend_detail_pending"
  | "dividend_instrument_missing"
  | "interest_payer_missing";

/** `tickers`: the securities the problem names; for `interest_payer_missing`, the payer keys (`broker:<slug>`, `bank:<issuer>`). */
export type Dj1929Problem = { code: Dj1929ProblemCode; tickers: string[] };

/** One security held during the year: «13.- Ganancias de capital». */
export type Dj1929AssetRow = {
  operation: 13;
  ticker: string;
  name: string;
  /** The CUSIP of the security's US ISIN. */
  tax_id: string;
  country: string;
  account_ids: number[];
  /** Units held on `valued_on` (0 when sold out during the year). */
  units: number;
  /** The close the value used (null: nothing held). */
  price_usd: number | null; // convention-ok: the broker's own dollars, stated beside the 1929's pesos
  price_date: string | null;
  value_usd: number; // convention-ok: the broker's own dollars, stated beside the 1929's pesos
  value_dec31_clp: number; // convention-ok: a DJ 1929 figure is stated in pesos by law
  gains_clp: number; // convention-ok: a DJ 1929 figure is stated in pesos by law
  losses_clp: number; // convention-ok: a DJ 1929 figure is stated in pesos by law
};

/** One security that paid: «10.- Dividendos». */
export type Dj1929DividendRow = {
  operation: 10;
  ticker: string;
  name: string;
  tax_id: string;
  country: string;
  domicile: string;
  city: string;
  gross_usd: number; // convention-ok: the broker's own dollars, stated beside the 1929's pesos
  withholding_usd: number; // convention-ok: the broker's own dollars, stated beside the 1929's pesos
  dividends_clp: number; // convention-ok: a DJ 1929 figure is stated in pesos by law
  tax_paid_clp: number; // convention-ok: a DJ 1929 figure is stated in pesos by law
};

/** One payer of interest on deposits abroad: «11.- Intereses» (docs/dj1929-plan.md question 3). */
export type Dj1929InterestRow = {
  operation: 11;
  /** Who stands behind the accounts (`broker:<slug>`, `bank:<issuer>`). */
  payer_key: string;
  /** The paying entity (`dj1929_interest_payers`). */
  name: string;
  /** Its tax id; null when it has none on file (the SII asks it only «que tuviera»). */
  tax_id: string | null;
  country: string;
  account_ids: number[];
  interest_usd: number; // convention-ok: the payer's own dollars, stated beside the 1929's pesos
  interest_clp: number; // convention-ok: a DJ 1929 figure is stated in pesos by law
};

/** One figure of a broker's file beside the app's at that broker (pesos by law). */
export type Dj1929BrokerField = {
  field: "value_dec31" | "gains" | "losses" | "dividends" | "tax_paid" | "interest";
  /** The app's figure at its own basis (the F22's observado, the valuation day's close). */
  app: number | null;
  /** The app's figure at the basis the broker used (`rate`, `price_date`): what is compared. */
  app_at_broker_basis: number | null;
  /** The broker's printed figure. */
  informed: number | null;
  differs: boolean;
};

export type Dj1929BrokerRow = {
  operation: 13 | 10 | 11;
  /** Null for an interest row whose payer has no tax id on either side. */
  tax_id: string | null;
  name: string;
  /** The app's ticker; null for a row only the file lists. */
  ticker: string | null;
  /** `app`: the app has it at this broker and the file does not; `file`: the reverse. */
  only: "app" | "file" | null;
  fields: Dj1929BrokerField[];
};

/** A broker's stored DJ 1929 file held to the app's rows at that broker (docs/dj1929-plan.md phase 5). */
export type Dj1929BrokerComparison = {
  broker: string;
  file_name: string;
  received_at: string;
  /** `not_compared`: the app's 1929 is not built for the year (blocked, provisional). */
  status: "agrees" | "differs" | "not_compared";
  /** The observado the broker converted at, when it is not the F22's. */
  rate: { date: string; clp: number } | null; // convention-ok: a DJ 1929 rate is pesos per dollar by law
  /** The close day the broker priced at, when it is not the app's. */
  price_date: string | null;
  rows: Dj1929BrokerRow[];
};

export type Dj1929Payload = {
  tax_year: number;
  income_year: number;
  /** The year's closing observado is not published yet: the latest one is used, and no file is offered. */
  provisional: boolean;
  /** `blocked`: a fact the owner sets is missing (`problems`); no rows until it is. */
  status: "built" | "blocked" | "not_required" | "not_built";
  reason: "nonresident" | "departure_year" | null;
  problems: Dj1929Problem[];
  /** The day the holdings are valued (31 December, or today in an open year). */
  valued_on: string | null;
  /** The F22's year-end observado, every peso figure's rate. */
  year_end_observado: number;
  /** Asset rows (13) first, then dividend rows (10), each by ticker, then interest rows (11) by payer key. */
  rows: (Dj1929AssetRow | Dj1929DividendRow | Dj1929InterestRow)[];
  totals: { value_dec31_clp: number; gains_clp: number; losses_clp: number; dividends_clp: number; tax_paid_clp: number; interest_clp: number } | null; // convention-ok: a DJ 1929 figure is stated in pesos by law

  /** Each broker file stored for the year, compared with the app's rows at that broker. */
  brokers: Dj1929BrokerComparison[];
};
