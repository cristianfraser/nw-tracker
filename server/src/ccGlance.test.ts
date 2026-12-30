import { describe, expect, it } from "vitest";
import { facturacionRowFigures, type CcFacturacionRow } from "./ccBillingViews.js";
import type { CcOwedByCurrency } from "./ccOwedByCurrency.js";
import type { CcCardPayments } from "./dashboardCcUpcomingPayments.js";
import { buildCcGlanceForAccount, ccGlanceFromInputs, type CcGlanceInputs } from "./ccGlance.js";
import { listCreditCardMasterAccountIds } from "./creditCardTree.js";
import { cardStoppedBilling } from "./cards/lifecycle.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { ccOwedByCurrency } from "./ccOwedByCurrency.js";
import {
  installmentRemainderAfterFacturacion,
  installmentRemainderByFacturacion,
} from "./ccInstallmentLedgerDb.js";
import { usdOtherStream } from "./test/facturadoOtherStream.js";

function fact(over: Partial<CcFacturacionRow> & Pick<CcFacturacionRow, "billing_month">): CcFacturacionRow {
  return {
    close_date: "",
    close_date_iso: `${over.billing_month}-24`,
    pay_by: null,
    pay_by_iso: null,
    pay_by_source: null,
    facturado: null,
    facturado_other_streams: usdOtherStream(null, null),
    facturado_total: null,
    cuota_a_pagar: null,
    deuda_en_cuotas: null,
    is_open_month: false,
    is_provisional_close: false,
    is_next_cycle: false,
    close_date_source: "statement",
    provisional_estimate_total: null,
    ...over,
  };
}

const TODAY = "2026-10-29";
const RATE = 1000;

// October closed on the 26th (pesos and dollars); November is open: 600.000 of purchases plus a
// 300.000 cuota, US$50. The plans bill 300.000 in November, 200.000 in December, 100.000 in January.
const october = fact({
  billing_month: "2026-10",
  close_date_iso: "2026-10-26",
  pay_by_iso: "2026-11-10",
  pay_by_source: "statement",
  facturado: 2_000_000,
  facturado_other_streams: usdOtherStream(300, 300_000),
  facturado_total: 2_300_000,
});
const november = fact({
  billing_month: "2026-11",
  close_date_iso: "2026-11-24",
  close_date_source: "announced",
  pay_by_iso: "2026-12-10",
  pay_by_source: "derived",
  facturado: 900_000,
  facturado_other_streams: usdOtherStream(50, 50_000),
  facturado_total: 950_000,
  cuota_a_pagar: 300_000,
  is_open_month: true,
});
const remainderByMonth = [
  { billing_month: "2026-11", amount: 300_000 },
  { billing_month: "2026-12", amount: 200_000 },
  { billing_month: "2027-01", amount: 100_000 },
];

function owedFrame(clpLines: number, usdLines: number): CcOwedByCurrency {
  const clp = { facturado: 2_000_000, installment_remainder: 600_000, remaining_cuotas: 6, open_cycle_lines: clpLines };
  return {
    account_id: 1,
    last_closed_billing_month: "2026-10",
    close_iso: "2026-10-26",
    frame_currency: "clp",
    streams: [
      { currency: "clp", ...clp, total: clp.facturado + clp.installment_remainder + clpLines },
      owedStream("usd", { facturado: 300, open_cycle_lines: usdLines, total: 300 + usdLines }),
    ],
  };
}

/** A stream of an owed per currency, its plan remainder 0 unless stated. */
function owedStream(
  currency: string,
  b: { facturado: number; open_cycle_lines: number; total: number; installment_remainder?: number; remaining_cuotas?: number }
): CcOwedByCurrency["streams"][number] {
  return { currency, installment_remainder: 0, remaining_cuotas: 0, ...b };
}

/** `owed` with its `currency` stream replaced. */
function withStream(owed: CcOwedByCurrency, stream: CcOwedByCurrency["streams"][number]): CcOwedByCurrency {
  return { ...owed, streams: owed.streams.map((st) => (st.currency === stream.currency ? stream : st)) };
}

/** A card's payments as a test states them; what the open facturación nets is its row's figures (`inputs`). */
type TestPayments = Omit<CcCardPayments, "open_net">;
type TestInputs = Partial<Omit<CcGlanceInputs, "payments">> & { payments?: TestPayments };

const paidOctober: TestPayments = {
  paid: { clp: [{ date_iso: "2026-11-05", amount: 2_000_000 }], usd: [{ date_iso: "2026-11-05", amount: 300 }] },
  open_credits: { clp: 0, usd: 0 },
};
const unpaid: TestPayments = { paid: { clp: [], usd: [] }, open_credits: { clp: 0, usd: 0 } };

function inputs(over: TestInputs): CcGlanceInputs {
  const { payments, ...rest } = over;
  const base = {
    accountId: 1,
    billingCurrency: "clp",
    today: TODAY,
    facturaciones: [october, november],
    payments: paidOctober,
    liveRate: () => RATE,
    // The payments of October sit in November's bucket as lines.
    owed: owedFrame(600_000 - 2_000_000, 50 - 300),
    remainderByMonth,
    streamRemainders: new Map(),
    pendingCuotaPurchases: [],
    nextCycles: [],
    cupos: [
      { currency: "clp", value: 3_000_000 },
      { currency: "usd", value: 1_000 },
    ],
    toBillingCurrency: (qty: number) => qty * RATE,
    ...rest,
  };
  const open = base.facturaciones.find((f) => f.is_open_month);
  return {
    // The open facturación's cuotas, all its frame stream's (no plan in another currency here).
    openCuotas: new Map([[base.billingCurrency, open?.cuota_a_pagar ?? 0]]),
    ...base,
    payments: { ...(payments ?? paidOctober), open_net: open ? facturacionRowFigures(open, base.billingCurrency) : {} },
  };
}

describe("ccGlanceFromInputs", () => {
  it("two currencies, previous facturación paid: segments add up to the used cupo", () => {
    const g = ccGlanceFromInputs(inputs({}))!;
    expect(g.open).toEqual({
      billing_month: "2026-11",
      total: 950_000,
      amounts: [
        { currency: "clp", amount: 900_000 },
        { currency: "usd", amount: 50 },
      ],
      close_iso: "2026-11-24",
      days_to_close: 26,
    });
    expect(g.previous).toMatchObject({ billing_month: "2026-10", total: 2_300_000, paid: true, owed: [] });
    const [clp, usd] = g.sides;
    expect(clp!.used).toBe(1_200_000);
    expect(clp!.free).toBe(1_800_000);
    expect(clp!.segments!.map((s) => [s.kind, s.billing_month, s.amount])).toEqual([
      ["purchases", "2026-11", 600_000],
      ["cuotas", "2026-11", 300_000],
      ["cuotas", "2026-12", 200_000],
      ["cuotas", "2027-01", 100_000],
    ]);
    expect(clp!.segments!.reduce((s, x) => s + x.amount, 0)).toBe(clp!.used);
    expect(clp!.bracket!.start_share).toBe(0);
    expect(clp!.bracket!.share).toBeCloseTo(0.3);
    expect(clp!.bracket!.amount).toBe(900_000);
    expect(usd).toMatchObject({ currency: "usd", used: 50, total: 1_000, free: 950, bracket: null });
    // A side that uses something is built by the same rule as the billing currency's: its open purchases.
    expect(usd!.segments!.map((s) => [s.kind, s.billing_month, s.amount, s.share])).toEqual([["purchases", "2026-11", 50, 0.05]]);
    expect(usd!.used_share).toBeCloseTo(0.05);
    expect(g.total_owed).toBe(1_250_000);
  });

  it("a close day: the next cycle's purchases are their own segment, outside the open bracket", () => {
    // November closes today (2026-11-24); 10.000 of purchases dated today already sit in December.
    const december = fact({ billing_month: "2026-12", close_date_iso: "2026-12-24", is_next_cycle: true, facturado: 210_000, cuota_a_pagar: 200_000 });
    const g = ccGlanceFromInputs(
      inputs({
        facturaciones: [october, november, december],
        owed: owedFrame(610_000 - 2_000_000, 50 - 300),
        nextCycles: [{ billing_month: "2026-12", net: 10_000 }],
      })
    )!;
    expect(g.open.billing_month).toBe("2026-11");
    const clp = g.sides[0]!;
    expect(clp.segments!.map((s) => [s.kind, s.billing_month, s.amount])).toEqual([
      ["purchases", "2026-11", 600_000],
      ["cuotas", "2026-11", 300_000],
      ["purchases", "2026-12", 10_000],
      ["cuotas", "2026-12", 200_000],
      ["cuotas", "2027-01", 100_000],
    ]);
    expect(clp.used).toBe(1_210_000);
    expect(clp.bracket!.share).toBeCloseTo(0.3);
  });

  it("a close day whose next cycle holds more credit than purchases lowers the open cycle's purchases", () => {
    // A 15.000 nota beside 10.000 of purchases: the cycle nets −5.000 (its facturado clamps to the cuota).
    const december = fact({ billing_month: "2026-12", close_date_iso: "2026-12-24", is_next_cycle: true, facturado: 200_000, cuota_a_pagar: 200_000 });
    const g = ccGlanceFromInputs(
      inputs({
        facturaciones: [october, november, december],
        owed: owedFrame(595_000 - 2_000_000, 50 - 300),
        nextCycles: [{ billing_month: "2026-12", net: -5_000 }],
      })
    )!;
    expect(g.sides[0]!.segments!.map((s) => [s.kind, s.billing_month, s.amount])).toEqual([
      ["purchases", "2026-11", 595_000],
      ["cuotas", "2026-11", 300_000],
      ["cuotas", "2026-12", 200_000],
      ["cuotas", "2027-01", 100_000],
    ]);
  });

  it("previous facturación unpaid: a grey segment first, what it owes per currency and its pay-by", () => {
    const g = ccGlanceFromInputs(
      inputs({ payments: unpaid, owed: owedFrame(600_000, 50), cupos: [{ currency: "clp", value: 5_000_000 }, { currency: "usd", value: 1_000 }] })
    )!;
    expect(g.previous).toMatchObject({
      paid: false,
      owed: [
        { currency: "clp", amount: 2_000_000 },
        { currency: "usd", amount: 300 },
      ],
      pay_by_iso: "2026-11-10",
      days_to_pay_by: 12,
    });
    const clp = g.sides[0]!;
    expect(clp.segments!.map((s) => [s.kind, s.amount])).toEqual([
      ["previous", 2_000_000],
      ["purchases", 600_000],
      ["cuotas", 300_000],
      ["cuotas", 200_000],
      ["cuotas", 100_000],
    ]);
    expect(clp.used).toBe(3_200_000);
    expect(clp.bracket!.start_share).toBeCloseTo(0.4);
    expect(clp.bracket!.share).toBeCloseTo(0.18);
  });

  it("single-currency card: one side, no bracket label and no sum line", () => {
    const g = ccGlanceFromInputs(
      inputs({
        facturaciones: [
          { ...october, facturado_other_streams: [], facturado_total: 2_000_000 },
          { ...november, facturado_other_streams: [], facturado_total: 900_000 },
        ],
        payments: { paid: { clp: [{ date_iso: "2026-11-05", amount: 2_000_000 }] }, open_credits: { clp: 0 } },
        owed: withStream(owedFrame(600_000 - 2_000_000, 0), owedStream("usd", { facturado: 0, open_cycle_lines: 0, total: 0 })),
        cupos: [{ currency: "clp", value: 3_000_000 }],
      })
    )!;
    expect(g.sides.map((s) => s.currency)).toEqual(["clp"]);
    expect(g.open.amounts).toEqual([{ currency: "clp", amount: 900_000 }]);
    expect(g.sides[0]!.bracket!.amount).toBeNull();
    expect(g.total_owed).toBeNull();
  });

  it("a side whose segments do not add up to the used cupo has none; the rest of the block stands", () => {
    const g = ccGlanceFromInputs(inputs({ owed: owedFrame(600_000 - 2_000_000 + 1, 50 - 300) }))!;
    expect(g.sides[0]).toMatchObject({ currency: "clp", used: 1_200_001, segments: null, bracket: null });
    expect(g.sides[1]!.currency).toBe("usd");
    expect(g.open.billing_month).toBe("2026-11");
  });

  it("a dollar side with cuota plans counts its next-cycle purchases and its cuota purchases of unknown count", () => {
    // The dollar stream: US$50 of open-cycle lines (its open row's net, no dollar cuota this month),
    // a US$40 cuota purchase whose count is unknown (out of the open net, in the cupo), US$12,50 of
    // next-cycle purchases (a close day) and the dollar plans' US$120 of cuotas in December.
    const december = fact({ billing_month: "2026-12", close_date_iso: "2026-12-24", is_next_cycle: true, facturado: 200_000, cuota_a_pagar: 200_000 });
    const owed = owedFrame(600_000 - 2_000_000, 50 + 40 + 12.5 - 300);
    const g = ccGlanceFromInputs(
      inputs({
        facturaciones: [october, november, december],
        owed: withStream(owed, { ...owed.streams[1]!, total: 222.5, installment_remainder: 120, remaining_cuotas: 2 }),
        streamRemainders: new Map([["usd", [{ billing_month: "2026-12", amount: 120 }]]]),
        streamPendingCuotaPurchases: new Map([["usd", [{ billing_month: "2026-11", amount: 40 }]]]),
        streamNextCycles: new Map([["usd", [{ billing_month: "2026-12", net: 12.5 }]]]),
      })
    )!;
    const usd = g.sides.find((s) => s.currency === "usd")!;
    expect(usd.used).toBe(222.5);
    expect(usd.segments!.map((s) => [s.kind, s.billing_month, s.amount])).toEqual([
      ["purchases", "2026-11", 90],
      ["purchases", "2026-12", 12.5],
      ["cuotas", "2026-12", 120],
    ]);
    expect(usd.segments!.reduce((s, x) => s + x.amount, 0)).toBe(usd.used);
  });

  describe("previous facturación unpaid, the open cycle nets a credit: the credit is netted against the previous part, the same rule on every side", () => {
    // The open cycle's credits lower what the previous facturación still owes (the «Upcoming»
    // reckoning); the open cycle's displayed facturado reads 0 in that stream, its net is negative.
    it("the billing currency's side", () => {
      // October's 2.000.000 unpaid; November: a 700.000 refund and the 300.000 cuota (nets −400.000).
      const novemberCredit = { ...november, facturado: 300_000, facturado_total: 350_000 };
      const inp = inputs({
        facturaciones: [october, novemberCredit],
        payments: { paid: { clp: [], usd: [{ date_iso: "2026-11-05", amount: 300 }] }, open_credits: { clp: 700_000, usd: 0 } },
        owed: owedFrame(-700_000, 50 - 300),
      });
      const g = ccGlanceFromInputs({ ...inp, payments: { ...inp.payments, open_net: { clp: -400_000, usd: 50 } } })!;
      const clp = g.sides[0]!;
      expect(clp.used).toBe(1_900_000);
      expect(clp.segments!.map((x) => [x.kind, x.billing_month, x.amount])).toEqual([
        ["previous", "2026-10", 1_300_000],
        ["cuotas", "2026-11", 300_000],
        ["cuotas", "2026-12", 200_000],
        ["cuotas", "2027-01", 100_000],
      ]);
      expect(g.previous!.owed).toEqual([{ currency: "clp", amount: 1_300_000 }]);
    });

    it("another currency's side, mirrored", () => {
      // October's US$300 unpaid; November: a US$120 refund in dollars (nets −US$120), pesos as before.
      const novemberCredit = { ...november, facturado_other_streams: usdOtherStream(0, 0), facturado_total: 900_000 };
      const inp = inputs({
        facturaciones: [october, novemberCredit],
        payments: { paid: { clp: [{ date_iso: "2026-11-05", amount: 2_000_000 }], usd: [] }, open_credits: { clp: 0, usd: 120 } },
        owed: owedFrame(600_000 - 2_000_000, -120),
      });
      const g = ccGlanceFromInputs({ ...inp, payments: { ...inp.payments, open_net: { clp: 900_000, usd: -120 } } })!;
      const usd = g.sides.find((x) => x.currency === "usd")!;
      expect(usd.used).toBe(180);
      expect(usd.segments!.map((x) => [x.kind, x.billing_month, x.amount])).toEqual([["previous", "2026-10", 180]]);
      expect(g.previous!.owed).toEqual([{ currency: "usd", amount: 180 }]);
    });

    it("another currency's side with cuota plans: the credit nets the previous part, the cuotas stay", () => {
      // October's US$300 unpaid; November: a US$120 refund and a US$40 dollar cuota (nets −US$80); US$40 more in December.
      const novemberCredit = { ...november, facturado_other_streams: usdOtherStream(40, 40_000), facturado_total: 940_000 };
      const inp = inputs({
        facturaciones: [october, novemberCredit],
        payments: { paid: { clp: [{ date_iso: "2026-11-05", amount: 2_000_000 }], usd: [] }, open_credits: { clp: 0, usd: 120 } },
        owed: (() => {
          const o = owedFrame(600_000 - 2_000_000, 0);
          return withStream(o, owedStream("usd", { facturado: 300, open_cycle_lines: -120, installment_remainder: 80, remaining_cuotas: 2, total: 260 }));
        })(),
        streamRemainders: new Map([["usd", [{ billing_month: "2026-11", amount: 40 }, { billing_month: "2026-12", amount: 40 }]]]),
      });
      const g = ccGlanceFromInputs({
        ...inp,
        openCuotas: new Map([["clp", 300_000], ["usd", 40]]),
        payments: { ...inp.payments, open_net: { clp: 900_000, usd: -80 } },
      })!;
      const usd = g.sides.find((x) => x.currency === "usd")!;
      expect(usd.used).toBe(260);
      expect(usd.segments!.map((x) => [x.kind, x.billing_month, x.amount])).toEqual([
        ["previous", "2026-10", 180],
        ["cuotas", "2026-11", 40],
        ["cuotas", "2026-12", 40],
      ]);
    });
  });

  it("no open facturación: no block", () => {
    expect(ccGlanceFromInputs(inputs({ facturaciones: [october] }))).toBeNull();
  });

  describe("a card billed in dollars with a euro side (frame usd)", () => {
    const eurSide = (amount: number, usd: number) => [
      { currency: "eur", amount, billing_amount: usd, rate: 1.1, rate_source: "paid" as const },
    ];
    const octoberUsd = { ...october, facturado: 2_000, facturado_other_streams: eurSide(300, 330), facturado_total: 2_330 };
    const novemberUsd = { ...november, facturado: 900, facturado_other_streams: eurSide(50, 55), facturado_total: 955, cuota_a_pagar: 300 };
    const owedUsd = (usdLines: number, eurLines: number): CcOwedByCurrency => {
      const usd = { facturado: 2_000, installment_remainder: 600, remaining_cuotas: 6, open_cycle_lines: usdLines };
      return {
        account_id: 1,
        last_closed_billing_month: "2026-10",
        close_iso: "2026-10-26",
        frame_currency: "usd",
        streams: [
          { currency: "usd", ...usd, total: usd.facturado + usd.installment_remainder + usdLines },
          owedStream("eur", { facturado: 300, open_cycle_lines: eurLines, total: 300 + eurLines }),
        ],
      };
    };
    const usdInputs = (over: TestInputs): CcGlanceInputs =>
      inputs({
        billingCurrency: "usd",
        facturaciones: [octoberUsd, novemberUsd],
        payments: {
          paid: { usd: [{ date_iso: "2026-11-05", amount: 2_000 }], eur: [{ date_iso: "2026-11-05", amount: 300 }] },
          open_credits: { usd: 0, eur: 0 },
        },
        liveRate: (c) => {
          if (c !== "eur") throw new Error(`no ${c} rate in a dollar frame`);
          return 1.1;
        },
        owed: owedUsd(600 - 2_000, 50 - 300),
        remainderByMonth: [
          { billing_month: "2026-11", amount: 300 },
          { billing_month: "2026-12", amount: 200 },
          { billing_month: "2027-01", amount: 100 },
        ],
        cupos: [
          { currency: "usd", value: 3_000 },
          { currency: "eur", value: 1_000 },
        ],
        toBillingCurrency: (qty, c) => {
          if (c !== "eur") throw new Error(`no ${c} conversion in a dollar frame`);
          return qty * 1.1;
        },
        ...over,
      });

    it("draws the dollar side first with its segments, the euro side beside it, nothing in pesos", () => {
      const g = ccGlanceFromInputs(usdInputs({}))!;
      expect(g.billing_currency).toBe("usd");
      expect(g.sides.map((s) => s.currency)).toEqual(["usd", "eur"]);
      expect(g.open.amounts).toEqual([
        { currency: "usd", amount: 900 },
        { currency: "eur", amount: 50 },
      ]);
      const [usd, eur] = g.sides;
      expect(usd!.used).toBe(1_200);
      expect(usd!.free).toBe(1_800);
      expect(usd!.segments!.map((s) => [s.kind, s.billing_month, s.amount])).toEqual([
        ["purchases", "2026-11", 600],
        ["cuotas", "2026-11", 300],
        ["cuotas", "2026-12", 200],
        ["cuotas", "2027-01", 100],
      ]);
      expect(eur).toMatchObject({ currency: "eur", used: 50, total: 1_000, free: 950 });
      expect(eur!.segments!.map((s) => [s.kind, s.billing_month, s.amount])).toEqual([["purchases", "2026-11", 50]]);
      expect(g.total_owed).toBeCloseTo(1_255, 2);
      expect(g.previous).toMatchObject({ billing_month: "2026-10", total: 2_330, paid: true, owed: [] });
    });

    it("an unpaid previous facturación owes its dollars and euros, dollars first", () => {
      const g = ccGlanceFromInputs(
        usdInputs({ payments: { paid: { usd: [], eur: [] }, open_credits: { usd: 0, eur: 0 } }, owed: owedUsd(600, 50), cupos: [{ currency: "usd", value: 5_000 }] })
      )!;
      expect(g.previous!.owed).toEqual([
        { currency: "usd", amount: 2_000 },
        { currency: "eur", amount: 300 },
      ]);
      expect(g.sides[0]!.segments!.map((s) => [s.kind, s.amount])).toEqual([
        ["previous", 2_000],
        ["purchases", 600],
        ["cuotas", 300],
        ["cuotas", 200],
        ["cuotas", 100],
      ]);
    });

    it("cents whose float sum is off by an ulp still add up to the used cupo", () => {
      // 1643.28 + 37.1 is 1680.3799999999999 in floating point; the cupo frame states 1680.38.
      expect(1643.28 + 37.1).not.toBe(1680.38);
      const g = ccGlanceFromInputs(
        usdInputs({
          facturaciones: [
            { ...october, facturado: 1643.28, facturado_other_streams: [], facturado_total: 1643.28 },
            { ...november, facturado: 37.1, facturado_other_streams: [], facturado_total: 37.1, cuota_a_pagar: null },
          ],
          payments: { paid: { usd: [] }, open_credits: { usd: 0 } },
          owed: {
            account_id: 1,
            last_closed_billing_month: "2026-10",
            close_iso: "2026-10-26",
            frame_currency: "usd",
            streams: [{ currency: "usd", facturado: 1643.28, installment_remainder: 0, remaining_cuotas: 0, open_cycle_lines: 37.1, total: 1680.38 }],
          },
          remainderByMonth: [],
          cupos: [{ currency: "usd", value: 6_000 }],
        })
      )!;
      expect(g.sides).toHaveLength(1);
      expect(g.sides[0]!.used).toBe(1680.38);
      expect(g.sides[0]!.segments!.map((s) => [s.kind, s.amount])).toEqual([
        ["previous", 1643.28],
        ["purchases", 37.1],
      ]);
    });
  });
});

describe("buildCcGlanceForAccount (Vitest person)", () => {
  it("every active card's segments add up to its used cupo, and the cuota months to its plan remainder", () => {
    const built: number[] = [];
    for (const accountId of listCreditCardMasterAccountIds()) {
      if (cardStoppedBilling(accountId)) continue;
      const g = buildCcGlanceForAccount(accountId);
      if (!g) continue;
      built.push(accountId);
      const side = g.sides[0]!;
      expect(side.currency).toBe(g.billing_currency);
      expect(side.segments!.reduce((s, x) => s + x.amount, 0)).toBe(side.used);
      const today = chileCalendarTodayYmd();
      const owed = ccOwedByCurrency(accountId, today);
      const byMonth = installmentRemainderByFacturacion(accountId, owed.last_closed_billing_month, today, g.billing_currency);
      expect(byMonth.reduce((s, m) => s + m.amount, 0)).toBe(
        installmentRemainderAfterFacturacion(accountId, owed.last_closed_billing_month, today, g.billing_currency).amount
      );
    }
    expect(built.length).toBeGreaterThan(0);
  });
});
