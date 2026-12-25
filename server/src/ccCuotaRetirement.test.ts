import { afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";
import {
  streamFacturadoByCloseIso,
  computeCuotaRetirements,
  type CuotaRetirementMonth,
} from "./ccCuotaRetirement.js";

const month = (over: Partial<CuotaRetirementMonth> & { month: string }): CuotaRetirementMonth => ({
  cuota: 0,
  pay_by_iso: `${over.month.slice(0, 7)}-10`,
  close_iso: null,
  facturado: null,
  ...over,
});

describe("computeCuotaRetirements", () => {
  it("no payment evidence → every cuota drops at its pay-by (schedule frame unchanged)", () => {
    const { drops, retired_on_by_month } = computeCuotaRetirements(
      [
        month({ month: "2026-01", cuota: 100_000, pay_by_iso: "2026-02-10", close_iso: "2026-01-22", facturado: 900_000 }),
        month({ month: "2026-02", cuota: 200_000, pay_by_iso: "2026-03-10", close_iso: "2026-02-23", facturado: 800_000 }),
      ],
      [],
      0
    );
    expect(drops).toEqual([
      { iso: "2026-02-10", amount: 100_000 },
      { iso: "2026-03-10", amount: 200_000 },
    ]);
    expect(retired_on_by_month.size).toBe(0);
  });

  it("an exact early payment retires the cuota on the payment date", () => {
    const { drops, retired_on_by_month } = computeCuotaRetirements(
      [month({ month: "2026-01", cuota: 100_000, pay_by_iso: "2026-02-10", close_iso: "2026-01-22", facturado: 900_000 })],
      [{ iso: "2026-01-31", amount: 900_000 }],
      0
    );
    expect(drops).toEqual([{ iso: "2026-01-31", amount: 100_000 }]);
    expect(retired_on_by_month.get("2026-01")).toBe("2026-01-31");
  });

  it("a payment claims a facturación wholly only when it equals it to the coin", () => {
    const months = [
      month({ month: "2026-01", cuota: 100_000, pay_by_iso: "2026-02-10", close_iso: "2026-01-22", facturado: 900_000 }),
      month({ month: "2026-02", cuota: 200_000, pay_by_iso: "2026-03-10", close_iso: "2026-02-23", facturado: 500_000 }),
    ];
    // Exactly February's facturado: it pays February, whose cuota retires.
    const exact = computeCuotaRetirements(months, [{ iso: "2026-02-25", amount: 500_000 }], 0);
    expect(exact.retired_on_by_month.get("2026-02")).toBe("2026-02-25");
    expect(exact.retired_on_by_month.has("2026-01")).toBe(false);
    // A peso off is no exact payment: it pays oldest first, retiring January's cuota instead.
    const off = computeCuotaRetirements(months, [{ iso: "2026-02-25", amount: 499_999 }], 0);
    expect(off.retired_on_by_month.get("2026-01")).toBe("2026-02-25");
    expect(off.retired_on_by_month.has("2026-02")).toBe(false);
  });

  it("a late payment retires late — evidence outranks the pay-by", () => {
    const { drops, retired_on_by_month } = computeCuotaRetirements(
      [month({ month: "2026-01", cuota: 100_000, pay_by_iso: "2026-02-10", close_iso: "2026-01-22", facturado: 900_000 })],
      [{ iso: "2026-02-15", amount: 900_000 }],
      0
    );
    expect(drops).toEqual([{ iso: "2026-02-15", amount: 100_000 }]);
    expect(retired_on_by_month.get("2026-01")).toBe("2026-02-15");
  });

  it("cuotas-first on multi-leg partial payments: the first leg retires the cuota", () => {
    // Feb-2025 shape: facturado 8.xxx.xxx paid 3M + 3M + 2.xxx.xxx; cuota 1.115.824.
    const { drops, retired_on_by_month } = computeCuotaRetirements(
      [month({ month: "2025-02", cuota: 1_115_824, pay_by_iso: "2025-03-10", close_iso: "2025-02-24", facturado: 9_790_431 })],
      [
        { iso: "2025-02-26", amount: 3_000_000 },
        { iso: "2025-03-01", amount: 3_000_000 },
        { iso: "2025-03-10", amount: 2_144_871 },
      ],
      0
    );
    expect(drops).toEqual([{ iso: "2025-02-26", amount: 1_115_824 }]);
    expect(retired_on_by_month.get("2025-02")).toBe("2025-02-26");
  });

  it("a partial first leg smaller than the cuota retires in pieces", () => {
    const { drops, retired_on_by_month } = computeCuotaRetirements(
      [month({ month: "2026-01", cuota: 500_000, pay_by_iso: "2026-02-10", close_iso: "2026-01-22", facturado: 900_000 })],
      [
        { iso: "2026-01-28", amount: 300_000 },
        { iso: "2026-02-03", amount: 600_000 },
      ],
      0
    );
    expect(drops).toEqual([
      { iso: "2026-01-28", amount: 300_000 },
      { iso: "2026-02-03", amount: 200_000 },
    ]);
    expect(retired_on_by_month.get("2026-01")).toBe("2026-02-03");
  });

  it("an evidence hole does not cascade: exact matches claim their own facturación", () => {
    // Oct's payment is missing from evidence; Nov's exact payment must pay NOV, not fill Oct.
    const { drops, retired_on_by_month } = computeCuotaRetirements(
      [
        month({ month: "2025-10", cuota: 400_170, pay_by_iso: "2025-11-10", close_iso: "2025-10-22", facturado: 4_198_020 }),
        month({ month: "2025-11", cuota: 400_168, pay_by_iso: "2025-12-10", close_iso: "2025-11-24", facturado: 2_170_000 }),
      ],
      [{ iso: "2025-11-28", amount: 2_170_000 }],
      0
    );
    expect(drops).toEqual([
      { iso: "2025-11-28", amount: 400_168 },
      { iso: "2025-11-10", amount: 400_170 },
    ]);
    expect(retired_on_by_month.get("2025-11")).toBe("2025-11-28");
    expect(retired_on_by_month.has("2025-10")).toBe(false);
  });

  it("a zero-cuota facturación absorbs its own payment instead of spilling it forward", () => {
    const { drops } = computeCuotaRetirements(
      [
        month({ month: "2025-12", cuota: 0, pay_by_iso: "2026-01-10", close_iso: "2025-12-22", facturado: 1_000_000 }),
        month({ month: "2026-01", cuota: 300_000, pay_by_iso: "2026-02-10", close_iso: "2026-01-22", facturado: 700_000 }),
      ],
      // Non-exact partial payment of December, made after January's close was published.
      [{ iso: "2026-01-25", amount: 900_000 }],
      0
    );
    // December (older, capacity 1M) absorbs it fully; January's cuota stays on schedule.
    expect(drops).toEqual([{ iso: "2026-02-10", amount: 300_000 }]);
  });

  it("payments never attribute to a facturación that has not closed yet", () => {
    const { drops } = computeCuotaRetirements(
      [
        month({ month: "2026-01", cuota: 300_000, pay_by_iso: "2026-02-10", close_iso: "2026-01-22", facturado: null }),
        // Open month: close unknown.
        month({ month: "2026-02", cuota: 250_000, pay_by_iso: "2026-03-10", close_iso: null, facturado: null }),
      ],
      [{ iso: "2026-01-20", amount: 5_000_000 }], // dated before Jan's close — pays neither
      0
    );
    expect(drops).toEqual([
      { iso: "2026-02-10", amount: 300_000 },
      { iso: "2026-03-10", amount: 250_000 },
    ]);
  });

  it("overflow past one facturación's capacity spills only into already-closed months", () => {
    const { drops } = computeCuotaRetirements(
      [
        month({ month: "2026-01", cuota: 100_000, pay_by_iso: "2026-02-10", close_iso: "2026-01-22", facturado: 400_000 }),
        month({ month: "2026-02", cuota: 200_000, pay_by_iso: "2026-03-10", close_iso: "2026-02-23", facturado: 500_000 }),
      ],
      // One big non-exact payment after both closes.
      [{ iso: "2026-02-25", amount: 700_000 }],
      0
    );
    expect(drops).toEqual([
      { iso: "2026-02-25", amount: 100_000 },
      { iso: "2026-02-25", amount: 200_000 },
    ]);
  });

  it("a month with no pay-by and no evidence emits no drop", () => {
    const { drops } = computeCuotaRetirements(
      [month({ month: "2026-01", cuota: 100_000, pay_by_iso: null, close_iso: null, facturado: null })],
      [],
      0
    );
    expect(drops).toEqual([]);
  });
});

describe("streamFacturadoByCloseIso", () => {
  let accountId = 0;

  afterEach(() => {
    deleteTempCardMaster(accountId);
  });

  it("keys a statement close through the shared date parser, jammed year repaired", () => {
    accountId = createTempCardMaster({ issuer: "santander", last4: "9605", key: "vitest-cc-retirement-close-dates" });
    // «25/08/2511»: MCC digits glued onto the year — the parser reads 25/08/25.
    db.prepare(
      `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, layout, currency, monto_facturado_minor)
       VALUES (?, 'A', 'vitest jammed close.pdf', '25/08/2511', 'compact', 'clp', 100000)`
    ).run(accountId);
    expect([...streamFacturadoByCloseIso(accountId, "clp")]).toEqual([["2025-08-25", 100_000]]);
  });
});
