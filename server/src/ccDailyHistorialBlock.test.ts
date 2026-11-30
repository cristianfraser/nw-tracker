import { describe, expect, it } from "vitest";
import { blockForFrames, ccDailyHistorialBlockForCard, tailPointIn, type CcDailyHistorialBlock } from "./ccDailyHistorialBlock.js";
import { resolveCcMasterAccountIds, creditCardGroupLedgerResponse } from "./creditCardGroupLedger.js";
import { accountDailySeriesResponse, groupDailySeriesResponse } from "./groupDailySeriesResponse.js";
import { db } from "./db.js";
import { resolveAccountDailySeries, resolveGroupDailySeries } from "./groupDailySeries.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { addCalendarMonths } from "nw-tracker-contracts";
import { ccLedgerMonthEndIso } from "./ccInstallmentLedgerDb.js";
import {
  ccHistorialLinesAtMonthEndsFrame,
  ccHistorialLinesAtMonthEndsInUnit,
  ccInstallmentDebtDailyFrameForAccounts,
} from "./ccInstallmentDebtDaily.js";
import { convertCurrency } from "./rates.js";
import { roundToCurrency } from "./displayUnits.js";

const SLUG = "liabilities_credit_card";
const DAYS = 400;

describe("the group's day-mode facturación bars", () => {
  it.each(["clp", "usd", "eur"] as const)("are the month-mode bars of the same billing months, in %s", (unit) => {
    const daily = groupDailySeriesResponse(SLUG, unit, DAYS, false)!;
    const monthly = creditCardGroupLedgerResponse(SLUG, unit);
    const bars = daily.cc_facturacion_bars!;
    expect(bars.length).toBeGreaterThan(0);
    const months = monthly.historial_chart!.filter((p) => p.facturado_total != null);
    const key = (b: { facturado_cuotas: number | null; facturado_rest: number | null; facturado_foreign_total: number | null; facturado_total: number | null }) =>
      [b.facturado_cuotas, b.facturado_rest, b.facturado_foreign_total, b.facturado_total].join("|");
    const monthKeys = new Set(months.map(key));
    for (const b of bars) expect(monthKeys.has(key(b))).toBe(true);
  });
});

describe("blockForFrames", () => {
  const ids = resolveCcMasterAccountIds(SLUG);
  const today = chileCalendarTodayYmd();

  it("converts each frame's plan debt on its own day and sums the frames", () => {
    expect(ids.length).toBeGreaterThan(1);
    const series = resolveGroupDailySeries(SLUG, "clp", 60)!;
    const dates = series.points.map((p) => p.as_of_date);
    // Two frames over the Vitest person's cards: the first labelled as dollars, the second as pesos.
    const [a, ...rest] = ids;
    const block = blockForFrames(new Map([["usd", [a!]], ["clp", rest]]), series)!;
    const dA = ccInstallmentDebtDailyFrameForAccounts([a!], "clp", dates)!;
    const dB = ccInstallmentDebtDailyFrameForAccounts(rest, "clp", dates)!;
    block.cc_installment_debt.forEach((v, i) => {
      const x = dA[i] == null ? null : convertCurrency(dA[i]!, "usd", "clp", dates[i]!, { side: dA[i]! < 0 ? "asset" : "debt" });
      const expected = x == null && dB[i] == null ? null : (x ?? 0) + (dB[i] ?? 0);
      if (expected == null) expect(v).toBeNull();
      else expect(v).toBeCloseTo(roundToCurrency(expected, "clp"), -1);
    });
  });

  it("throws when a frame has no way to the unit", () => {
    const series = resolveGroupDailySeries(SLUG, "clp", 60)!;
    const [a, ...rest] = ids;
    expect(() => blockForFrames(new Map([["xxx", [a!]], ["clp", rest]]), series)).toThrow(/xxx/);
  });

  it("leaves a frame that is the unit alone, converts a tail point, and throws on a day with no rate", () => {
    const p = { as_of_date: today, plan_debt: 1000, balance: 2000 };
    expect(tailPointIn(p, "clp", "clp")).toBe(p);
    const usd = tailPointIn(p, "clp", "usd");
    expect(usd.plan_debt).toBeGreaterThan(0);
    expect(usd.plan_debt).toBeLessThan(1000);
    expect(() => tailPointIn({ ...p, as_of_date: "1990-01-01" }, "usd", "clp")).toThrow(/1990-01-01: no usd→clp rate/);
  });
});

describe("ccHistorialLinesAtMonthEndsInUnit over several frames", () => {
  const ids = resolveCcMasterAccountIds(SLUG);
  const today = chileCalendarTodayYmd();
  const months = [-4, -3, -2, -1, 0].map((n) => addCalendarMonths(today.slice(0, 7), n));

  it("with every frame the unit equals the pesos lines", () => {
    const clp = ccHistorialLinesAtMonthEndsFrame(ids, "clp", months, today)!;
    const inUnit = ccHistorialLinesAtMonthEndsInUnit(ids.map((accountId) => ({ accountId, frame: "clp" })), months, today, "clp")!;
    for (const m of months) expect(inUnit.get(m)!.plan_debt).toBe(clp.get(m)!.plan_debt);
  });

  it("sums each frame's plan debt converted on the month's day, the frame in the unit untouched", () => {
    const [a, ...rest] = ids;
    const lines = ccHistorialLinesAtMonthEndsInUnit(
      [{ accountId: a!, frame: "usd" }, ...rest.map((accountId) => ({ accountId, frame: "clp" }))],
      months,
      today,
      "usd"
    )!;
    const dates = months.map((m) => (m === today.slice(0, 7) ? today : ccLedgerMonthEndIso(m)));
    const dA = ccInstallmentDebtDailyFrameForAccounts([a!], "clp", dates)!;
    const dB = ccInstallmentDebtDailyFrameForAccounts(rest, "clp", dates)!;
    months.forEach((m, i) => {
      const conv = dB[i] == null ? null : roundToCurrency(convertCurrency(dB[i]!, "clp", "usd", dates[i]!, { side: "debt" })!, "usd");
      const expected = dA[i] == null && conv == null ? null : (dA[i] ?? 0) + (conv ?? 0);
      const got = lines.get(m)!.plan_debt;
      if (expected == null) expect(got).toBeNull();
      else expect(got).toBeCloseTo(expected, 6);
    });
  });

  it("throws on a frame with no way to the unit", () => {
    expect(() =>
      ccHistorialLinesAtMonthEndsInUnit(ids.map((accountId) => ({ accountId, frame: "xxx" })), months, today, "usd")
    ).toThrow(/xxx/);
  });
});

describe("a card's own daily block is in its billing currency", () => {
  const ids = resolveCcMasterAccountIds(SLUG);
  const accountRow = (id: number) =>
    db
      .prepare(
        `SELECT a.id AS account_id, a.name, g.slug AS bucket_slug, a.import_key
         FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE a.id = ?`
      )
      .get(id) as { account_id: number; name: string; bucket_slug: string; import_key: string | null };

  /** The response's CC block (the payload is the series plus the block when the card has one). */
  const cardDaily = (id: number, unit: string) =>
    accountDailySeriesResponse(accountRow(id), unit, 60, false) as { unit: string } & Partial<CcDailyHistorialBlock>;

  it.each(["usd", "eur"] as const)("whatever unit the series is asked in (%s): the frame block, named", (unit) => {
    const id = ids.find((i) => cardDaily(i, "clp").cc_currency != null);
    expect(id).toBeDefined();
    const inFrame = cardDaily(id!, "clp");
    const inUnit = cardDaily(id!, unit);
    expect(inFrame.cc_currency).toBe("clp");
    expect(inUnit.unit).toBe(unit);
    expect(inUnit.cc_currency).toBe("clp");
    expect(inUnit.cc_owed).toEqual(inFrame.cc_owed);
    expect(inUnit.cc_installment_debt).toEqual(inFrame.cc_installment_debt);
    expect(inUnit.cc_facturacion_bars).toEqual(inFrame.cc_facturacion_bars);
  });

  it("throws when the series handed for its frame is in another currency", () => {
    const row = accountRow(ids[0]!);
    const usd = resolveAccountDailySeries(row, "usd", 30);
    expect(() => ccDailyHistorialBlockForCard(row.account_id, usd, () => usd)).toThrow(/asked for its series in clp, got usd/);
  });
});

describe("a group's daily block names its unit", () => {
  it.each(["clp", "usd"] as const)("%s", (unit) => {
    expect((groupDailySeriesResponse(SLUG, unit, 60, false) as Partial<CcDailyHistorialBlock>).cc_currency).toBe(unit);
  });
});
