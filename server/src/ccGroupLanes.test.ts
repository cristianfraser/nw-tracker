import { describe, expect, it } from "vitest";
import { billingCurrencyConverter, type CcGlance } from "./ccGlance.js";
import {
  ccGroupLanesFromInputs,
  ccGroupLanesResponse,
  lanePaymentsOfUpcomingRows,
  type CcGroupLaneCardInput,
  type CcGroupLanesUnit,
} from "./ccGroupLanes.js";
import { facturacionRowFigures, type CcFacturacionRow } from "./ccBillingViews.js";
import { upcomingPaymentRows } from "./dashboardCcUpcomingPayments.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { roundToCurrency } from "./displayUnits.js";
import { convertCurrency } from "./rates.js";

const LIABILITIES_CREDIT_CARD = "liabilities_credit_card";

const TODAY = "2026-11-24";

/** A synthetic card glance: only the fields the lanes read. */
function glance(over: Partial<CcGlance> & Pick<CcGlance, "open" | "previous" | "sides">): CcGlance {
  return { billing_currency: "clp", total_owed: null, ...over };
}

/** A payment as the lanes take it, before {@link card} names it by its card's frame. */
type Pay = Omit<CcGroupLaneCardInput["payments"][number], "currency">;
const pay = (billing_month: string, pay_by_iso: string, amount: number, is_open_month: boolean, overdue = false): Pay => ({
  billing_month,
  pay_by_iso,
  amount,
  is_open_month,
  overdue,
});

function card(
  accountId: number,
  g: CcGlance,
  payments: Pay[],
  payBy: Record<string, string>,
  cuotaMonths: CcGroupLaneCardInput["cuotaMonths"] = []
): CcGroupLaneCardInput {
  return {
    accountId,
    name: `test card ${accountId}`,
    colorRgb: "10,20,30",
    glance: g,
    payments: payments.map((p) => ({ ...p, currency: g.billing_currency })),
    openPayByIso: payBy[g.open.billing_month]!,
    payByIso: (m) => {
      const iso = payBy[m];
      if (!iso) throw new Error(`no pay-by for ${m}`);
      return iso;
    },
    cuotaMonths,
  };
}

/**
 * Stand-in rates: units of the display unit per unit of the frame (pesos 1, a dollar 950 pesos, a
 * euro 1 045 pesos), so every expected figure is checkable by hand.
 */
const PESOS_PER: Record<string, number> = { clp: 1, usd: 950, eur: 1045 };
function unitRates(unit: string): CcGroupLanesUnit {
  return {
    unit,
    midToUnit: (amount, from) => {
      if (from === unit) throw new Error(`asked to convert ${from} into itself`);
      return (amount * PESOS_PER[from]!) / PESOS_PER[unit]!;
    },
    debtToUnit: (qty, currency) => {
      if (currency === unit) return qty;
      return (qty * PESOS_PER[currency]!) / PESOS_PER[unit]!;
    },
  };
}
const CLP = unitRates("clp");

const side = (currency: string, used: number, total: number | null, segments: CcGlance["sides"][number]["segments"] = null) => ({
  currency,
  used,
  total,
  free: total == null ? null : total - used,
  used_share: 0,
  segments,
  bracket: null,
});

// Card 1: the November bill still owes 400 000 (pesos and dollars, as «Próximos pagos» values them);
// the open December bill is 50 000 gross but owes 30 000 after a refund the closed bill used.
const owing = card(
  1,
  glance({
    open: { billing_month: "2026-12", total: 50_000, amounts: [], close_iso: "2026-12-22", days_to_close: 28 },
    previous: { billing_month: "2026-11", total: 420_000, paid: false, owed: [], pay_by_iso: "2026-12-10", days_to_pay_by: 16, is_provisional_close: false },
    sides: [
      side("clp", 350_000, 1_000_000, [
        { kind: "previous", billing_month: "2026-11", amount: 300_000, share: 0 },
        { kind: "purchases", billing_month: "2026-12", amount: 50_000, share: 0 },
      ]),
      side("usd", 100, 1_000),
    ],
    total_owed: 450_000,
  }),
  [pay("2026-11", "2026-12-10", 400_000, false), pay("2026-12", "2027-01-11", 30_000, true)],
  { "2026-11": "2026-12-10", "2026-12": "2027-01-11" },
  []
);

// Card 2: last bill paid; the open bill with its own cuota; two later facturaciones of cuotas whose
// billed amounts (interest included) differ from the principal segments.
const paid = card(
  2,
  glance({
    open: { billing_month: "2026-11", total: 80_000, amounts: [], close_iso: "2026-11-25", days_to_close: 1 },
    previous: { billing_month: "2026-10", total: 200_000, paid: true, owed: [], pay_by_iso: "2026-11-10", days_to_pay_by: -14, is_provisional_close: false },
    sides: [
      side("clp", 140_000, null, [
        { kind: "purchases", billing_month: "2026-11", amount: 60_000, share: 0 },
        { kind: "cuotas", billing_month: "2026-11", amount: 20_000, share: 0 },
        { kind: "cuotas", billing_month: "2026-12", amount: 20_000, share: 0 },
        { kind: "cuotas", billing_month: "2027-01", amount: 40_000, share: 0 },
      ]),
    ],
  }),
  [pay("2026-11", "2026-12-09", 80_000, true)],
  { "2026-11": "2026-12-09", "2026-12": "2027-01-11", "2027-01": "2027-02-10" },
  [
    { month: "2026-11", total: 22_000, pay_by_date: "2026-12-09" },
    { month: "2026-12", total: 22_000, pay_by_date: "2027-01-11" },
    { month: "2027-01", total: 43_000, pay_by_date: "2027-02-10" },
  ]
);

// Card 3: owes nothing anywhere (an empty open cycle, last bill paid).
const idle = card(
  3,
  glance({
    open: { billing_month: "2026-12", total: 0, amounts: [], close_iso: "2026-12-05", days_to_close: 11 },
    previous: { billing_month: "2026-11", total: 10_000, paid: true, owed: [], pay_by_iso: "2026-11-20", days_to_pay_by: -4, is_provisional_close: false },
    sides: [side("clp", 0, 500_000, [])],
  }),
  [],
  { "2026-12": "2026-12-21" }
);

describe("ccGroupLanesFromInputs", () => {
  const out = ccGroupLanesFromInputs([idle, paid, owing], CLP, TODAY);

  it("takes each payment from «Próximos pagos»' rows, not the open bill's gross total", () => {
    const c1 = out.cards.find((c) => c.account_id === 1)!;
    expect(c1.events.map((e) => [e.kind, e.iso, e.amount])).toEqual([
      ["pay_by", "2026-12-10", 400_000],
      ["close", "2026-12-22", 50_000],
      ["pay_by", "2027-01-11", 30_000],
    ]);
    expect(c1.next_payment).toMatchObject({ billing_month: "2026-11", amount: 400_000, estimate: false });
  });

  it("orders cards by next payment, an idle card last with none and no pay-by on its lane", () => {
    expect(out.cards.map((c) => c.account_id)).toEqual([2, 1, 3]);
    const c3 = out.cards[2]!;
    expect(c3.next_payment).toBeNull();
    expect(c3.events.map((e) => e.kind)).toEqual(["close"]);
    expect(out.total.next_payment).toMatchObject({ account_id: 2, pay_by_iso: "2026-12-09", amount: 80_000, estimate: true });
  });

  it("keeps each lane in its frame, with no value in the unit when the unit is the frame", () => {
    expect(out.unit).toBe("clp");
    const c1 = out.cards.find((c) => c.account_id === 1)!;
    expect(c1).toMatchObject({ billing_currency: "clp", owed_total: 450_000, owed_in_unit: null });
    expect(out.cards.every((c) => c.owed_in_unit == null)).toBe(true);
  });

  it("totals owed per currency and in the billing currency; cupo only when every card has one", () => {
    expect(out.total.owed).toEqual([
      { currency: "clp", amount: 490_000 },
      { currency: "usd", amount: 100 },
    ]);
    expect(out.total.owed_total).toBe(590_000);
    expect(out.total.cuotas_ahead).toBe(80_000);
    expect(out.total.cupo).toBeNull();
  });

  it("puts payments and the later facturaciones' billed cuotas on their pay months", () => {
    expect(out.upcoming_months).toEqual([
      {
        month: "2026-12",
        total: 480_000,
        parts: [
          { account_id: 2, kind: "open", amount: 80_000, currency: "clp", amount_in_unit: 80_000 },
          { account_id: 1, kind: "billed", amount: 400_000, currency: "clp", amount_in_unit: 400_000 },
        ],
        by_card: [
          { account_id: 2, amount: 80_000, currency: "clp", amount_in_unit: 80_000, estimate: true },
          { account_id: 1, amount: 400_000, currency: "clp", amount_in_unit: 400_000, estimate: false },
        ],
      },
      {
        month: "2027-01",
        total: 52_000,
        parts: [
          { account_id: 2, kind: "cuotas", amount: 22_000, currency: "clp", amount_in_unit: 22_000 },
          { account_id: 1, kind: "open", amount: 30_000, currency: "clp", amount_in_unit: 30_000 },
        ],
        by_card: [
          { account_id: 2, amount: 22_000, currency: "clp", amount_in_unit: 22_000, estimate: false },
          { account_id: 1, amount: 30_000, currency: "clp", amount_in_unit: 30_000, estimate: true },
        ],
      },
      {
        month: "2027-02",
        total: 43_000,
        parts: [{ account_id: 2, kind: "cuotas", amount: 43_000, currency: "clp", amount_in_unit: 43_000 }],
        by_card: [{ account_id: 2, amount: 43_000, currency: "clp", amount_in_unit: 43_000, estimate: false }],
      },
    ]);
  });

  it("counts an overdue bill in the current month", () => {
    const late = card(
      4,
      glance({
        open: { billing_month: "2026-12", total: 0, amounts: [], close_iso: "2026-12-15", days_to_close: 21 },
        previous: { billing_month: "2026-10", total: 90_000, paid: false, owed: [], pay_by_iso: "2026-10-30", days_to_pay_by: -25, is_provisional_close: false },
        sides: [side("clp", 90_000, 500_000, [{ kind: "previous", billing_month: "2026-10", amount: 90_000, share: 0 }])],
      }),
      [pay("2026-10", "2026-10-30", 90_000, false, true)],
      { "2026-12": "2027-01-05" }
    );
    const r = ccGroupLanesFromInputs([late], CLP, TODAY);
    expect(r.upcoming_months).toEqual([
      {
        month: "2026-11",
        total: 90_000,
        parts: [{ account_id: 4, kind: "billed", amount: 90_000, currency: "clp", amount_in_unit: 90_000 }],
        by_card: [{ account_id: 4, amount: 90_000, currency: "clp", amount_in_unit: 90_000, estimate: false }],
      },
    ]);
    expect(r.cards[0]!.next_payment).toMatchObject({ days: -25 });
  });

  it("a group with no billing card is an empty payload", () => {
    const r = ccGroupLanesFromInputs([], CLP, TODAY);
    expect(r.cards).toEqual([]);
    expect(r.upcoming_months).toEqual([]);
    expect(r.total.next_payment).toBeNull();
  });

  it("in dollars: each lane stays in pesos, the sums are each card converted at today's mid", () => {
    // Every card bills in pesos; the unit is dollars (950 pesos each).
    const usd = ccGroupLanesFromInputs([idle, paid, owing], unitRates("usd"), TODAY);
    expect(usd.unit).toBe("usd");
    const c1 = usd.cards.find((c) => c.account_id === 1)!;
    // The lane is the same as in pesos; only the value beside it is the unit's.
    expect(c1).toMatchObject({ billing_currency: "clp", owed_total: 450_000, owed_in_unit: roundCents(350_000 / 950 + 100), cuotas_ahead: 0 });
    expect(c1.next_payment).toMatchObject({ amount: 400_000 });
    expect(usd.cards.find((c) => c.account_id === 2)!.owed_in_unit).toBe(roundCents(140_000 / 950));
    // Owed: each card's owed sides in the unit, summed.
    expect(usd.total.owed_total).toBe(roundCents(140_000 / 950) + roundCents(350_000 / 950 + 100) + 0);
    // …which is every lane's sides converted one by one.
    const sidesInUsd = [idle, paid, owing].flatMap((c) => c.glance.sides.filter((s) => s.currency === "clp" || s.used !== 0));
    expect(usd.total.owed_total).toBeCloseTo(sidesInUsd.reduce((a, s) => a + unitRates("usd").debtToUnit(s.used, s.currency), 0), 1);
    expect(usd.total.owed).toEqual(out.total.owed);
    expect(usd.total.cuotas_ahead).toBe(roundCents(80_000 / 950));
    expect(usd.total.next_payment).toMatchObject({ account_id: 2, amount: roundCents(80_000 / 950) });
    expect(usd.upcoming_months[0]).toMatchObject({
      month: "2026-12",
      total: roundCents(roundCents(80_000 / 950) + roundCents(400_000 / 950)),
      by_card: [
        { account_id: 2, amount: 80_000, currency: "clp", amount_in_unit: roundCents(80_000 / 950), estimate: true },
        { account_id: 1, amount: 400_000, currency: "clp", amount_in_unit: roundCents(400_000 / 950), estimate: false },
      ],
    });
  });

  it("in euros: the month totals are each card's part at today's mid", () => {
    const eur = ccGroupLanesFromInputs([idle, paid, owing], unitRates("eur"), TODAY);
    expect(eur.unit).toBe("eur");
    expect(eur.total.owed_total).toBe(roundCents(140_000 / 1045) + roundCents(445_000 / 1045));
    expect(eur.upcoming_months.map((m) => [m.month, m.total])).toEqual([
      ["2026-12", roundCents(roundCents(80_000 / 1045) + roundCents(400_000 / 1045))],
      ["2027-01", roundCents(roundCents(22_000 / 1045) + roundCents(30_000 / 1045))],
      ["2027-02", roundCents(43_000 / 1045)],
    ]);
  });

  it("cards that bill in pesos, dollars and euros: each lane native, the sums in each unit", () => {
    const dollarCard = card(
      5,
      glance({
        billing_currency: "usd",
        open: { billing_month: "2026-12", total: 120, amounts: [], close_iso: "2026-12-20", days_to_close: 26 },
        previous: { billing_month: "2026-11", total: 300, paid: false, owed: [], pay_by_iso: "2026-12-05", days_to_pay_by: 11, is_provisional_close: false },
        sides: [side("usd", 420, 2_000, [{ kind: "previous", billing_month: "2026-11", amount: 300, share: 0 }, { kind: "purchases", billing_month: "2026-12", amount: 120, share: 0 }])],
      }),
      [pay("2026-11", "2026-12-05", 300, false), pay("2026-12", "2027-01-05", 120, true)],
      { "2026-11": "2026-12-05", "2026-12": "2027-01-05" },
      []
    );
    const euroCard = card(
      6,
      glance({
        billing_currency: "eur",
        open: { billing_month: "2026-12", total: 50.5, amounts: [], close_iso: "2026-12-18", days_to_close: 24 },
        previous: null,
        sides: [side("eur", 50.5, 1_000, [{ kind: "purchases", billing_month: "2026-12", amount: 50.5, share: 0 }])],
      }),
      [pay("2026-12", "2027-01-08", 50.5, true)],
      { "2026-12": "2027-01-08" },
      []
    );
    const pesoCard = card(
      7,
      glance({
        open: { billing_month: "2026-12", total: 95_000, amounts: [], close_iso: "2026-12-22", days_to_close: 28 },
        previous: null,
        sides: [side("clp", 95_000, 1_000_000, [{ kind: "purchases", billing_month: "2026-12", amount: 95_000, share: 0 }])],
      }),
      [pay("2026-12", "2027-01-11", 95_000, true)],
      { "2026-12": "2027-01-11" }
    );

    const inPesos = ccGroupLanesFromInputs([pesoCard, dollarCard, euroCard], CLP, TODAY);
    // Each lane in its own frame, whatever the unit.
    expect(inPesos.cards.map((c) => [c.account_id, c.billing_currency, c.owed, c.owed_total, c.owed_in_unit])).toEqual([
      // The value in the unit is the lane's own sides at the debt rate (the stand-in rates here).
      [5, "usd", [{ currency: "usd", amount: 420 }], 420, 420 * 950],
      [6, "eur", [{ currency: "eur", amount: 50.5 }], 50.5, Math.round(50.5 * 1045)],
      [7, "clp", [{ currency: "clp", amount: 95_000 }], 95_000, null],
    ]);
    expect(inPesos.cards[0]!.events.map((e) => e.amount)).toEqual([300, 120, 120]);
    // Owed: the peso card's frame total, the others' sides in pesos.
    expect(inPesos.total.owed_total).toBe(95_000 + 420 * 950 + Math.round(50.5 * 1045));
    // Owed per currency: summed natively, never across currencies.
    expect(inPesos.total.owed).toEqual([
      { currency: "usd", amount: 420 },
      { currency: "eur", amount: 50.5 },
      { currency: "clp", amount: 95_000 },
    ]);
    expect(inPesos.total.cupo).toEqual({
      used: 420 * 950 + Math.round(50.5 * 1045) + 95_000,
      total: 2_000 * 950 + 1_000 * 1045 + 1_000_000,
      used_share: (420 * 950 + Math.round(50.5 * 1045) + 95_000) / (2_000 * 950 + 1_000 * 1045 + 1_000_000),
    });
    const jan = inPesos.upcoming_months.find((m) => m.month === "2027-01")!;
    expect(jan.by_card).toEqual([
      { account_id: 5, amount: 120, currency: "usd", amount_in_unit: 114_000, estimate: true },
      { account_id: 6, amount: 50.5, currency: "eur", amount_in_unit: Math.round(50.5 * 1045), estimate: true },
      { account_id: 7, amount: 95_000, currency: "clp", amount_in_unit: 95_000, estimate: true },
    ]);
    expect(jan.total).toBe(114_000 + Math.round(50.5 * 1045) + 95_000);

    const inDollars = ccGroupLanesFromInputs([pesoCard, dollarCard, euroCard], unitRates("usd"), TODAY);
    // The dollar card is never converted: its frame total is the unit's figure and the lane needs no «≈».
    expect(inDollars.cards[0]).toMatchObject({ account_id: 5, owed_in_unit: null, owed_total: 420 });
    expect(inDollars.total.next_payment).toMatchObject({ account_id: 5, amount: 300 });
    const janUsd = inDollars.upcoming_months.find((m) => m.month === "2027-01")!;
    expect(janUsd.by_card.map((b) => b.amount_in_unit)).toEqual([120, roundCents((50.5 * 1045) / 950), roundCents(95_000 / 950)]);
    expect(janUsd.total).toBe(roundCents(120 + roundCents((50.5 * 1045) / 950) + roundCents(95_000 / 950)));

    const inEuros = ccGroupLanesFromInputs([pesoCard, dollarCard, euroCard], unitRates("eur"), TODAY);
    expect(inEuros.cards[1]).toMatchObject({ account_id: 6, owed_in_unit: null });
    expect(inEuros.total.cuotas_ahead).toBe(0);
    expect(inEuros.upcoming_months.find((m) => m.month === "2026-12")!.by_card).toEqual([
      { account_id: 5, amount: 300, currency: "usd", amount_in_unit: roundCents((300 * 950) / 1045), estimate: false },
    ]);
  });

  it("a dollar card's payments are its «Próximos pagos» rows in dollars, never converted again", () => {
    // The rows of a card billed in dollars with a euro side, as «Próximos pagos» builds them: the
    // euros at today's mid in dollars (1,1), everything in the card's frame.
    const fact = (over: Partial<CcFacturacionRow> & Pick<CcFacturacionRow, "billing_month">): CcFacturacionRow => ({
      close_date: "",
      close_date_iso: `${over.billing_month}-24`,
      pay_by: null,
      pay_by_iso: null,
      pay_by_source: null,
      facturado: null,
      facturado_other_streams: [],
      facturado_total: null,
      cuota_a_pagar: null,
      deuda_en_cuotas: null,
      is_open_month: false,
      is_provisional_close: false,
      is_next_cycle: false,
      close_date_source: "statement",
      provisional_estimate_total: null,
      ...over,
    });
    const eur = (amount: number) => [{ currency: "eur", amount, billing_amount: amount * 1.1, rate: 1.1, rate_source: null }];
    const open = fact({ billing_month: "2026-12", close_date_iso: "2026-12-20", pay_by_iso: "2027-01-05", pay_by_source: "derived", facturado: 120, facturado_other_streams: eur(0), facturado_total: 120, is_open_month: true });
    const rows = upcomingPaymentRows(
      [
        fact({ billing_month: "2026-11", close_date_iso: "2026-11-20", pay_by_iso: "2026-12-05", pay_by_source: "statement", facturado: 200, facturado_other_streams: eur(100), facturado_total: 310 }),
        open,
      ],
      { paid: { usd: [], eur: [] }, open_credits: { usd: 0, eur: 0 }, open_net: facturacionRowFigures(open, "usd") },
      TODAY,
      "usd",
      () => 1.1
    );
    const dollarCard = card(
      8,
      glance({
        billing_currency: "usd",
        open: { billing_month: "2026-12", total: 120, amounts: [], close_iso: "2026-12-20", days_to_close: 26 },
        previous: { billing_month: "2026-11", total: 310, paid: false, owed: [], pay_by_iso: "2026-12-05", days_to_pay_by: 11, is_provisional_close: false },
        sides: [side("usd", 320, 2_000, [{ kind: "previous", billing_month: "2026-11", amount: 200, share: 0 }, { kind: "purchases", billing_month: "2026-12", amount: 120, share: 0 }]), side("eur", 100, null)],
      }),
      [],
      { "2026-11": "2026-12-05", "2026-12": "2027-01-05" }
    );
    const withRows = { ...dollarCard, payments: lanePaymentsOfUpcomingRows(rows) };
    // In dollars nothing converts: the unit's conversion throws if it is asked for a dollar amount.
    const inDollars = ccGroupLanesFromInputs([withRows], unitRates("usd"), TODAY);
    expect(inDollars.cards[0]!.events.filter((e) => e.kind === "pay_by").map((e) => [e.billing_month, e.amount])).toEqual([
      ["2026-11", 310],
      ["2026-12", 120],
    ]);
    expect(inDollars.upcoming_months.flatMap((m) => m.by_card.map((b) => [m.month, b.amount, b.currency, b.amount_in_unit]))).toEqual([
      ["2026-12", 310, "usd", 310],
      ["2027-01", 120, "usd", 120],
    ]);
    // In pesos each dollar amount converts once, at today's mid.
    const inPesos = ccGroupLanesFromInputs([withRows], CLP, TODAY);
    expect(inPesos.upcoming_months.map((m) => m.total)).toEqual([310 * 950, 120 * 950]);
    // A payment labelled in another currency than the card's frame (pesos on a dollar card) is refused.
    const pesoRows = lanePaymentsOfUpcomingRows(rows).map((r) => ({ ...r, currency: "clp" }));
    expect(() => ccGroupLanesFromInputs([{ ...dollarCard, payments: pesoRows }], CLP, TODAY)).toThrow(/is in CLP, not the card's frame USD/);
  });

  it("refuses a glance whose first side is not its billing currency", () => {
    const broken = { ...owing, glance: { ...owing.glance, billing_currency: "usd" } };
    expect(() => ccGroupLanesFromInputs([broken], CLP, TODAY)).toThrow(/has no usd side first/);
  });
});

function roundCents(v: number): number {
  return Math.round(v * 100) / 100;
}

describe("ccGroupLanesResponse (the Vitest person's cards)", () => {
  const today = chileCalendarTodayYmd();
  const mid = (amount: number, from: string, unit: string) =>
    from === unit ? amount : roundToCurrency(convertCurrency(amount, from, unit, today, { side: "mid" })!, unit);

  it("in pesos the sums are the raw frame sums; in dollars and euros each card converted at the stated rates", () => {
    const clp = ccGroupLanesResponse(LIABILITIES_CREDIT_CARD, "clp");
    expect(clp.cards.length).toBeGreaterThan(1);
    expect(clp.total.owed_total).toBe(clp.cards.reduce((a, c) => a + c.owed_total, 0));
    expect(clp.total.cuotas_ahead).toBe(clp.cards.reduce((a, c) => a + c.cuotas_ahead, 0));
    for (const m of clp.upcoming_months) expect(m.total).toBe(m.parts.reduce((a, p) => a + p.amount, 0));

    for (const unit of ["usd", "eur"] as const) {
      const lanes = ccGroupLanesResponse(LIABILITIES_CREDIT_CARD, unit);
      expect(lanes.unit).toBe(unit);
      // Each lane is the same in every unit, apart from its value in the unit.
      expect(lanes.cards.map(({ owed_in_unit: _v, ...lane }) => lane)).toEqual(clp.cards.map(({ owed_in_unit: _v, ...lane }) => lane));
      for (const c of clp.cards) expect(c.owed_in_unit).toBeNull();
      const toUnit = billingCurrencyConverter(today, unit);
      for (const c of lanes.cards) {
        expect(c.owed_in_unit).toBe(roundToCurrency(c.owed.reduce((a, o) => a + toUnit(o.amount, o.currency), 0), unit));
      }
      expect(lanes.total.owed_total).toBe(roundToCurrency(lanes.cards.reduce((a, c) => a + c.owed_in_unit!, 0), unit));
      expect(lanes.total.cuotas_ahead).toBe(
        roundToCurrency(lanes.cards.reduce((a, c) => a + mid(c.cuotas_ahead, c.billing_currency, unit), 0), unit)
      );
      for (const m of lanes.upcoming_months) {
        for (const b of m.by_card) expect(b.amount_in_unit).toBe(mid(b.amount, b.currency, unit));
        expect(m.total).toBe(roundToCurrency(m.by_card.reduce((a, b) => a + b.amount_in_unit, 0), unit));
      }
      expect(lanes.upcoming_months.map((m) => m.by_card.map((b) => b.amount))).toEqual(
        clp.upcoming_months.map((m) => m.by_card.map((b) => b.amount))
      );
    }
  });
});
