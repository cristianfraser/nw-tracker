import { describe, expect, it } from "vitest";
import type { FlowCcExpenseLineRow } from "./flowsExpenses.js";
import {
  createContribucionesBillsFromPayments,
  planContribucionesBills,
  type ContribucionesAutoBillInputs,
  type OwnedPlace,
} from "./contribucionesAutoBills.js";
import { db } from "./db.js";

const FLAT: OwnedPlace = { id: 901, slug: "zz_flat", active_from: "2024-06", active_to: null };
const HOUSE: OwnedPlace = { id: 902, slug: "zz_house", active_from: null, active_to: null };

/** A whole payment line as the expense lines build it (only the fields the plan reads). */
function line(key: string, on: string, pesos: number, merchant = "TGR"): FlowCcExpenseLineRow {
  return {
    purchase_key: key,
    purchase_on: on,
    purchase_month: on.slice(0, 7),
    expense_month: on.slice(0, 7),
    merchant,
    merchant_key: merchant,
    values: { clp: { value: pesos } },
    amount_clp: pesos,
  } as unknown as FlowCcExpenseLineRow;
}

let billId = 0;
const bill = (place: OwnedPlace, spentOn: string, pesos: number) => ({ id: ++billId, expense_account_id: place.id, spent_on: spentOn, amount_clp: pesos });

/** The flat with every 2026 cuota through September paid. */
const PAID_THROUGH_SEPTEMBER = [bill(FLAT, "2026-04-30", 79_010), bill(FLAT, "2026-06-30", 79_010), bill(FLAT, "2026-09-30", 81_234)];

function plan(over: Partial<ContribucionesAutoBillInputs>) {
  return planContribucionesBills({
    todayYmd: "2026-11-30",
    lines: [],
    linkedKeys: new Set(),
    refusedKeys: new Set(),
    filedKeys: new Set(),
    places: [FLAT],
    bills: PAID_THROUGH_SEPTEMBER,
    ...over,
  });
}

describe("contribuciones bills from Tesorería payments", () => {
  it("a payment in a due month is that month's cuota of the owned place", () => {
    const [r] = plan({ lines: [line("k1", "2026-11-29", 81_234)] });
    expect(r).toMatchObject({ purchase_key: "k1", bill_month: "2026-11", place_slug: "zz_flat", skipped: null, needs_person: false });
  });

  it("a late payment pays the oldest unpaid cuota it can reach, in October or with the next cuota", () => {
    const juneOnly = [bill(FLAT, "2026-04-30", 79_010), bill(FLAT, "2026-06-30", 79_010)];
    expect(plan({ lines: [line("oct", "2026-10-17", 81_234)], bills: juneOnly })[0]).toMatchObject({ bill_month: "2026-09", skipped: null });
    const both = plan({ lines: [line("b", "2026-11-20", 81_234), line("a", "2026-11-05", 81_234)], bills: juneOnly });
    expect(both.map((r) => [r.purchase_key, r.bill_month, r.skipped])).toEqual([
      ["a", "2026-09", null],
      ["b", "2026-11", null],
    ]);
  });

  it("an October payment with September paid has no cuota to pay", () => {
    const [r] = plan({ lines: [line("oct", "2026-10-17", 81_234)] });
    expect(r).toMatchObject({ skipped: "every cuota it could pay already has a bill", needs_person: false });
  });

  it("two properties: the amount tells them apart; one it fits both of is a notice", () => {
    const bills = [...PAID_THROUGH_SEPTEMBER, bill(HOUSE, "2026-09-30", 40_100)];
    const results = plan({ places: [FLAT, HOUSE], bills, lines: [line("f", "2026-11-10", 81_234), line("h", "2026-11-11", 41_000)] });
    expect(results.map((r) => [r.purchase_key, r.place_slug, r.bill_month])).toEqual([
      ["f", "zz_flat", "2026-11"],
      ["h", "zz_house", "2026-11"],
    ]);
    const close = [...PAID_THROUGH_SEPTEMBER, bill(HOUSE, "2026-09-30", 80_000)];
    const [r] = plan({ places: [FLAT, HOUSE], bills: close, lines: [line("x", "2026-11-10", 81_000)] });
    expect(r).toMatchObject({ skipped: expect.stringMatching(/several places \(zz_flat 2026-11, zz_house 2026-11\)/), needs_person: true });
  });

  it("a property sold before the cuota is not a candidate", () => {
    const sold: OwnedPlace = { ...HOUSE, active_to: "2026-10" };
    const bills = [...PAID_THROUGH_SEPTEMBER, bill(sold, "2026-09-30", 80_000)];
    expect(plan({ places: [FLAT, sold], bills, lines: [line("x", "2026-11-10", 81_000)] })[0]).toMatchObject({ place_slug: "zz_flat", skipped: null });
  });

  it("a fee paid to the Tesorería is no cuota and only logged; a larger amount is a notice", () => {
    const [fee] = plan({ lines: [line("fee", "2026-11-10", 1_500, "TGR FEE ZZ")] });
    expect(fee).toMatchObject({ skipped: expect.stringMatching(/smaller than any cuota/), needs_person: false });
    const [big] = plan({ lines: [line("big", "2026-11-10", 162_468)] });
    expect(big).toMatchObject({ skipped: expect.stringMatching(/100 % above zz_flat's latest cuota/), needs_person: true });
  });

  it("a place with no cuota on record is left alone", () => {
    const [r] = plan({ lines: [line("k1", "2026-11-29", 81_234)], bills: [] });
    expect(r!.skipped).toMatch(/no owned place with a cuota on record/);
  });

  it("only new Tesorería payments of this month or the one before, never linked, refused or filed before", () => {
    const results = plan({
      todayYmd: "2026-12-05",
      lines: [
        line("old", "2026-10-20", 81_234),
        line("shop", "2026-11-20", 81_234, "SUPERMERCADO ZZ"),
        line("short", "2026-11-20", 81_234, "TG"),
        line("linked", "2026-11-21", 81_234),
        line("refused", "2026-11-22", 81_234),
        line("filed", "2026-11-23", 81_234),
      ],
      linkedKeys: new Set(["linked"]),
      refusedKeys: new Set(["refused"]),
      filedKeys: new Set(["filed"]),
    });
    expect(results).toEqual([]);
  });

  it("the Tesorería's name as a bank listing prints it is a payment too", () => {
    const [r] = plan({ lines: [line("k1", "2026-11-29", 81_234, "PAGO TESORERIA GENERAL REP")] });
    expect(r).toMatchObject({ bill_month: "2026-11", skipped: null });
  });

  it("a dry run over the database reads every input and writes nothing", () => {
    const count = () => (db.prepare(`SELECT COUNT(*) AS n FROM flow_contribuciones_marks`).get() as { n: number }).n;
    const before = count();
    expect(Array.isArray(createContribucionesBillsFromPayments({ todayYmd: "2026-11-30", dryRun: true }))).toBe(true);
    expect(count()).toBe(before);
  });
});
