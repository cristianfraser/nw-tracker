/**
 * The people the synthetic databases are generated for: one life each, told through the documents
 * a real person receives. Every number here is hand-tuned — no personal data. Amounts are CLP
 * unless named `Usd`; "real" CLP amounts are in pesos of the person's `realBaseMonth` and are
 * indexed by the UF (≈ IPC) when spent.
 *
 * - `DEMO_PERSON`: the hosted demo (2016 → today; docs/history/demo-generator-plan.md).
 * - `testPerson(today)`: the Vitest database — the same engine on a short life ending today
 *   (about twenty months), so the suite stays fast.
 */

import { addCalendarMonths } from "nw-tracker-contracts";

/** `YYYY-MM`. */
export type Month = string;
/** `YYYY-MM-DD`. */
export type Ymd = string;


export type ContractJob = {
  kind: "contract";
  id: string;
  employer: string;
  employerRut: string;
  /** Short name the bank prints on the salary credit. */
  bankName: string;
  from: Month;
  /** Last month worked (inclusive). */
  to: Month;
  /** Gross base salary at `from`. */
  baseClp: number;
  /** Raise applied every `raiseMonth` after the first year (fraction). */
  yearlyRaise: number;
  raiseMonth: number;
  mealClp: number;
  transportClp: number;
  /** A yearly bonus of one base salary paid in this calendar month (null: none). */
  bonusMonth: number | null;
  /** Aguinaldo paid in September and December. */
  aguinaldoClp: number;
  /** Monthly broker deposit (DCA) while this job lasts. */
  dcaClp: number;
};

export type ContractorJob = {
  kind: "contractor";
  id: string;
  employer: string;
  /** The payment platform the wire comes from. */
  platform: string;
  from: Month;
  to: Month | null;
  monthlyUsd: number;
  transferFeeUsd: number;
  /** Monthly broker deposit (DCA, in dollars) while this job lasts. */
  dcaUsd: number;
};

export type Internship = {
  id: string;
  employer: string;
  employerRut: string;
  months: Month[];
  grossClp: number;
};

const INTERNSHIPS: Internship[] = [
  { id: "intern1", employer: "LABORATORIO DATOS SPA", employerRut: "76.123.456-7", months: ["2017-01", "2017-02"], grossClp: 550_000 },
  { id: "intern2", employer: "CODIGO SUR LTDA", employerRut: "77.234.567-8", months: ["2018-01", "2018-02"], grossClp: 650_000 },
];

const CONTRACT_JOBS: ContractJob[] = [
  {
    kind: "contract",
    id: "job1",
    employer: "Consultora Andes SpA",
    employerRut: "76.345.678-9",
    bankName: "CONSULTORA ANDES SPA",
    from: "2018-04",
    to: "2020-06",
    baseClp: 1_150_000,
    yearlyRaise: 0.06,
    raiseMonth: 4,
    mealClp: 50_000,
    transportClp: 40_000,
    bonusMonth: null,
    aguinaldoClp: 60_000,
    dcaClp: 100_000,
  },
  {
    kind: "contract",
    id: "job2",
    employer: "Fintech Austral SpA",
    employerRut: "76.456.789-0",
    bankName: "FINTECH AUSTRAL SPA",
    from: "2020-08",
    to: "2022-09",
    baseClp: 2_550_000,
    yearlyRaise: 0.07,
    raiseMonth: 8,
    mealClp: 60_000,
    transportClp: 40_000,
    bonusMonth: 3,
    aguinaldoClp: 80_000,
    dcaClp: 250_000,
  },
];

const CONTRACTOR_JOBS: ContractorJob[] = [
  // Eighteen months as a contractor, then the same company brings him to the US (`US_JOBS`).
  { kind: "contractor", id: "job3", employer: "Northwind Labs Inc.", platform: "DEEL", from: "2022-10", to: "2024-03", monthlyUsd: 6_000, transferFeeUsd: 15, dcaUsd: 1_500 },
];

/**
 * A US W-2 job: a yearly salary paid every other Friday, federal withholding by Pub. 15-T's
 * percentage method for the W-4 posture, FICA, a pre-tax 401(k) with the employer's match, a
 * medical, dental/vision and HSA deduction per pay period (pre-tax, cafeteria plan). Dollars.
 */
export type UsW2Job = {
  kind: "us_w2";
  id: string;
  employer: string;
  /** The employer's EIN as the stub prints it (fictional: the 89 prefix is never issued). */
  ein: string;
  /** What the bank prints on the payroll credit. */
  bankName: string;
  from: Month;
  to: Month | null;
  /** The first pay date (a Friday); then every 14 days. */
  firstPayDate: Ymd;
  annualSalaryUsd: number;
  /** The yearly review: a raise every `raiseMonth` once the first year is done (fraction of the salary). */
  yearlyRaise: number;
  raiseMonth: number;
  /** Dollars a review adds on top of the fraction, by the review's year (a market adjustment); later raises compound on them. */
  raiseExtraUsd?: Readonly<Record<number, number>>;
  /**
   * A yearly bonus (a fraction of the salary) paid with the first check of `month`, from the second
   * year; `fractionByYear` names the payout years paid at another fraction.
   */
  bonus: { month: number; fraction: number; fractionByYear?: Readonly<Record<number, number>> } | null;
  payFrequency: "biweekly";
  /** Pre-tax 401(k) deferral on every check (fraction of gross). */
  retirement401kRate: number;
  /** The employer matches dollar for dollar up to this fraction of gross. */
  employerMatchRate: number;
  /** Per pay period, pre-tax. */
  medicalUsd: number;
  dentalVisionUsd: number;
  hsaUsd: number;
  w4FilingStatus: "single";
};

const US_JOBS: UsW2Job[] = [
  {
    kind: "us_w2",
    id: "job4",
    employer: "Northwind Labs Inc.",
    ein: "89-4417203",
    bankName: "NORTHWIND LABS INC PAYROLL",
    from: "2024-04",
    to: null,
    firstPayDate: "2024-04-19",
    annualSalaryUsd: 150_000,
    yearlyRaise: 0.04,
    raiseMonth: 4,
    // The 2025 review brings a US$10k market adjustment on top of the 4 % and the 2026 bonus is paid
    // at 12 %: without them the car, the Roth, the Chilean April F22 and the wires to Chile took the
    // whole US surplus and IBKR received ~US$2k in two and a half years abroad (2026-11-10).
    raiseExtraUsd: { 2025: 10_000 },
    bonus: { month: 3, fraction: 0.08, fractionByYear: { 2026: 0.12 } },
    payFrequency: "biweekly",
    retirement401kRate: 0.06,
    employerMatchRate: 0.04,
    medicalUsd: 112,
    dentalVisionUsd: 14,
    hsaUsd: 60,
    w4FilingStatus: "single",
  },
];

/** Months of trailing expenses an account group keeps: below `low` it is topped up to `target`, above `high` trimmed to it. */
export type CashBand = { low: number; target: number; high: number; trailingMonths: number };
/**
 * Checking keeps one to two months of spending; the cushion — three to six months plus the known
 * needs of the coming months — sits in the savings vehicles (`Person.savings`). A person with no
 * savings vehicle keeps the savings band on checking itself: one rule, the band an account group keeps.
 */
export const CHECKING_BAND: CashBand = { low: 1, target: 1.5, high: 2, trailingMonths: 6 };
export const SAVINGS_BAND: CashBand = { low: 3, target: 4.5, high: 6, trailingMonths: 6 };

/**
 * Where the cash cushion lives: in Chile a money-market fondo mutuo (cuotas, from `from`), in the
 * US a high-yield savings account at the US bank (dollars, from the move). Null: the cushion stays
 * on checking.
 */
export type SavingsVehicles = {
  clp: { fundName: string; from: Month } | null;
  usd: { bankLabel: string } | null;
};

/**
 * Life in the US (Austin, Texas), in dollars: the US checking account the salary lands in, the
 * rent, a car bought in cash, a Roth IRA in SPY and what goes home to Chile every month. What he
 * spends living there is Austin's row of the cost-of-living table (`costOfLiving.ts`) × his
 * lifestyle multiplier: groceries, the rent, the utilities and the wires by debit, the rest on the
 * US card once it opens.
 */
export type UsLife = {
  /** He moves this month: the Chilean lifestyle stops, the US one starts. */
  moveMonth: Month;
  bank: { name: string; number: string; branch: string };
  /** Dollars the Chilean broker sends to the US account before the move (selling SPY as needed). */
  seed: { date: Ymd; usd: number };
  rent: { landlord: string; usd: number; fromMonth: Month; yearlyIncrease: number };
  car: { date: Ymd; merchant: string; usd: number } | null;
  /** A Roth IRA contribution each `month` from `fromYear`, bought straight into SPY. */
  roth: { fromYear: number; month: number; usd: number } | null;
  /** The US checking balance kept: months of US spending (the checking band; the cushion sits in savings). */
  cashBand: CashBand;
  /** The bank's fee on each wire to Chile. */
  wireFeeUsd: number;
  /** A flight home every December. */
  decemberTripUsd: number;
  /**
   * Purchases in cuotas on the US card (its issuer's plan product, `CC_ISSUERS` `lonestar`): the
   * principal in dollars, the count and the issuer's fixed monthly rate (0: no interest).
   */
  usCardPlans: CardPlanAbroad[];
  /**
   * Purchases on the US card he partly returned: the store's credit lands on a later day and
   * prints no reference to its purchase, so the generator links the two as the user would
   * (`card_refund_links`).
   */
  usCardReturns: UsCardReturn[];
  /**
   * A purchase the bank voided before billing it (null: none): listed in the open cycle a few days
   * before `today`, dropped from «por facturar» today and marked «Anulada por el banco»
   * (`cc_annulled_purchases`, basis `manual`). It never reaches the story's money.
   */
  usCardAnnulment: { merchant: string; category: string; usd: number } | null;
  /** The euro card and what he spends on it (null: none). */
  europe: EuropeChapter | null;
};

/** A one-shot purchase on the US card and the store's partial refund of it. */
export type UsCardReturn = { date: Ymd; merchant: string; category: string; usd: number; refund: { date: Ymd; usd: number } };

/** A purchase in cuotas on a card of the US chapter, in the card's currency. */
export type CardPlanAbroad = { date: Ymd; merchant: string; category: string; amount: number; cuotas: number; monthlyRatePct: number };

/**
 * The euro card (`CC_ISSUERS` `euronova`, a European travel card): opened for five weeks of remote
 * work from Lisbon in the summer of 2025 and kept for what he pays in euros since — a Portuguese
 * course billed monthly, a week in Italy in September 2026 and the purchases he spread in cuotas.
 * It bills in euros only; its statement is paid in full on the due day from US checking (the bank
 * buys the euros, `EURONOVA AUTOPAY`).
 */
export type EuropeChapter = {
  /** The card (`CardDef.key`), one of `Person.cards`. */
  card: CardDef["key"];
  /** The Portuguese course, billed monthly from `from`. */
  subscription: { merchant: string; category: string; eur: number; day: number; from: Month };
  /** Stays abroad: every day in [from, to] a few charges drawn from `merchants` (a ticket in euros each). */
  stays: { from: Ymd; to: Ymd; merchants: { name: string; category: string; ticket: number; perDay: number }[] }[];
  /** One-off charges (flights, a rental): in euros. */
  oneOffs: { date: Ymd; merchant: string; category: string; eur: number }[];
  /** Purchases in cuotas (in euros). */
  plans: CardPlanAbroad[];
  /** What the US bank charges over the day's EUR/USD mid on each payment (a share: 0,01 = 1 %). */
  autopayMarkup: number;
};

const EUROPE: EuropeChapter = {
  card: "eu",
  subscription: { merchant: "LINGOTUTOR PORTUGUES", category: "subscriptions", eur: 14.9, day: 12, from: "2025-06" },
  stays: [
    {
      from: "2025-06-09",
      to: "2025-07-13",
      merchants: [
        { name: "PINGO DOCE LISBOA", category: "supermarket", ticket: 24, perDay: 0.5 },
        { name: "PASTELARIA VERSAILLES LISBOA", category: "food", ticket: 9, perDay: 0.4 },
        { name: "TIME OUT MARKET LISBOA", category: "food", ticket: 31, perDay: 0.25 },
        { name: "CARRIS METRO LISBOA", category: "transportation", ticket: 7.5, perDay: 0.3 },
        { name: "BOLT.EU LISBOA", category: "transportation", ticket: 8.4, perDay: 0.2 },
        { name: "SECOND HOME COWORK LISBOA", category: "others", ticket: 25, perDay: 0.3 },
      ],
    },
    {
      from: "2026-09-12",
      to: "2026-09-19",
      merchants: [
        { name: "CONAD FIRENZE", category: "supermarket", ticket: 19, perDay: 0.5 },
        { name: "TRATTORIA MARIO FIRENZE", category: "food", ticket: 42, perDay: 0.7 },
        { name: "GALLERIA DEGLI UFFIZI", category: "fun", ticket: 25, perDay: 0.2 },
        { name: "TRENITALIA", category: "transportation", ticket: 29, perDay: 0.3 },
      ],
    },
  ],
  oneOffs: [
    { date: "2025-06-05", merchant: "AIRBNB * LISBOA", category: "fun", eur: 2_480 },
    { date: "2026-08-21", merchant: "HOTEL BRUNELLESCHI FIRENZE", category: "fun", eur: 1_165.6 },
  ],
  plans: [
    // The flight to Lisbon: six cuotas, no interest (paid off by December 2025).
    { date: "2025-05-20", merchant: "TAP AIR PORTUGAL", category: "fun", amount: 1_186.4, cuotas: 6, monthlyRatePct: 0 },
    // A camera bought there: ten cuotas at 0,99 % a month (paid off in April 2026).
    { date: "2025-06-18", merchant: "FNAC CHIADO LISBOA", category: "others", amount: 1_349.9, cuotas: 10, monthlyRatePct: 0.99 },
    // The flights to Italy: twelve cuotas, no interest (billing until the next autumn).
    { date: "2026-08-29", merchant: "ITA AIRWAYS", category: "fun", amount: 1_074.45, cuotas: 12, monthlyRatePct: 0 },
  ],
  autopayMarkup: 0.01,
};

const US_LIFE: UsLife = {
  moveMonth: "2024-04",
  bank: { name: "DEMO BANK TEXAS", number: "4021987653", branch: "Austin" },
  seed: { date: "2024-03-27", usd: 8_000 },
  rent: { landlord: "LAKESHORE APARTMENTS", usd: 1_750, fromMonth: "2024-04", yearlyIncrease: 0.035 },
  car: { date: "2025-03-14", merchant: "HILL COUNTRY AUTO SALES", usd: 16_500 },
  roth: { fromYear: 2025, month: 10, usd: 7_000 },
  cashBand: CHECKING_BAND,
  wireFeeUsd: 25,
  decemberTripUsd: 1_350,
  usCardPlans: [
    // A television over the first holidays in Austin: six cuotas, no interest (paid off in June 2025).
    { date: "2024-11-29", merchant: "BEST BUY 00512 AUSTIN", category: "others", amount: 1_299.99, cuotas: 6, monthlyRatePct: 0 },
    // A mattress: three cuotas, no interest.
    { date: "2025-03-08", merchant: "MATTRESS FIRM AUSTIN", category: "others", amount: 899.99, cuotas: 3, monthlyRatePct: 0 },
    // A work laptop: twelve cuotas at 1,25 % a month (billing until March 2027).
    { date: "2026-02-20", merchant: "DELL TECHNOLOGIES", category: "others", amount: 2_149, cuotas: 12, monthlyRatePct: 1.25 },
    // Camping gear for the winter: six cuotas, no interest; bought in the November cycle, cuota 1 bills in December.
    { date: "2026-11-07", merchant: "REI AUSTIN", category: "hobbies", amount: 1_349, cuotas: 6, monthlyRatePct: 0 },
  ],
  // A desk and two chairs; one chair went back, refunded twelve days later (the next cycle).
  usCardReturns: [
    { date: "2026-09-12", merchant: "CRATE AND BARREL AUSTIN", category: "others", usd: 418.37, refund: { date: "2026-09-24", usd: 129.99 } },
  ],
  // Concert tickets the seller cancelled before the bank billed them.
  usCardAnnulment: { merchant: "TICKETMASTER AUSTIN", category: "fun", usd: 186.5 },
  europe: EUROPE,
};

/** Dad's monthly allowance while studying (to the cuenta vista). */
const ALLOWANCE = { from: "2016-02" as Month, to: "2019-03" as Month, clp: 250_000 };

/** Where he lives: parents, a first apartment (from the second job), an expensive one, his own (`house` = its key). */
export type Housing =
  | { kind: "parents"; from: Month; to: Month; aporteClp: number }
  | { kind: "rent"; id: string; from: Month; to: Month; rentClp: number; gcClp: number; landlord: string }
  | { kind: "own"; from: Month; house: string };

const HOUSING: Housing[] = [
  { kind: "parents", from: "2016-02", to: "2020-07", aporteClp: 80_000 },
  { kind: "rent", id: "apt1", from: "2020-08", to: "2023-01", rentClp: 550_000, gcClp: 75_000, landlord: "MARIA GONZALEZ" },
  { kind: "rent", id: "apt2", from: "2023-02", to: "2024-02", rentClp: 820_000, gcClp: 130_000, landlord: "INMOBILIARIA VISTA ALTA" },
  { kind: "own", from: "2024-03", house: "vitacura" },
];

/** A mortgage lender as the card statement prints the cuota it charges (fictional names). */
export type Lender = {
  /** The card line of every cuota. */
  merchant: string;
  /** Its `lender_pattern` role: the words the app recognizes the lender by. */
  pattern: string;
  /** What checking prints on a prepago by transfer. */
  prepagoDescription: string;
  /** The insurance the cuota carries every month (pesos). */
  incendioClp: number;
  desgravamenClp: number;
};

/**
 * Renting a property out through an agency: the agency collects the tenant's rent and forwards it
 * whole on `creditDay`, then charges its commission (`feeRate` of the rent) the same day. The rent
 * is re-indexed by the UF at each lease anniversary, and the anniversary month of every later year
 * is a vacancy (the tenant changes: no rent, no commission).
 */
export type RentalPlan = {
  /** The first month a rent is credited. */
  from: Month;
  /** The rent at `from` (nominal pesos). */
  rentClp: number;
  creditDay: number;
  agency: string;
  feeRate: number;
};

export type House = {
  /** The property's key (`propertyAccountImportKey`, the real-estate place's slug). */
  key: string;
  label: string;
  month: Month;
  valueUf: number;
  pieUf: number;
  gastosOperacionalesUf: number;
  termMonths: number;
  monthlyRate: number;
  /** The day of the month the cuota is due from. */
  cuotaDay: number;
  /** The lender's agreed cuota alone, or a minimum he pays above. */
  payment: { type: "fixed" | "variable" };
  /** Months of the term that pay nothing, their interest added to the debt; the lender numbers them, so the first cuota is one more. */
  graceMonths: number;
  /** Paid above the minimum dividendo every month (amortización extraordinaria), UF. */
  monthlyExtraUf: number;
  /** Partial prepayments (prepagos), paid by transfer from checking. */
  prepayments: { date: Ymd; uf: number }[];
  gcClp: number;
  contribucionesMonths: number[];
  contribucionesClp: number;
  /** What checking prints on the building's gastos comunes and the property's contribuciones. */
  gcDescription: string;
  contribucionesDescription: string;
  /** What checking prints on the pie (the seller). */
  pieDescription: string;
  dadGift: { date: Ymd; clp: number } | null;
  pieDate: Ymd;
  gastosDate: Ymd;
  monthlyAppreciation: number;
  /** From this month investing pauses: the cash is the pie. */
  holdFromMonth: Month;
  /**
   * The broker pays its part: on `date` dollars come home to the dollar account (pesos the next
   * day) — `free`: every free dollar at the broker (a sale planned in `PLAYS`); `shortfall`: SPY sold
   * for what checking lacks for the pie, the costs and the months' known needs.
   */
  brokerFunding: { date: Ymd; mode: "free" | "shortfall" };
  lender: Lender;
  rental: RentalPlan | null;
  /** A «vivienda económica» (DFL N° 2): its rent exempt, its contribuciones halved for years. */
  dfl2: { builtM2: number; receptionYear: number } | null;
};

/** The agency both rentals go through (fictional). */
const AGENCY = "PROPIEDADES ANDINAS LTDA";

/**
 * A first rental, bought as an investment while living with his parents: a ~55 m² DFL-2 apartment
 * in Santiago Centro, 20 % pie from the first job's savings (the SPY he had bought them into is
 * sold for the rest), a 25-year mortgage, rented through an agency from the first month.
 */
const CENTRO: House = {
  key: "centro",
  label: "Centro",
  month: "2020-03",
  valueUf: 1_800,
  pieUf: 360,
  gastosOperacionalesUf: 45,
  termMonths: 300,
  /** ≈ 2,5 %/yr. */
  monthlyRate: 0.00206,
  cuotaDay: 11,
  payment: { type: "fixed" },
  graceMonths: 0,
  monthlyExtraUf: 0,
  prepayments: [],
  gcClp: 32_000,
  contribucionesMonths: [4, 6, 9, 11],
  contribucionesClp: 16_000,
  gcDescription: "PAGO GASTOS COMUNES EDIFICIO SAN DIEGO",
  contribucionesDescription: "TGR CONTRIBUCIONES ROL 00521-044",
  pieDescription: "TRANSF A INMOBILIARIA SAN DIEGO",
  dadGift: null,
  pieDate: "2020-03-05",
  gastosDate: "2020-03-09",
  monthlyAppreciation: 0.0009,
  holdFromMonth: "2019-05",
  brokerFunding: { date: "2020-02-19", mode: "shortfall" },
  lender: {
    merchant: "HIPOTECARIA PACIFICO DIVIDENDO",
    pattern: "HIPOTECARIA PACIFICO",
    prepagoDescription: "TRANSF A HIPOTECARIA PACIFICO PREPAGO",
    incendioClp: 6_000,
    desgravamenClp: 2_100,
  },
  rental: { from: "2020-04", rentClp: 380_000, creditDay: 6, agency: AGENCY, feeRate: 0.07 },
  dfl2: { builtM2: 55, receptionYear: 2016 },
};

/** His own apartment: dad's gift + an NVDA (and some SPY) sale pay the pie; rented out once he lives in the US. */
const VITACURA: House = {
  key: "vitacura",
  label: "Vitacura",
  month: "2024-03",
  valueUf: 5_500,
  pieUf: 1_100,
  gastosOperacionalesUf: 160,
  termMonths: 300,
  /** Monthly rate of the UF credit (≈ 4,4 %/yr). */
  monthlyRate: 0.0036,
  cuotaDay: 11,
  payment: { type: "variable" },
  graceMonths: 2,
  /** Enough above the minimum that the balance falls faster than the UF rises. */
  monthlyExtraUf: 12,
  prepayments: [
    { date: "2025-07-22", uf: 90 },
    { date: "2026-05-20", uf: 70 },
  ],
  gcClp: 150_000,
  /** Contribuciones paid in these months (real CLP). */
  contribucionesMonths: [4, 6, 9, 11],
  contribucionesClp: 70_000,
  gcDescription: "PAGO GASTOS COMUNES EDIFICIO LOS ALAMOS",
  contribucionesDescription: "TGR CONTRIBUCIONES ROL 03177-210",
  pieDescription: "TRANSF A INMOBILIARIA LOS ALAMOS",
  dadGift: { date: "2024-02-26", clp: 25_000_000 },
  pieDate: "2024-03-06",
  gastosDate: "2024-03-08",
  /** Property value growth per month (UF terms). */
  monthlyAppreciation: 0.0012,
  holdFromMonth: "2023-11",
  brokerFunding: { date: "2024-02-19", mode: "free" },
  lender: {
    merchant: "MUTUARIA ANDES HIPOTECARIO",
    pattern: "MUTUARIA",
    prepagoDescription: "TRANSF A MUTUARIA ANDES PREPAGO",
    incendioClp: 18_000,
    desgravamenClp: 4_500,
  },
  rental: { from: "2024-06", rentClp: 1_150_000, creditDay: 8, agency: AGENCY, feeRate: 0.07 },
  dfl2: null,
};

export type Car = { id: string; from: Month; to: Month | null; priceClp: number; tradeInClp: number; permisoClp: number; insuranceClp: number };

const CARS: Car[] = [
  // Bought once the first rental is paid for, with the second job.
  { id: "car1", from: "2020-11", to: "2022-12", priceClp: 6_500_000, tradeInClp: 0, permisoClp: 140_000, insuranceClp: 0 },
  // Left with his parents when he moves to the US (no sale: no money changes hands).
  { id: "car2", from: "2023-01", to: "2024-03", priceClp: 17_000_000, tradeInClp: 4_200_000, permisoClp: 360_000, insuranceClp: 38_000 },
];

/** One-off purchases: trips, tech, furniture. `cuotas` > 1 bills as an installment plan. */
export type OneOff = {
  month: Month;
  day: number;
  label: string;
  category: string;
  /** CLP portion on the card (null: none). */
  clp: number | null;
  cuotas?: number;
  /** USD portion on the card's dollar side (travel abroad, online purchases). */
  usd?: number;
  card?: "main" | "second";
};

const ONE_OFFS: OneOff[] = [
  { month: "2018-06", day: 9, label: "MAC STORE PARQUE ARAUCO", category: "others", clp: 1_250_000, cuotas: 12 },
  { month: "2019-08", day: 14, label: "ENTEL TIENDA IPHONE", category: "others", clp: 900_000, cuotas: 12 },
  { month: "2019-09", day: 3, label: "LATAM AIRLINES", category: "fun", clp: 480_000, cuotas: 6 },
  { month: "2019-09", day: 20, label: "HOTEL CUSCO PLAZA", category: "fun", clp: null, usd: 520 },
  { month: "2020-08", day: 4, label: "CASA IDEAS", category: "others", clp: 1_600_000, cuotas: 6 },
  { month: "2021-01", day: 8, label: "SKY AIRLINE", category: "fun", clp: 380_000, cuotas: 3 },
  { month: "2021-01", day: 22, label: "LODGE TORRES DEL PAINE", category: "fun", clp: 820_000 },
  { month: "2022-11", day: 12, label: "MAC STORE COSTANERA", category: "others", clp: 2_400_000, cuotas: 12 },
  { month: "2023-01", day: 6, label: "IBERIA AIRLINES", category: "fun", clp: 1_650_000, cuotas: 12 },
  { month: "2023-01", day: 24, label: "BOOKING.COM MADRID", category: "fun", clp: null, usd: 2_100, card: "second" },
  { month: "2023-02", day: 2, label: "IKEA PARIS", category: "fun", clp: null, usd: 1_200, card: "second" },
  { month: "2023-02", day: 15, label: "PARIS HOGAR", category: "others", clp: 1_400_000, cuotas: 6 },
  { month: "2023-09", day: 22, label: "MAC STORE IPHONE", category: "others", clp: 1_300_000, cuotas: 12 },
  { month: "2024-03", day: 14, label: "FALABELLA HOGAR", category: "others", clp: 2_400_000, cuotas: 12 },
  { month: "2024-03", day: 18, label: "CIC COLCHONES", category: "others", clp: 900_000 },
  { month: "2024-09", day: 5, label: "LATAM AIRLINES", category: "fun", clp: 1_800_000, cuotas: 10, card: "second" },
  { month: "2024-09", day: 20, label: "JR PASS TOKYO", category: "fun", clp: null, usd: 2_600, card: "second" },
  { month: "2025-09", day: 10, label: "GOL LINHAS AEREAS", category: "fun", clp: 620_000, cuotas: 6 },
  { month: "2025-09", day: 18, label: "AIRBNB RIO DE JANEIRO", category: "fun", clp: null, usd: 900, card: "second" },
  { month: "2025-11", day: 7, label: "MAC STORE COSTANERA", category: "others", clp: 2_700_000, cuotas: 12 },
  { month: "2026-01", day: 7, label: "AMERICAN AIRLINES", category: "fun", clp: 2_000_000, cuotas: 12, card: "second" },
  { month: "2026-01", day: 21, label: "MARRIOTT NEW YORK", category: "fun", clp: null, usd: 3_400, card: "second" },
  // Recent cuota plans, so the cards keep billing cuotas well into the next year.
  { month: "2026-06", day: 12, label: "SAMSUNG STORE COSTANERA", category: "others", clp: 1_100_000, cuotas: 12 },
  { month: "2026-09", day: 4, label: "FALABELLA TECNOLOGIA", category: "others", clp: 840_000, cuotas: 6, card: "second" },
  { month: "2026-10", day: 15, label: "LATAM AIRLINES", category: "fun", clp: 1_350_000, cuotas: 10 },
];

/**
 * The cards: a main card with the first contract, a second one with the first dollar job, a US
 * card a few months after the move (dollars only, its yearly fee billed in the month it opened) and
 * a euro card for the European stays (euros only, `EuropeChapter`).
 */
export type CardDef = {
  key: "main" | "second" | "us" | "eu";
  issuer: "santander" | "bci" | "lonestar" | "euronova";
  last4: string;
  displayName: string;
  from: Month;
  closeDay: number;
  annualFeeUsd?: number;
};

const CARDS: CardDef[] = [
  { key: "main", issuer: "santander", last4: "4417", displayName: "Visa Platinum 4417", from: "2018-05", closeDay: 22 },
  { key: "second", issuer: "bci", last4: "8823", displayName: "Mastercard Black 8823", from: "2022-11", closeDay: 25 },
  { key: "us", issuer: "lonestar", last4: "7316", displayName: "Lonestar Rewards 7316", from: "2024-07", closeDay: 15, annualFeeUsd: 95 },
  // The euro card (`EuropeChapter`): opened before the Lisbon stay, closing on the 8th.
  { key: "eu", issuer: "euronova", last4: "5281", displayName: "Euronova Travel 5281", from: "2025-05", closeDay: 8 },
];

/**
 * Broker plays at the Chilean broker, on top of the SPY DCA: buys in dollars, a buy in pesos of a
 * Santiago-listed (`.SN`) ticker, and sells of a fraction of what the broker holds (a `.SN` sale
 * pays pesos, any other dollars).
 */
export type Play =
  | { kind: "buy"; date: Ymd; ticker: string; usd: number }
  | { kind: "buy_clp"; date: Ymd; ticker: string; clp: number }
  | { kind: "sell"; date: Ymd; ticker: string; fraction: number };

const PLAYS: Play[] = [
  { kind: "buy", date: "2019-03-20", ticker: "AAPL", usd: 1_200 },
  { kind: "buy", date: "2019-07-15", ticker: "AMD", usd: 1_000 },
  { kind: "buy", date: "2020-04-15", ticker: "MSFT", usd: 1_500 },
  { kind: "buy", date: "2020-10-20", ticker: "ZM", usd: 1_500 },
  { kind: "buy", date: "2021-03-15", ticker: "NVDA", usd: 3_000 },
  { kind: "buy", date: "2021-04-20", ticker: "INTC", usd: 2_000 },
  { kind: "buy", date: "2023-03-15", ticker: "MSFT", usd: 3_000 },
  // The pie: NVDA at a large gain, and ZM closed at a loss the same day (the loss offsets the gain).
  { kind: "sell", date: "2024-02-15", ticker: "NVDA", fraction: 0.6 },
  { kind: "sell", date: "2024-02-15", ticker: "ZM", fraction: 1 },
  { kind: "sell", date: "2024-02-15", ticker: "SPY", fraction: 0.3 },
  { kind: "buy", date: "2025-04-09", ticker: "NVDA", usd: 4_000 },
  // The Chilean IPSA ETF (an art. 107 fund), bought in pesos and partly sold at a gain.
  { kind: "buy_clp", date: "2025-06-17", ticker: "CFIETFIPSA.SN", clp: 3_500_000 },
  { kind: "sell", date: "2026-03-10", ticker: "CFIETFIPSA.SN", fraction: 0.4 },
  { kind: "buy", date: "2026-05-12", ticker: "OILK", usd: 5_000 },
  { kind: "buy", date: "2026-05-12", ticker: "LNG", usd: 5_000 },
  // Half the oil trade taken off when the strait reopened; the other half kept as a hedge.
  { kind: "sell", date: "2026-06-23", ticker: "OILK", fraction: 0.5 },
  // The memory play, at IBKR in dollars: the two Korean memory makers on the Korea Exchange.
  { kind: "buy", date: "2025-06-16", ticker: "000660.KS", usd: 4_000 },
  { kind: "buy", date: "2025-06-16", ticker: "005930.KS", usd: 3_000 },
  // …and the rest of the chip chain, a month at a time: equipment in Tokyo (lots of 100), the foundry in Hong Kong (lots of 500).
  { kind: "buy", date: "2025-09-16", ticker: "6857.T", usd: 11_000 },
  { kind: "buy", date: "2025-12-15", ticker: "8035.T", usd: 6_000 },
  { kind: "buy", date: "2025-11-17", ticker: "0981.HK", usd: 6_000 },
];

/**
 * A group of Brokerage the person files some stocks in, by theme: under Brokerage itself or under
 * Stocks. Data like a managed portfolio (an asset group, its leaves moved under it, a bucket row),
 * so placement files the accounts. `slug` may name a seeded bucket (Long-term) that only lacks its
 * asset group.
 */
export type BrokerageTheme = {
  slug: string;
  label: string;
  label_i18n_key: string;
  parent: "brokerage" | "brokerage_acciones";
  route: string;
  sortOrder: number;
  tickers: string[];
};

const BROKERAGE_THEMES: BrokerageTheme[] = [
  {
    slug: "brokerage_long_term",
    label: "Long-term",
    label_i18n_key: "brokerage.groups.long_term",
    parent: "brokerage",
    route: "/inversiones/brokerage/long-term",
    sortOrder: 5,
    tickers: ["SPY", "CSPX.L", "VWRA.L", "CFIETFIPSA.SN"],
  },
  {
    slug: "brokerage_bonds",
    label: "Bonds",
    label_i18n_key: "brokerage.groups.bonds",
    parent: "brokerage",
    route: "/inversiones/brokerage/bonds",
    sortOrder: 17,
    tickers: ["SGOV"],
  },
  {
    slug: "brokerage_acciones_ai_semis",
    label: "AI / semis",
    label_i18n_key: "brokerage.groups.ai_semis",
    parent: "brokerage_acciones",
    route: "/inversiones/brokerage/acciones/ai-semis",
    sortOrder: 10,
    tickers: ["NVDA", "AMD", "INTC", "000660.KS", "005930.KS", "8035.T", "6857.T", "0981.HK"],
  },
  {
    slug: "brokerage_acciones_hormuz",
    label: "Hormuz",
    label_i18n_key: "brokerage.groups.hormuz",
    parent: "brokerage_acciones",
    route: "/inversiones/brokerage/acciones/hormuz",
    sortOrder: 20,
    tickers: ["OILK", "LNG"],
  },
];

const BROKER_TICKERS = ["SPY", "AAPL", "AMD", "MSFT", "ZM", "NVDA", "INTC", "OILK", "LNG", "SGOV", "CFIETFIPSA.SN", "CSPX.L", "VWRA.L", "000660.KS", "005930.KS", "8035.T", "6857.T", "0981.HK"];

/** A stock split as the exchange states it (shares × numerator / denominator from the ex-date). */
export type StockSplit = { ticker: string; exDate: Ymd; numerator: number; denominator: number };

/** NVDA's two splits while he holds it (Yahoo's closes are already adjusted for both). */
const SPLITS: StockSplit[] = [
  { ticker: "NVDA", exDate: "2021-07-20", numerator: 4, denominator: 1 },
  { ticker: "NVDA", exDate: "2024-06-10", numerator: 10, denominator: 1 },
];

/** The three 10 % pension withdrawals of 2020–2021 (the day each was paid). */
const AFP_WITHDRAWALS: Ymd[] = ["2020-08-10", "2020-12-14", "2021-05-10"];

/** Rolling peso term deposits while saving the pie. */
export type TermDeposits = {
  from: Month;
  /** No deposit matures after this month. */
  to: Month;
  termDays: number;
  /** The first deposit (pesos); each renewal reinvests the payout plus a top-up. */
  openingClp: number;
  topUpClp: number;
};
const DAP: TermDeposits = { from: "2021-03", to: "2023-12", termDays: 90, openingClp: 5_000_000, topUpClp: 2_000_000 };

/**
 * A second US broker (Interactive Brokers), opened while he is a Chilean resident. Two phases:
 * the UCITS phase from `from` — Irish UCITS ETFs on the London Stock Exchange's USD lines
 * (CSPX.L, VWRA.L), bought monthly with the dollars wired from the dollar checking account,
 * the estate-tax-safe choice for a non-resident alien — sold whole on `ucits.sellAllOn`, before
 * the move (an adviser's PFIC warning: a UCITS fund in a US resident's hands); then from
 * `usFrom` the US-domiciled funds, SGOV as the reserve and SPY with the rest. The two months
 * between leave the proceeds idle in the sweep.
 */
export type SecondBroker = {
  from: Month;
  /**
   * The UCITS lines bought monthly from `from` — a standing order of `monthlyUsd` wired from the
   * dollar checking account each month, whatever the peso cushion does (the broker's dollars are
   * the contractor's pay) and invested in full — sold whole on `sellAllOn` (null: no such phase).
   */
  ucits: { tickers: string[]; monthlyUsd: number; sellAllOn: Ymd } | null;
  /** The month the US-domiciled phase (SGOV reserve + SPY) starts. */
  usFrom: Month;
  /** Dollars left uninvested (they earn the sweep interest). */
  idleUsd: number;
  /** SGOV held as the dollar reserve before new money goes to SPY. */
  sgovReserveUsd: number;
};
const IBKR: SecondBroker = {
  from: "2023-05",
  ucits: { tickers: ["CSPX.L", "VWRA.L"], monthlyUsd: 1_000, sellAllOn: "2024-03-12" },
  usFrom: "2024-05",
  idleUsd: 2_000,
  sgovReserveUsd: 15_000,
};
/** The options wheel's parameters (`optionsWheel.ts` holds the rules). */
export type OptionsWheel = {
  /** The first month a contract is sold (the broker must have its US phase open by then). */
  from: Month;
  /** A contract is sold every this many months, once the previous one has ended. */
  everyMonths: number;
  /** Day of the month the contract is sold (or the next trading day). */
  tradeDay: number;
  /** How far out of the money the strike is, as a share of the close (the put below, the call above). */
  otmPct: number;
  /** The expiry is the monthly (third-Friday) expiry nearest to this many days out. */
  targetDays: number;
  /** Premium per share as a share of the strike, per day to expiry (a story assumption). */
  premiumPctOfStrikePerDay: number;
  /** Strikes sit on this step (USD). */
  strikeStep: number;
};
/**
 * The wheel (wave O2): from 2025-01, as a US resident with the SGOV reserve in place, a quarterly
 * cash-secured put ~5 % below the close on the monthly expiry nearest 45 days out; assigned shares
 * are written against with covered calls the same way. A story assumption throughout, not a model.
 */
const OPTIONS_WHEEL: OptionsWheel = { from: "2025-01", everyMonths: 3, tradeDay: 15, otmPct: 5, targetDays: 45, premiumPctOfStrikePerDay: 0.04, strikeStep: 1 };
export const BTC_TICKER = "BTC-USD";
export const ETH_TICKER = "ETH-USD";

/** Quarterly dividend per share (USD), by ticker; paid in Mar/Jun/Sep/Dec, 15 % withheld. */
const DIVIDEND_PER_SHARE_USD: Record<string, number> = { SPY: 1.55, AAPL: 0.23, MSFT: 0.65, INTC: 0.3, LNG: 0.45 };

/** Bitcoin: monthly DCA through the exchange plus a lump at the 2018 bottom. */
const BTC: CoinPlan = { from: "2018-06" as Month, to: "2019-12" as Month, monthlyClp: 50_000, lump: { date: "2018-12-14" as Ymd, clp: 400_000 } };
/** Ether: a smaller DCA through the same exchange in 2020, plus a lump at the 2022 bottom. */
const ETH: CoinPlan = { from: "2020-06" as Month, to: "2020-12" as Month, monthlyClp: 40_000, lump: { date: "2022-06-17" as Ymd, clp: 300_000 } };

/** A coin bought through the exchange: a monthly DCA over a span, plus an optional lump (its month may lie outside the span). */
export type CoinPlan = { from: Month; to: Month; monthlyClp: number; lump: { date: Ymd; clp: number } | null };


/**
 * APV: 40 UTM every December; in the `monthly` window a deposit of `uf` every month instead (up to
 * the 600 UF yearly cap). The regime is the one that pays more: B when the tax it saves beats
 * regime A's state bonus (15 %, capped at 6 UTM a year) — for a deposit under the bonus cap, B
 * exactly when the marginal rate is above 15 %.
 */
export type ApvPlan = {
  from: number;
  utm: number;
  bonusRate: number;
  bonusCapUtm: number;
  depositDay: number;
  monthly: { from: Month; to: Month; uf: number } | null;
};
const APV: ApvPlan = { from: 2020, utm: 40, bonusRate: 0.15, bonusCapUtm: 6, depositDay: 18, monthly: { from: "2022-10", to: "2024-03", uf: 30 } };

/** A declared tax residency from a day (`tax_residency_periods`); the generator declares them in order before the April loop. */
export type TaxResidencyDeclaration = { jurisdiction: "cl" | "us"; from: Ymd; note: string };

export type Person = {
  /** Seeds every random stream. */
  seed: number;
  firstMonth: Month;
  /** The month whose pesos the "real" amounts (lifestyle, tickets, rents) are in. */
  realBaseMonth: Month;
  /** Prices and rates start this month (prior closes, watchlist anchors need some history). */
  marketFromMonth: (today: Ymd) => Month;
  /** Savings he starts with, deposited in cash on the first business day. */
  opening: { account: "vista" | "checking"; clp: number };
  /** The cuenta corriente opens this month (the vista's balance moves over). */
  checkingFrom: Month;
  dadName: string;
  allowance: { from: Month; to: Month; clp: number } | null;
  internships: Internship[];
  contractJobs: ContractJob[];
  contractorJobs: ContractorJob[];
  usJobs: UsW2Job[];
  /** The US chapter (null: he never moves). */
  us: UsLife | null;
  housing: Housing[];
  /** The properties he buys, in purchase order (each with its mortgage). */
  houses: House[];
  cars: Car[];
  oneOffs: OneOff[];
  cards: CardDef[];
  plays: Play[];
  splits: StockSplit[];
  /** Days the AFP paid a withdrawal of funds (10 % of the balance, 35 UF floor, 150 UF cap). */
  afpWithdrawals: Ymd[];
  /** World clocks added after the seeded Santiago and New York (`dashboard_clocks`). */
  extraClocks: { label: string; time_zone: string; market_id: string | null }[];
  dap: TermDeposits | null;
  /** A second US broker from `from`: the dollar DCA and lump sums go there (null: none). */
  ibkr: SecondBroker | null;
  /** An options wheel at that broker from 2025 (null: none); `optionsWheel.ts` holds the rules. */
  optionsWheel: OptionsWheel | null;
  /** Every ticker the broker can hold (SPY first: the DCA and lump sums buy it). */
  brokerTickers: string[];
  /**
   * The Chilean broker's slug (`broker_cash` on its dollar account) when it sends its DJ 1929
   * importer file each March (`dj1929Files.ts`); null: no role, no file.
   */
  dj1929Broker: "racional" | null;
  /** Brokerage groups the stocks are filed in by theme (a ticker in none stays under Stocks). */
  brokerageThemes: BrokerageTheme[];
  dividendPerShareUsd: Record<string, number>;
  btc: CoinPlan | null;
  /** Ether through the same exchange (null: none); needs `btc`, which opens the exchange account. */
  eth: CoinPlan | null;
  /** A Fintual-style mutual fund: a monthly deposit from checking buys its cuotas (null: none). */
  fund: { name: string; from: Month; monthlyClp: number } | null;
  /** The band checking keeps, and the one the savings vehicles keep (on checking when there is none). */
  checkingBand: CashBand;
  savingsBand: CashBand;
  savings: SavingsVehicles;
  apv: ApvPlan;
  /** Where net worth should land today (USD), for the build's sanity check; null: no target. */
  netWorthTargetUsd: number | null;
  /** Days of generated ingest history (scheduler runs, run messages, bank checks) before today. */
  ingestHistoryDays: number;
  /**
   * Whether the history carries the server error the triage answers (S4, `serverErrorStory.ts`): an
   * open `error:` condition, which the suite's activity-feed fixtures must not find.
   */
  serverErrorStory: boolean;
  /**
   * Whether the peso checking account's stated balance leaves one debit out from a quiet night 3–20 back
   * (S3, `bankBalanceStory.ts`): an open `bank-balance:` condition the model answers.
   */
  bankBalanceStory: boolean;
  /**
   * The months whose supermarket card charges (Lider, Jumbo) left a receipt on file: Lider's mailed
   * boleta, a photo of Jumbo's paper one (`groceryReceipts.ts`); null: none.
   */
  groceryReceipts: { from: Month; to: Month } | null;
  /**
   * The tax residency he declares, oldest first (docs/demo-app-features-plan.md §1): the F22 reads it
   * — Chile the whole year, a non-resident year under the Impuesto Adicional, or the departure year
   * split at the declared day. Empty: a Chilean tax resident throughout, undeclared.
   */
  taxResidency: TaxResidencyDeclaration[];
};

/** The hosted demo's person: born 1995, a decade of documents from university to his own apartment. */
export const DEMO_PERSON: Person = {
  seed: 1995_04_17,
  firstMonth: "2016-02",
  realBaseMonth: "2016-01",
  marketFromMonth: (today) => {
    const m = addMonths(monthOf(today), -132);
    return m < "2016-02" ? m : "2016-02";
  },
  opening: { account: "vista", clp: 380_000 },
  checkingFrom: "2018-04",
  dadName: "JORGE DEMO",
  allowance: ALLOWANCE,
  internships: INTERNSHIPS,
  contractJobs: CONTRACT_JOBS,
  contractorJobs: CONTRACTOR_JOBS,
  usJobs: US_JOBS,
  us: US_LIFE,
  housing: HOUSING,
  houses: [CENTRO, VITACURA],
  cars: CARS,
  oneOffs: ONE_OFFS,
  cards: CARDS,
  plays: PLAYS,
  splits: SPLITS,
  afpWithdrawals: AFP_WITHDRAWALS,
  extraClocks: [{ label: "Seoul", time_zone: "Asia/Seoul", market_id: "seoul" }],
  dap: DAP,
  ibkr: IBKR,
  optionsWheel: OPTIONS_WHEEL,
  brokerTickers: BROKER_TICKERS,
  dj1929Broker: "racional",
  brokerageThemes: BROKERAGE_THEMES,
  dividendPerShareUsd: DIVIDEND_PER_SHARE_USD,
  btc: BTC,
  eth: ETH,
  fund: null,
  checkingBand: CHECKING_BAND,
  savingsBand: SAVINGS_BAND,
  // The cushion moves into a money-market fund with the second contrato job, and into a savings
  // account at the US bank with the move.
  savings: { clp: { fundName: "Fondo Mutuo Money Market", from: CONTRACT_JOBS[1]!.from }, usd: { bankLabel: "DEMO BANK TEXAS SAVINGS" } },
  apv: APV,
  // US$460k (445k until 2026-11-10, 400k before the F22 taxed the US salary): two and a half years of a
  // US$150k salary — US$166k from the 2025 review — saved against a modest Austin lifestyle, and the two
  // rented apartments' equity make this the honest figure on the synthetic market (US$460.994 at
  // 2026-11-10). On the real market the plays move it by tens of thousands; the ±25 % tolerance
  // (US$345k–575k) leaves room on both sides.
  netWorthTargetUsd: 460_000,
  ingestHistoryDays: 45,
  serverErrorStory: true,
  bankBalanceStory: true,
  // His last year in Santiago, before the move.
  groceryReceipts: { from: "2023-04", to: "2024-03" },
  // Born in Chile; the move to Austin is the declared change (the first US stub is 2024-04-19). The
  // PFIC side of the story (the money-market fund, the IPSA ETF) stays as it is: Form 8621
  // mark-to-market is wave R2's work.
  taxResidency: [
    { jurisdiction: "cl", from: "1995-04-17", note: "Born and raised in Santiago." },
    { jurisdiction: "us", from: "2024-04-15", note: "Moved to Austin, TX with the Northwind Labs offer; permanent home and job in the US from this day." },
  ],
};

/** The first month of the Vitest market: fixtures dated from here on have rates and prices. */
const TEST_MARKET_FROM: Month = "2025-02";

/**
 * The Vitest person: the same engine on about twenty months ending today — a contrato job with
 * liquidaciones, then a contractor job paid in dollars; a rented apartment; two cards with cuotas
 * and a dollar side; the broker (SPY plus one play); AFP, AFC and an APV deposit. Dates are relative
 * to today, so the database always ends in the current month.
 */
export function testPerson(today: Ymd): Person {
  const cur = monthOf(today);
  const back = (k: number) => addMonths(cur, -k);
  const first = back(19);
  return {
    seed: 4242,
    firstMonth: first,
    realBaseMonth: first,
    // Never later than the suite's oldest fixed-date fixtures: a start that moved with today took their rates away month by month.
    marketFromMonth: () => (back(22) < TEST_MARKET_FROM ? back(22) : TEST_MARKET_FROM),
    // Enough for the first months whatever month the story starts in: with less, some starts overdraw checking and the build throws.
    opening: { account: "checking", clp: 6_000_000 },
    checkingFrom: first,
    dadName: "PADRE PRUEBA",
    allowance: null,
    internships: [],
    contractJobs: [
      {
        kind: "contract",
        id: "testjob1",
        employer: "Empresa Prueba SpA",
        employerRut: "76.000.111-2",
        bankName: "EMPRESA PRUEBA SPA",
        from: first,
        to: back(8),
        baseClp: 1_900_000,
        yearlyRaise: 0.05,
        raiseMonth: Number(first.slice(5, 7)),
        mealClp: 50_000,
        transportClp: 40_000,
        bonusMonth: null,
        aguinaldoClp: 60_000,
        dcaClp: 150_000,
      },
    ],
    contractorJobs: [
      { kind: "contractor", id: "testjob2", employer: "Remote Test Inc.", platform: "DEEL", from: back(7), to: null, monthlyUsd: 5_000, transferFeeUsd: 15, dcaUsd: 1_000 },
    ],
    // No US chapter: the suite's person stays in Chile (the US engine is unit-tested on its own).
    usJobs: [],
    us: null,
    housing: [{ kind: "rent", id: "testapt", from: first, to: "9999-12", rentClp: 600_000, gcClp: 90_000, landlord: "ARRENDADOR PRUEBA" }],
    houses: [],
    cars: [],
    oneOffs: [
      { month: back(14), day: 9, label: "MAC STORE PRUEBA", category: "others", clp: 1_200_000, cuotas: 6 },
      { month: back(5), day: 6, label: "AEROLINEA PRUEBA", category: "fun", clp: 700_000, cuotas: 3, card: "second" },
      { month: back(5), day: 18, label: "HOTEL PRUEBA", category: "fun", clp: null, usd: 650, card: "second" },
    ],
    cards: [
      { key: "main", issuer: "santander", last4: "4321", displayName: "Tarjeta Prueba 4321", from: first, closeDay: 22 },
      { key: "second", issuer: "bci", last4: "6605", displayName: "Tarjeta Prueba 6605", from: back(9), closeDay: 25 },
    ],
    plays: [{ kind: "buy", date: ymd(back(3), 15), ticker: "AAPL", usd: 800 }],
    splits: [],
    afpWithdrawals: [],
    extraClocks: [],
    dap: null,
    ibkr: null,
    optionsWheel: null,
    brokerTickers: ["SPY", "AAPL"],
    dj1929Broker: null,
    brokerageThemes: [],
    dividendPerShareUsd: { SPY: 1.55, AAPL: 0.23 },
    btc: null,
    eth: null,
    fund: { name: "Fondo Moderado", from: back(16), monthlyClp: 120_000 },
    checkingBand: CHECKING_BAND,
    savingsBand: SAVINGS_BAND,
    // No savings vehicle: checking keeps the savings band, as the suite's fixtures were built.
    savings: { clp: null, usd: null },
    apv: { ...APV, monthly: null },
    netWorthTargetUsd: null,
    // A few nights only: the suite exercises the writer without paying for weeks of runs.
    ingestHistoryDays: 3,
    serverErrorStory: false,
    bankBalanceStory: false,
    // Two months, so the suite exercises the receipt writer.
    groceryReceipts: { from: back(3), to: back(2) },
    // Undeclared: a Chilean tax resident, as every F22 fixture of the suite assumes.
    taxResidency: [],
  };
}

/* ------------------------------ calendar helpers ------------------------------ */

export function ymd(month: Month, day: number): Ymd {
  const last = daysInMonth(month);
  return `${month}-${String(Math.min(Math.max(1, day), last)).padStart(2, "0")}`;
}

export function daysInMonth(month: Month): number {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function addMonths(month: Month, n: number): Month {
  return addCalendarMonths(month, n);
}

export function monthsBetween(a: Month, b: Month): number {
  const [ya, ma] = a.split("-").map(Number) as [number, number];
  const [yb, mb] = b.split("-").map(Number) as [number, number];
  return (yb - ya) * 12 + (mb - ma);
}

export function monthOf(day: Ymd): Month {
  return day.slice(0, 7);
}

export const MONTH_NAMES_ES = [
  "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre",
];
