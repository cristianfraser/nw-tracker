import { describe, expect, it } from "vitest";
import { buildDashboardCcUpcomingPayments } from "./dashboardCcUpcomingPayments.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { roundToCurrency } from "./displayUnits.js";
import { snapshotTables } from "./test/snapshotTables.js";
import { ufProjector } from "./ufProjection.js";
import {
  buildUpcomingPayments,
  cardPayByListed,
  collectUpcomingPaymentItems,
  contribucionesUpcomingItems,
  dayInMonth,
  groupUpcomingByMonth,
  hoaUpcomingItems,
  mortgageUpcomingItems,
  projectedUfClp,
  automaticRecurringMatchForLine,
  matchRecurringPayments,
  type RecurringEntry,
  type RecurringLine,
  type UpcomingPaymentItem,
  upcomingMonthsInUnit,
  upcomingPaymentsDtoMonths,
  upcomingPaymentsHorizonEndMonth,
} from "./upcomingPayments.js";

const TODAY = "2026-11-02";
const HORIZON_END = "2027-04";
const flatUf = () => 40_000;

describe("projectedUfClp", () => {
  const rows = new Map([
    ["2025-11-09", 38_000],
    ["2026-11-09", 40_000],
  ]);
  const lookup = (ymd: string) => {
    const date = [...rows.keys()].filter((d) => d <= ymd).sort().pop();
    return date ? { date, clp_per_uf: rows.get(date)! } : null;
  };
  const latest = { date: "2026-11-09", clp_per_uf: 40_000 };

  it("reads the published UF up to the last day, and grows it at the last year's rate after", () => {
    expect(projectedUfClp("2026-01-15", latest, lookup)).toBe(38_000);
    expect(projectedUfClp("2026-11-09", latest, lookup)).toBe(40_000);
    expect(projectedUfClp("2027-11-09", latest, lookup)).toBeCloseTo(40_000 * (40_000 / 38_000), 6);
  });

  it("throws without a year of history to take the rate from", () => {
    expect(() => projectedUfClp("2027-01-01", latest, () => null)).toThrow(/a year before/);
  });
});

describe("dayInMonth", () => {
  it("clamps to the month's length", () => {
    expect(dayInMonth("2027-02", 31)).toBe("2027-02-28");
    expect(dayInMonth("2026-11", 20)).toBe("2026-11-20");
  });
});

describe("mortgageUpcomingItems", () => {
  const base = {
    loanAccountId: 9,
    name: "Depto",
    route_path: "/account/9",
    loanCurrency: "uf",
    nextCuota: 33,
    nextScheduleYmd: "2026-11-11",
    cuotaDay: 11,
    agreed: null,
    minUf: 20,
    maxUf: 30,
    lastCuota: 400,
    quote: null,
    bestPay: null,
    usualPaceUf: null,
  };
  const bounds = { min: 800_000, max: 1_200_000 };

  it("lists every cuota from the next one to the horizon, on the 11th, at the minimum while the loan has no pace", () => {
    const items = mortgageUpcomingItems(base, TODAY, "2027-01", flatUf);
    expect(items.map((i) => [i.cuota, i.due_iso, i.due_kind, i.amount, i.bounds_clp, i.estimated])).toEqual([
      [33, "2026-11-11", "on", 800_000, bounds, true],
      [34, "2026-12-11", "on", 800_000, bounds, true],
      [35, "2027-01-11", "on", 800_000, bounds, true],
    ]);
  });

  it("shows each cuota at the usual pace, clamped to its minimum and maximum, and the minimum past the payoff", () => {
    const items = mortgageUpcomingItems({ ...base, usualPaceUf: [25, 35, 15] }, TODAY, "2027-03", flatUf);
    expect(items.map((i) => [i.cuota, i.amount, i.bounds_clp, i.estimated])).toEqual([
      [33, 1_000_000, bounds, true],
      [34, 1_200_000, bounds, true],
      [35, 800_000, bounds, true],
      [36, bounds.min, bounds, true],
      [37, bounds.min, bounds, true],
    ]);
  });

  it("with no minimum (the loan's rate or term is not stated), shows the pace with no bounds, the quoted cuota with its own, and nothing past the payoff", () => {
    const paced = mortgageUpcomingItems({ ...base, minUf: null, usualPaceUf: [25, 35] }, TODAY, "2027-03", flatUf);
    expect(paced.map((i) => [i.cuota, i.amount, i.bounds_clp])).toEqual([
      [33, 1_000_000, null],
      [34, 1_200_000, null],
    ]);
    const quoted = mortgageUpcomingItems({ ...base, minUf: null, quote: { minUf: 10.5, maxUf: 75 } }, TODAY, "2027-03", flatUf);
    expect(quoted.map((i) => [i.cuota, i.amount, i.bounds_clp])).toEqual([
      [33, 420_000, { min: 420_000, max: 3_000_000 }],
      ...[34, 35, 36, 37].map((n) => [n, null, null]),
    ]);
  });

  it("lists the cuotas whose amount the loan's data does not give, on their day and until the term ends, and no total that holds one", () => {
    const items = mortgageUpcomingItems({ ...base, minUf: null, maxUf: null, lastCuota: 34 }, "2026-11-12", "2027-03", flatUf);
    expect(items.map((i) => [i.cuota, i.due_iso, i.amount, i.bounds_clp, i.overdue])).toEqual([
      [33, "2026-11-11", null, null, false],
      [34, "2026-12-11", null, null, false],
    ]);
    const known = { ...items[0]!, key: "known", kind: "hoa" as const, amount: 5000 };
    const months = upcomingMonthsInUnit(groupUpcomingByMonth([...items, known], "2026-11-12"), "clp", TODAY);
    expect(months.map((m) => m.total_in_unit)).toEqual([null, null]);
    expect(upcomingPaymentsDtoMonths(months)[0]).toMatchObject({ total: null, items: [{ amount: null, amount_in_unit: null }, { amount_in_unit: 5000 }] });
  });

  it("takes the UF module's best day for its month, and is overdue only past the 10th of the next month", () => {
    const items = mortgageUpcomingItems(
      { ...base, nextScheduleYmd: "2026-10-11", bestPay: { month: "2026-10", date: "2026-10-27" } },
      TODAY,
      "2026-11",
      flatUf
    );
    expect(items[0]).toMatchObject({ cuota: 33, due_iso: "2026-10-27", overdue: false });
    expect(mortgageUpcomingItems({ ...base, nextScheduleYmd: "2026-10-11" }, "2026-11-11", "2026-11", flatUf)[0]!.overdue).toBe(true);
  });

  it("takes the lender's quote for the next cuota only, not estimated at its minimum; later cuotas stay projected", () => {
    const items = mortgageUpcomingItems({ ...base, quote: { minUf: 10.5, maxUf: 75 } }, TODAY, "2026-12", flatUf);
    expect(items.map((i) => [i.cuota, i.amount, i.bounds_clp, i.estimated])).toEqual([
      [33, 420_000, { min: 420_000, max: 3_000_000 }, false],
      [34, 800_000, bounds, true],
    ]);
  });

  it("estimates a pace above the quoted minimum, and not one that is the quoted minimum (a fixed dividendo)", () => {
    const quote = { minUf: 10.5, maxUf: 75 };
    const above = mortgageUpcomingItems({ ...base, quote, usualPaceUf: [25, 25] }, TODAY, "2026-12", flatUf);
    expect(above.map((i) => [i.amount, i.estimated])).toEqual([
      [1_000_000, true],
      [1_000_000, true],
    ]);
    const fixed = mortgageUpcomingItems({ ...base, quote, usualPaceUf: [10.5] }, TODAY, "2026-11", flatUf);
    expect(fixed.map((i) => [i.amount, i.estimated])).toEqual([[420_000, false]]);
  });

  it("follows the loan's own day: a short month's last one, and a window that ends the day before the next", () => {
    const own = { ...base, cuotaDay: 31, nextScheduleYmd: "2027-01-31" };
    expect(mortgageUpcomingItems(own, TODAY, "2027-03", flatUf).map((i) => i.due_iso)).toEqual(["2027-01-31", "2027-02-28", "2027-03-31"]);
    expect(mortgageUpcomingItems(own, "2027-02-27", "2027-01", flatUf)[0]!.overdue).toBe(false);
    expect(mortgageUpcomingItems(own, "2027-02-28", "2027-01", flatUf)[0]!.overdue).toBe(true);
  });

  it("lists a fixed payment at the agreed amount on its day, with no bounds, until the term ends", () => {
    const fixed = { ...base, agreed: { paymentUf: 12.5, outdated: false }, lastCuota: 34, minUf: null, maxUf: null };
    const items = mortgageUpcomingItems(fixed, "2026-11-12", "2027-03", flatUf);
    expect(items.map((i) => [i.cuota, i.due_iso, i.amount, i.bounds_clp, i.estimated, i.overdue])).toEqual([
      [33, "2026-11-11", 500_000, null, false, true],
      [34, "2026-12-11", 500_000, null, true, false],
    ]);
  });
});

describe("hoaUpcomingItems", () => {
  const place = { id: 3, label: "Suecia", route_path: "/flows/expenses/real_estate/suecia", color_rgb: "90,120,150" };
  const statements = [
    { bill_month: "2026-09", due_on: "2026-10-20", amount: 90_000, settled: true },
    { bill_month: "2026-10", due_on: "2026-11-20", amount: 95_000, settled: false },
  ];

  it("shows the statement on file, then every later month at its amount by the same day", () => {
    const items = hoaUpcomingItems(place, statements, new Set(), TODAY, "2027-01");
    expect(items.map((i) => [i.bill_month, i.due_iso, i.amount, i.estimated])).toEqual([
      ["2026-10", "2026-11-20", 95_000, false],
      ["2026-11", "2026-12-20", 95_000, true],
      ["2026-12", "2027-01-20", 95_000, true],
    ]);
  });

  it("drops a month a bill row covers or whose statement is settled", () => {
    const items = hoaUpcomingItems(place, statements, new Set(["2026-10", "2026-11"]), TODAY, "2027-01");
    expect(items.map((i) => i.bill_month)).toEqual(["2026-12"]);
  });

  it("marks an unpaid statement past its due day overdue", () => {
    const items = hoaUpcomingItems(place, statements, new Set(), "2026-11-25", "2026-11");
    expect(items[0]).toMatchObject({ bill_month: "2026-10", overdue: true });
  });
});

describe("contribucionesUpcomingItems", () => {
  const place = { id: 3, label: "Suecia", route_path: "/flows/expenses/real_estate/suecia", color_rgb: "90,120,150" };
  const lastYear = [
    { spent_on: "2025-04-30", amount: 90_000 },
    { spent_on: "2025-06-30", amount: 90_000 },
    { spent_on: "2025-09-30", amount: 90_000 },
    { spent_on: "2025-11-30", amount: 90_000 },
  ];

  it("prices cuota 2 as cuota 1 and cuota 4 as cuota 3, at the last day of April, June, September, November", () => {
    const paid = [...lastYear, { spent_on: "2026-04-30", amount: 79_010 }, { spent_on: "2026-06-30", amount: 79_010 }, { spent_on: "2026-09-30", amount: 81_234 }];
    const items = contribucionesUpcomingItems(place, paid, "2026-10-01", "2026-12", flatUf);
    expect(items.map((i) => [i.cuota, i.due_iso, i.amount, i.estimated])).toEqual([[4, "2026-11-30", 81_234, false]]);
  });

  it("estimates a new semester from the latest paid cuota, readjusted by the UF between issue days", () => {
    const paid = [...lastYear, { spent_on: "2026-04-30", amount: 79_010 }, { spent_on: "2026-06-30", amount: 79_010 }];
    const uf = (ymd: string) => (ymd < "2026-09-01" ? 40_000 : 41_000);
    const items = contribucionesUpcomingItems(place, paid, "2026-07-01", "2026-12", uf);
    const est = Math.round(79_010 * (41_000 / 40_000));
    expect(items.map((i) => [i.cuota, i.due_iso, i.amount, i.estimated])).toEqual([
      [3, "2026-09-30", est, true],
      [4, "2026-11-30", est, true],
    ]);
  });

  it("estimates a year with nothing paid from last year's latest cuota", () => {
    const uf = (ymd: string) => (ymd < "2026-01-01" ? 38_000 : 40_000);
    const items = contribucionesUpcomingItems(place, lastYear, "2026-01-10", "2026-06", uf);
    expect(items.map((i) => [i.due_iso, i.amount, i.estimated, i.overdue])).toEqual([
      ["2026-04-30", Math.round(90_000 * (40_000 / 38_000)), true, false],
      ["2026-06-30", Math.round(90_000 * (40_000 / 38_000)), true, false],
    ]);
  });

  it("reads only bill rows in a due month as cuotas", () => {
    const paid = [
      ...lastYear,
      { spent_on: "2026-01-31", amount: 1_850 },
      { spent_on: "2026-04-30", amount: 79_010 },
      { spent_on: "2026-05-31", amount: 37_415 },
    ];
    const items = contribucionesUpcomingItems(place, paid, "2026-05-10", "2026-06", flatUf);
    expect(items.map((i) => [i.cuota, i.amount, i.estimated])).toEqual([[2, 79_010, false]]);
  });

  it("refuses two bill rows paying one cuota", () => {
    const paid = [...lastYear, { spent_on: "2026-04-30", amount: 79_010 }, { spent_on: "2026-04-30", amount: 79_010 }];
    expect(() => contribucionesUpcomingItems(place, paid, "2026-05-10", "2026-06", flatUf)).toThrow(/two bill rows pay cuota 1 of 2026/);
  });

  it("keeps this year's unpaid cuotas past their date, overdue", () => {
    const items = contribucionesUpcomingItems(place, lastYear, "2026-07-01", "2026-07", flatUf);
    expect(items.map((i) => [i.cuota, i.overdue])).toEqual([
      [1, true],
      [2, true],
    ]);
  });

  it("shows nothing for a property with no contribuciones on record", () => {
    expect(contribucionesUpcomingItems(place, [], TODAY, HORIZON_END, flatUf)).toEqual([]);
  });
});

describe("declared payments: matching", () => {
  // The UF is 40.000 until 2026-09-05 and 40.500 from the 6th; the 0,5 UF insurance costs 20.250 from then on.
  const ufOn = (ymd: string) => (ymd >= "2026-09-06" ? 40_500 : 40_000);
  const UF_KNOWN_THROUGH = "2026-10-31";
  const HORIZON_END = "2027-03-31";

  const insurance: RecurringEntry = {
    id: 1,
    name: "Seguro auto",
    detail: null,
    manual: false,
    frequency: "monthly",
    due_month: null,
    due_day: 6,
    amount: 0.5,
    currency: "uf",
    patterns: ["PENDING NAME", "SETTLED NAME"],
    match_days_before: 14,
    match_days_after: 7,
    amount_tolerance_pct: 1,
    created_at: "2026-01-01 00:00:00",
  };
  const line = (ref: string, purchase_on: string, merchant: string, amount_clp: number): RecurringLine => ({
    ref,
    purchase_on,
    merchant,
    display_merchant: null,
    amount_clp,
  });
  const model = (entries: RecurringEntry[], lines: RecurringLine[], todayYmd: string) =>
    matchRecurringPayments({ entries, lines, todayYmd, horizonEndYmd: HORIZON_END, ufOn, ufKnownThrough: UF_KNOWN_THROUGH });
  const occurrenceDue = (occs: ReturnType<typeof matchRecurringPayments>, due: string) => {
    const found = occs.find((o) => o.entry.id === 1 && o.due_iso === due);
    if (!found) throw new Error(`no occurrence due ${due}`);
    return found;
  };

  it("a UF entry is paid by its pending listing three days before the posting, priced at the posting day's UF", () => {
    const occs = model([insurance], [line("cc|pending", "2026-09-03", "PENDING NAME 1234", 20_250)], "2026-09-04");
    expect(occurrenceDue(occs, "2026-09-06")).toMatchObject({
      status: "paid",
      amount_clp: 20_250,
      estimated: false,
      matched: { ref: "cc|pending", purchase_on: "2026-09-03" },
    });
  });

  it("the settled posting, nearer the due day, is the line that pays when both are listed", () => {
    const occs = model(
      [insurance],
      [line("cc|pending", "2026-09-03", "PENDING NAME 1234", 20_250), line("cc|settled", "2026-09-06", "SETTLED NAME", 20_250)],
      "2026-09-20"
    );
    expect(occurrenceDue(occs, "2026-09-06").matched?.ref).toBe("cc|settled");
  });

  it("a line with the wrong amount does not pay the occurrence; the unpaid UF cuota is overdue at the UF of its day", () => {
    const occs = model([insurance], [line("cc|wrong", "2026-10-03", "PENDING NAME", 12_345)], "2026-10-20");
    expect(occurrenceDue(occs, "2026-10-06")).toMatchObject({ status: "overdue", matched: null, amount_clp: 20_250, estimated: false });
  });

  describe("yearly two-cuota entry (same name, same merchant)", () => {
    const cuota = (id: number, detail: string, due_month: number): RecurringEntry => ({
      id,
      name: "Permiso de circulación",
      detail,
      manual: true,
      frequency: "yearly",
      due_month,
      due_day: 31,
      amount: 180_000,
      currency: "clp",
      patterns: ["MUNICIPALIDAD DE MAIPU"],
      match_days_before: 14,
      match_days_after: 7,
      amount_tolerance_pct: 10,
      created_at: "2025-01-01 00:00:00",
    });
    const cuota1 = cuota(10, "1ª cuota", 3);
    const cuota2 = cuota(11, "2ª cuota", 8);
    const muni = (purchase_on: string, amount_clp: number) =>
      line(`cc|${purchase_on}`, purchase_on, "MUNICIPALIDAD DE MAIPU", amount_clp);
    const due = (occs: ReturnType<typeof matchRecurringPayments>, id: number, iso: string) => {
      const found = occs.find((o) => o.entry.id === id && o.due_iso === iso);
      if (!found) throw new Error(`no occurrence ${id} due ${iso}`);
      return found;
    };

    it("cuota 2 takes the amount cuota 1 was paid, the same year; before any payment the stated amount", () => {
      const unpaid = model([cuota1, cuota2], [], "2026-07-01");
      expect(due(unpaid, 10, "2026-03-31")).toMatchObject({ status: "overdue", amount_clp: 180_000, estimated: true });
      expect(due(unpaid, 11, "2026-08-31")).toMatchObject({ status: "upcoming", amount_clp: 180_000, estimated: true });

      const cuota1Paid = model([cuota1, cuota2], [muni("2026-03-25", 195_000)], "2026-07-01");
      expect(due(cuota1Paid, 10, "2026-03-31")).toMatchObject({ status: "paid", amount_clp: 195_000, estimated: false });
      expect(due(cuota1Paid, 11, "2026-08-31")).toMatchObject({ status: "upcoming", amount_clp: 195_000, estimated: true });
      // Next year's cuota 1 is priced from this year's cuota 1, its own last payment.
      expect(due(cuota1Paid, 10, "2027-03-31")).toMatchObject({ amount_clp: 195_000 });
    });

    it("a payment in cuota 2's window pays it when its amount is within the tolerance", () => {
      const occs = model([cuota1, cuota2], [muni("2026-03-25", 195_000), muni("2026-08-28", 197_000)], "2026-09-01");
      expect(due(occs, 11, "2026-08-31")).toMatchObject({ status: "paid", amount_clp: 197_000, matched: { ref: "cc|2026-08-28" } });
    });

    it("a whole-year permit paid in March pays cuota 1 and covers cuota 2; a first cuota does not", () => {
      const permit = (purchase_on: string, amount_clp: number, covers_through: string): RecurringLine => ({
        ...muni(purchase_on, amount_clp),
        covers_through,
      });
      const whole = model([cuota1, cuota2], [permit("2026-03-25", 390_000, "2027-03-31")], "2026-07-01");
      expect(due(whole, 10, "2026-03-31")).toMatchObject({ status: "paid", amount_clp: 390_000 });
      expect(due(whole, 11, "2026-08-31")).toMatchObject({ status: "covered", matched: null });
      // Next year's cuota 1 is due again: the permit expires on its due day.
      expect(due(whole, 10, "2027-03-31").status).toBe("upcoming");

      const first = model([cuota1, cuota2], [permit("2026-03-25", 195_000, "2026-08-31")], "2026-07-01");
      expect(due(first, 11, "2026-08-31")).toMatchObject({ status: "upcoming", amount_clp: 195_000 });
    });

    it("a sibling paid in another year does not set the amount; a charge outside the window does not match", () => {
      const otherYear = model([cuota1, cuota2], [muni("2025-03-25", 170_000)], "2026-07-01");
      expect(due(otherYear, 11, "2026-08-31")).toMatchObject({ amount_clp: 180_000, estimated: true, status: "upcoming" });

      // 21 days before the 31st of March: outside the 14-day window before.
      const early = model([cuota1, cuota2], [muni("2026-03-10", 180_000)], "2026-07-01");
      expect(due(early, 10, "2026-03-31")).toMatchObject({ status: "overdue", matched: null });
    });
  });

  it("automaticRecurringMatchForLine names the automatic entry a line fits, and nothing else", () => {
    const occs = model([insurance], [], "2026-10-20");
    expect(automaticRecurringMatchForLine(line("x", "2026-09-03", "PENDING NAME 1234", 20_250), occs, ufOn)?.entry.id).toBe(1);
    expect(automaticRecurringMatchForLine(line("x", "2026-09-03", "CONVENIO OTRO", 20_250), occs, ufOn)).toBeNull();
    expect(automaticRecurringMatchForLine(line("x", "2026-09-03", "PENDING NAME 1234", 40_000), occs, ufOn)).toBeNull();
  });
});

describe("groupUpcomingByMonth", () => {
  const it_ = (key: string, due_iso: string, amount: number, overdue = false): UpcomingPaymentItem => ({
    key,
    kind: "recurring",
    name: key,
    due_iso,
    due_kind: "by",
    amount,
    bounds_clp: null,
    account_id: null,
    color_rgb: null,
    estimated: false,
    overdue,
    cuota: null,
    cuota_count: null,
    bill_month: null,
    card: null,
    detail: null,
    wip: false,
    route_path: null,
  });

  it("groups by due month, overdue in the current month first, drops what is past the horizon", () => {
    const months = groupUpcomingByMonth(
      [it_("b", "2026-11-20", 2), it_("late", "2026-10-31", 5, true), it_("a", "2026-11-10", 1), it_("far", "2027-06-01", 9)],
      TODAY,
      6
    );
    expect(months.map((m) => [m.pay_month, m.items.map((i) => i.key)])).toEqual([["2026-11", ["late", "a", "b"]]]);
  });

  it("adds each amount in the display unit: pesos as they are, euros at the day's rate", () => {
    const restore = snapshotTables(["eur_daily", "fx_rates"]);
    try {
      db.prepare(`DELETE FROM eur_daily`).run();
      db.prepare(`DELETE FROM fx_rates WHERE base = 'eur' OR quote = 'eur'`).run();
      db.prepare(`INSERT OR REPLACE INTO eur_daily (date, clp_per_eur) VALUES (?, 1000)`).run("2026-10-30");
      const months = groupUpcomingByMonth([it_("a", "2026-11-10", 2000), { ...it_("m", "2026-11-11", 3000), bounds_clp: { min: 3000, max: 5000 } }], TODAY, 6);
      const clp = upcomingMonthsInUnit(months, "clp", TODAY);
      expect(clp[0]!.total_in_unit).toBe(5000);
      expect(clp[0]!.items.map((i) => i.amount_in_unit)).toEqual([2000, 3000]);
      // A day before Chile today reads the stored rate on or before it (TODAY is in the past here).
      const eur = upcomingMonthsInUnit(months, "eur", TODAY);
      expect(eur[0]!.items.map((i) => [i.amount_in_unit, i.bounds_in_unit])).toEqual([
        [2, null],
        [3, { min: 3, max: 5 }],
      ]);
      expect(eur[0]!.total_in_unit).toBe(5);
      // Each converted figure is rounded to the unit's smallest coin, and the total is their sum.
      const odd = upcomingMonthsInUnit(groupUpcomingByMonth([it_("a", "2026-11-10", 1234), it_("b", "2026-11-11", 2345)], TODAY, 6), "eur", TODAY);
      expect(odd[0]!.items.map((i) => i.amount_in_unit)).toEqual([1.23, 2.35]);
      expect(odd[0]!.total_in_unit).toBe(3.58);
      // Served, each bill is a money value in the currency it is stated in, the month's total in the unit.
      const [served] = upcomingPaymentsDtoMonths(eur);
      expect(served!.total).toBe(5);
      expect(served!.items.map((i) => [i.amount, i.bounds])).toEqual([
        [{ value: 2000, currency: "clp" }, null],
        [
          { value: 3000, currency: "clp" },
          { min: { value: 3000, currency: "clp" }, max: { value: 5000, currency: "clp" }, min_in_unit: 3, max_in_unit: 5 },
        ],
      ]);
    } finally {
      restore();
    }
  });

  it("marks a payment due today or tomorrow, never an overdue one", () => {
    const months = groupUpcomingByMonth(
      [it_("today", TODAY, 1), it_("tomorrow", "2026-11-03", 1), it_("later", "2026-11-04", 1), it_("late", "2026-11-01", 1, true)],
      TODAY,
      6
    );
    expect(Object.fromEntries(months[0]!.items.map((i) => [i.key, i.due_soon]))).toEqual({
      late: null,
      today: "today",
      tomorrow: "tomorrow",
      later: null,
    });
  });
});

describe("buildUpcomingPayments", () => {
  it("builds from the test database: months in order, each total the sum of its items in the unit", () => {
    const block = buildUpcomingPayments(TODAY);
    expect(block.unit).toBe("clp");
    const months = block.months.map((m) => m.pay_month);
    expect(months).toEqual([...months].sort());
    for (const m of block.months) {
      // The total adds the bills in the unit: a peso bill as it is, a card's foreign part at today's mid.
      expect(m.total).toBe(m.items.reduce((a, i) => a + i.amount_in_unit!, 0));
      for (const i of m.items) if (i.card == null) expect(i.amount_in_unit).toBe(i.amount!.value);
    }
  });

  it("in dollars and euros a month's total is its items converted at today's mid, summed", () => {
    for (const unit of ["usd", "eur"] as const) {
      const block = buildUpcomingPayments(TODAY, unit);
      expect(block.unit).toBe(unit);
      const pesos = buildUpcomingPayments(TODAY);
      expect(block.months.map((m) => m.pay_month)).toEqual(pesos.months.map((m) => m.pay_month));
      for (const m of block.months) {
        expect(m.total).toBe(roundToCurrency(m.items.reduce((a, i) => a + i.amount_in_unit!, 0), unit));
        // The rows keep the currency each bill is stated in.
        const same = pesos.months.find((p) => p.pay_month === m.pay_month)!;
        expect(m.items.map((i) => i.amount)).toEqual(same.items.map((i) => i.amount));
      }
    }
  });

  it("serves exactly the collected items, grouped and converted: collect, group, convert", () => {
    const collected = collectUpcomingPaymentItems(TODAY, upcomingPaymentsHorizonEndMonth(TODAY), ufProjector());
    for (const unit of ["clp", "usd"] as const) {
      const block = buildUpcomingPayments(TODAY, unit);
      expect(block.months).toEqual(
        upcomingPaymentsDtoMonths(upcomingMonthsInUnit(groupUpcomingByMonth(collected.items, TODAY), unit, TODAY))
      );
      expect(block.automatic_recurring.map((o) => o.key)).toEqual(collected.automatic.map((o) => o.key));
    }
  });
});

describe("an open facturación's pay-by", () => {
  it("is listed only once its close date has passed: hidden through the close day, shown the day after", () => {
    const open = { is_open_month: true, close_date_iso: "2026-12-22" };
    expect(cardPayByListed(open, "2026-12-21")).toBe(false);
    expect(cardPayByListed(open, "2026-12-22")).toBe(false);
    // An estimated close still reads open after its day: its pay-by shows from the day after.
    expect(cardPayByListed(open, "2026-12-23")).toBe(true);
    expect(cardPayByListed({ is_open_month: false, close_date_iso: "2026-11-22" }, "2026-12-02")).toBe(true);
  });

  it("leaves the open facturación out of the items, and so out of every month's total, until its close passes", () => {
    const today = chileCalendarTodayYmd();
    const keys = new Set(collectUpcomingPaymentItems(today, upcomingPaymentsHorizonEndMonth(today), ufProjector()).items.map((i) => i.key));
    let hidden = 0;
    for (const m of buildDashboardCcUpcomingPayments().months) {
      for (const p of m.payments) {
        const key = `card|${p.account_id}|${p.row.billing_month}`;
        const listed = !p.row.is_open_month || p.row.close_date_iso < today;
        if (!listed) hidden += 1;
        expect(keys.has(key), key).toBe(listed);
      }
    }
    // The fixture cards have an open facturación owing something: the rule is exercised.
    expect(hidden).toBeGreaterThan(0);
  });
});
