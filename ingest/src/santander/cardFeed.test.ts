import { describe, expect, it } from "vitest";
import { cardUnbilledMovementsKind } from "nw-tracker-contracts";
import {
  santanderAccountBalances,
  santanderCardFeedPayload,
  santanderIssuerBalances,
  santanderMovementDateToIso,
  santanderMovementRowToLine,
  type SantanderMovementRow,
  type SantanderMovementsFile,
} from "./cardFeed.js";
import { cuotaCountFromStampTax, cuotaPurchaseTypeFromFeedDescription } from "./cuotaPurchases.js";

function row(overrides: Partial<SantanderMovementRow> = {}): SantanderMovementRow {
  return {
    Fecha: "04/08/2026",
    Descripcion: "COMPRA NORMAL",
    Comercio: "VITEST MERCHANT",
    Importe: "29.408",
    DescripcionRubro: null,
    Ciudad: "SANTIAGO",
    TipoBen: "Titular",
    IndicadorDebeHaber: "D",
    ...overrides,
  };
}

function saldoInicial(fecha: string, importe: string, indicador = "D"): SantanderMovementRow {
  return row({ Fecha: fecha, Descripcion: "SALDO INICIAL", Comercio: null, Importe: importe, IndicadorDebeHaber: indicador });
}

function file(slides: SantanderMovementsFile["slides"], extra: Partial<SantanderMovementsFile> = {}): SantanderMovementsFile {
  return { fetchedAt: "2026-09-25T15:56:23.387Z", slides, ...extra };
}

describe("santanderMovementDateToIso", () => {
  it("throws on another shape, and on a day the calendar lacks", () => {
    expect(() => santanderMovementDateToIso("2026-08-04")).toThrow(/want dd\/mm\/yyyy/);
    expect(() => santanderMovementDateToIso("32/08/2026")).toThrow(/want dd\/mm\/yyyy/);
    expect(() => santanderMovementDateToIso("04/13/2026")).toThrow(/want dd\/mm\/yyyy/);
    expect(() => santanderMovementDateToIso("31/02/2026")).toThrow(/want dd\/mm\/yyyy/);
  });
});

describe("amounts", () => {
  it("reads CLP dot-grouped integers and USD decimal commas, debt-positive", () => {
    expect(santanderMovementRowToLine(row(), "clp").amount).toBe(29408);
    expect(santanderMovementRowToLine(row({ Importe: "18,52" }), "usd").amount).toBe(18.52);
    expect(santanderMovementRowToLine(row({ Importe: "1.234,56" }), "usd").amount).toBe(1234.56);
  });

  it("reads D as a charge and H as a credit", () => {
    expect(
      santanderMovementRowToLine(row({ IndicadorDebeHaber: "H", Descripcion: "NOTA DE CREDITO", Importe: "2,74" }), "usd")
        .amount
    ).toBe(-2.74);
  });

  it("throws on an indicator that is neither D nor H, and on a zero amount", () => {
    expect(() => santanderMovementRowToLine(row({ IndicadorDebeHaber: "X" }), "clp")).toThrow(/want D or H/);
    expect(() => santanderMovementRowToLine(row({ Importe: "0" }), "clp")).toThrow(/zero amount/);
  });
});

describe("row mapping", () => {
  it("uses Comercio as the merchant and keeps the whole row as raw text", () => {
    const line = santanderMovementRowToLine(row({ Descripcion: "COMPRA NACIONAL POR INTERNET", Comercio: "MP*VITEST" }), "clp");
    expect(line.merchant).toBe("MP*VITEST");
    expect(line.raw_text).toBe("04/08/2026 COMPRA NACIONAL POR INTERNET MP*VITEST 29.408");
  });

  it("falls back to Descripcion only when Comercio is absent", () => {
    expect(santanderMovementRowToLine(row({ Comercio: null, Descripcion: "PAGO VITEST" }), "clp").merchant).toBe("PAGO VITEST");
  });

  it("decodes a payment the way the server's receipt path writes it", () => {
    // Pinned by the same literal in server/src/santanderCcPaymentReceipts.test.ts.
    expect(
      santanderMovementRowToLine(
        row({ Fecha: "07/08/2026", Descripcion: "PAGO", Comercio: null, Importe: "111.222", Ciudad: null, IndicadorDebeHaber: "H" }),
        "clp"
      )
    ).toEqual({
      date: "2026-08-07",
      merchant: "PAGO",
      currency: "clp",
      amount: -111222,
      raw_text: "07/08/2026 PAGO PAGO 111.222",
      holder: "titular",
    });
  });
});

describe("holder", () => {
  it("reads TipoBen: the holder's card, an additional card, or not stated on a pending row", () => {
    expect(santanderMovementRowToLine(row({ TipoBen: "Titular" }), "clp").holder).toBe("titular");
    expect(santanderMovementRowToLine(row({ TipoBen: "Adicional" }), "clp").holder).toBe("additional");
    expect(santanderMovementRowToLine(row({ TipoBen: null }), "clp")).not.toHaveProperty("holder");
    expect(() => santanderMovementRowToLine(row({ TipoBen: "Otro" }), "clp")).toThrow(/TipoBen/);
  });
});

describe("cuota purchases", () => {
  it("maps the feed's purchase types and refuses an unknown cuota type", () => {
    expect(cuotaPurchaseTypeFromFeedDescription("CUOTA COMERCIO")).toEqual({ first_cuota_bills: "next_cycle", cuota_count: null });
    expect(cuotaPurchaseTypeFromFeedDescription("N/CUOTAS PRECIO CONTADO")).toEqual({
      first_cuota_bills: "purchase_cycle",
      cuota_count: null,
    });
    expect(cuotaPurchaseTypeFromFeedDescription("TRES CUOTAS CONTADO")).toEqual({ first_cuota_bills: "purchase_cycle", cuota_count: 3 });
    expect(cuotaPurchaseTypeFromFeedDescription("COMPRA NORMAL")).toBeNull();
    expect(() => cuotaPurchaseTypeFromFeedDescription("SEIS CUOTAS SIN INTERES")).toThrow(/Unknown Santander cuota-purchase type/);
  });

  it("reads the cuota count from the stamp tax: term = cuotas + 1 months at 0,066%, capped at 0,8%", () => {
    // Real 2026-08 purchases: Municipalidad de Maipú and the Plaza Lyon recaudación, both 3 cuotas.
    expect(cuotaCountFromStampTax(29_990, 79)).toEqual({ status: "exact", cuota_count: 3 });
    expect(cuotaCountFromStampTax(1_598_924, 4_221)).toEqual({ status: "exact", cuota_count: 3 });
    expect(cuotaCountFromStampTax(100_000, 462)).toEqual({ status: "exact", cuota_count: 6 });
    // 12 cuotas (0,858%) is past the cap: only «12 or more».
    expect(cuotaCountFromStampTax(223_930, 1_791)).toEqual({ status: "capped" });
    // A tiny principal whose peso rounding hides the term is not a count.
    expect(cuotaCountFromStampTax(1_000, 3).status).toBe("inconsistent");
  });

  it("pairs a cuota comercio purchase with its same-day stamp tax, and only an unambiguous pair", () => {
    const tax = (fecha: string, comercio: string) =>
      row({ Fecha: fecha, Descripcion: "IMPTO. DECRETO LEY 3475", Comercio: comercio, Importe: "79" });
    const payload = santanderCardFeedPayload(
      file([
        {
          account: "800099990022",
          currency: "CLP",
          rows: [
            row({ Fecha: "27/08/2026", Descripcion: "CUOTA COMERCIO", Comercio: "MUNICIPALIDAD DE MAIPU", Importe: "29.990" }),
            tax("27/08/2026", "MUNICIPALIDAD DE MAIPU"),
            row({ Fecha: "05/09/2026", Descripcion: "N/CUOTAS PRECIO CONTADO", Comercio: "FULLNEUMATICO QUILIN", Importe: "189.990" }),
            // Two cuota purchases, one tax, same day and merchant: no count.
            row({ Fecha: "06/09/2026", Descripcion: "CUOTA COMERCIO", Comercio: "TIENDA DOBLE", Importe: "30.000" }),
            row({ Fecha: "06/09/2026", Descripcion: "CUOTA COMERCIO", Comercio: "TIENDA DOBLE", Importe: "30.000" }),
            tax("06/09/2026", "TIENDA DOBLE"),
            // A close-day billing reference shares a cuota description but is not a purchase.
            row({ Fecha: "25/08/2026", Descripcion: "CUOTAS COMERCIO", Comercio: "CUOT: 000000013OPER: 000024", Importe: "18.333" }),
          ],
        },
      ])
    );
    const unknown = { cuota_count: null, count_source: null, stamp_tax_clp: null };
    expect(payload.cards[0]!.lines.filter((l) => l.cuota_purchase).map((l) => [l.merchant, l.cuota_purchase])).toEqual([
      ["MUNICIPALIDAD DE MAIPU", { first_cuota_bills: "next_cycle", cuota_count: 3, count_source: "stamp_tax", stamp_tax_clp: 79 }],
      ["FULLNEUMATICO QUILIN", { first_cuota_bills: "purchase_cycle", ...unknown }],
      ["TIENDA DOBLE", { first_cuota_bills: "next_cycle", ...unknown }],
      ["TIENDA DOBLE", { first_cuota_bills: "next_cycle", ...unknown }],
    ]);
    expect(cardUnbilledMovementsKind.payload.safeParse(payload).success).toBe(true);
  });
});

describe("the stamp-tax row", () => {
  it("is the tax, not the store's purchase: the statement's wording as merchant, the store in the raw text, the count still derived", () => {
    const payload = santanderCardFeedPayload(
      file([
        {
          account: "800099990022",
          currency: "CLP",
          rows: [
            row({ Fecha: "03/12/2026", Descripcion: "CUOTA COMERCIO", Comercio: "EXPRESS PLAZA LYON", Importe: "1.235.509" }),
            row({ Fecha: "03/12/2026", Descripcion: "IMPTO. DECRETO LEY 3475", Comercio: "EXPRESS PLAZA LYON", Importe: "3.262" }),
          ],
        },
      ])
    );
    const [purchase, tax] = payload.cards[0]!.lines;
    expect(tax!.merchant).toBe("IMPTO. DECRETO LEY 3475");
    expect(tax!.raw_text).toContain("EXPRESS PLAZA LYON");
    expect(tax!.cuota_purchase).toBeUndefined();
    expect(purchase!.merchant).toBe("EXPRESS PLAZA LYON");
    expect(purchase!.cuota_purchase).toMatchObject({ stamp_tax_clp: 3_262, cuota_count: 3, count_source: "stamp_tax" });
    expect(cardUnbilledMovementsKind.payload.safeParse(payload).success).toBe(true);
  });
});

describe("plan prepayments and credit notes", () => {
  it("decodes «PREPAGO EN CUOTAS» as a flagged peso debit with no cuota purchase, and the nota de crédito as a flagged credit", () => {
    const prepago = santanderMovementRowToLine(
      row({ Fecha: "13/11/2026", Descripcion: "PREPAGO EN CUOTAS", Comercio: "VITEST SHOP NT", Importe: "71.300" }),
      "clp"
    );
    expect(prepago.plan_prepayment).toBe(true);
    expect(prepago.cuota_purchase).toBeUndefined();
    expect(prepago.amount).toBe(71300);
    const nota = santanderMovementRowToLine(
      row({ Fecha: "05/11/2026", Descripcion: "NOTA DE CREDITO", Comercio: "VITEST SHOP NT", Importe: "71.300", IndicadorDebeHaber: "H" }),
      "clp"
    );
    expect(nota.credit_note).toBe(true);
    expect(nota.amount).toBe(-71300);
    expect(nota.plan_prepayment).toBeUndefined();
    const payload = santanderCardFeedPayload(file([{ account: "800099990022", currency: "CLP", rows: [row(), row({ Fecha: "13/11/2026", Descripcion: "PREPAGO EN CUOTAS", Comercio: "VITEST SHOP NT", Importe: "71.300" })] }]));
    expect(cardUnbilledMovementsKind.payload.safeParse(payload).success).toBe(true);
  });

  it("refuses a prepayment that is a credit or a dollar row, and still refuses an unknown cuota-ish type", () => {
    expect(() =>
      santanderMovementRowToLine(row({ Descripcion: "PREPAGO EN CUOTAS", IndicadorDebeHaber: "H" }), "clp")
    ).toThrow(/must be a peso debit/);
    expect(() => santanderMovementRowToLine(row({ Descripcion: "PREPAGO EN CUOTAS", Importe: "10,00" }), "usd")).toThrow(/must be a peso debit/);
    expect(() => santanderMovementRowToLine(row({ Descripcion: "PREPAGO PARCIAL EN CUOTAS" }), "clp")).toThrow(/Unknown Santander cuota-purchase type/);
    expect(cuotaPurchaseTypeFromFeedDescription("PREPAGO EN CUOTAS")).toBeNull();
  });
});

describe("santanderCardFeedPayload", () => {
  it("merges a card's CLP and USD slides into one card, in slide order", () => {
    const payload = santanderCardFeedPayload(
      file([
        { currency: "CLP", account: "800000000001", rows: [row()] },
        { currency: "USD", account: "800000000001", rows: [row({ Importe: "18,52" })] },
        { currency: "CLP", account: "800000000002", rows: [row()] },
      ])
    );
    expect(payload.cards.map((c) => [c.account.number, c.lines.map((l) => l.currency)])).toEqual([
      ["800000000001", ["clp", "usd"]],
      ["800000000002", ["clp"]],
    ]);
    expect(payload.cards[0]!.account.issuer).toBe("santander");
    expect(cardUnbilledMovementsKind.payload.safeParse(payload).success).toBe(true);
  });

  it("throws on a slide currency it does not recognise", () => {
    expect(() => santanderCardFeedPayload(file([{ currency: "EUR", account: "800000000001", rows: [] }]))).toThrow(
      /want CLP or USD/
    );
  });

  it("reads each card's SALDO INICIAL as its close, zero and credit balances included", () => {
    const payload = santanderCardFeedPayload(
      file([
        { account: "800099990011", currency: "CLP", rows: [], saldoInicial: [saldoInicial("24/09/2026", "1.892.666")] },
        { account: "800099990011", currency: "USD", rows: [], saldoInicial: [saldoInicial("24/09/2026", "0,00")] },
        { account: "800000000077", currency: "CLP", rows: [], saldoInicial: [saldoInicial("24/09/2026", "5.000", "H")] },
      ])
    );
    expect(payload.cards.map((c) => [c.account.number, c.close])).toEqual([
      ["800099990011", { date: "2026-09-24", billed: { clp: 1_892_666, usd: 0 } }],
      ["800000000077", { date: "2026-09-24", billed: { clp: -5_000, usd: null } }],
    ]);
    expect(() =>
      santanderCardFeedPayload(
        file([
          { account: "800099990011", currency: "CLP", rows: [], saldoInicial: [saldoInicial("24/09/2026", "1")] },
          { account: "800099990011", currency: "USD", rows: [], saldoInicial: [saldoInicial("25/08/2026", "1,00")] },
        ])
      )
    ).toThrow(/two closes/);
  });
});

describe("santanderIssuerBalances", () => {
  /** 18 digits, two implied decimals — the bank's own encoding. */
  const cents = (amount: number) => String(Math.round(amount * 100)).padStart(18, "0");
  const cupoRow = (currency: string, total: number, used: number, available = total - used) => ({
    NUMEROCONTRATO: "800099990033",
    NUMEROPAN: "0000000000009933",
    CODIGOMONEDA: currency,
    CUPO: cents(total),
    MONTOUTILIZADO: cents(used),
    MONTODISPONIBLE: cents(available),
    GLOSAESTADO: "VIGENTE",
  });
  const withCupos = (rows: unknown[]) => file([], { cupos: { observedAt: "2026-10-02T00:59:40.000Z", rows } });

  it("reads the bank's 18-digit two-decimal amounts in both currencies", () => {
    expect(santanderIssuerBalances(withCupos([cupoRow("CLP", 5_000_000, 1_234_567), cupoRow("USD", 5_000, 912.34)]))).toEqual({
      status: "observed",
      observed_at: "2026-10-02T00:59:40.000Z",
      rows: [
        { account: { issuer: "santander", number: "800099990033" }, card_last4: "9933", currency: "clp", limit: 5_000_000, used: 1_234_567, available: 3_765_433 },
        { account: { issuer: "santander", number: "800099990033" }, card_last4: "9933", currency: "usd", limit: 5_000, used: 912.34, available: 4_087.66 },
      ],
    });
  });

  it("throws on a row that breaks the bank's identity or a bad amount", () => {
    expect(() => santanderIssuerBalances(withCupos([cupoRow("CLP", 5_000_000, 1_234_567, 3_000_000)]))).toThrow(
      /is not utilizado 1234567 \+ disponible 3000000/
    );
    expect(() => santanderIssuerBalances(withCupos([{ ...cupoRow("CLP", 1, 0), CUPO: "5.000.000" }]))).toThrow(
      /not an 18-digit amount/
    );
  });

  it("reports a session without a summary, and nothing for a file from before the summary", () => {
    expect(santanderIssuerBalances(file([], { cupos: null, cuposError: "no call" }))).toEqual({
      status: "unavailable",
      reason: "no call",
    });
    expect(() => santanderIssuerBalances(file([], { cupos: null }))).toThrow(/no cuposError/);
    expect(santanderIssuerBalances(file([]))).toBeUndefined();
  });
});

describe("santanderAccountBalances", () => {
  const cents = (amount: number) => String(Math.round(amount * 100)).padStart(18, "0");
  const depositRow = (group: string, currency: string, balance: number, number = "005199990001") => ({
    NUMEROCONTRATO: number,
    AGRUPACIONCOMERCIAL: group,
    CODIGOMONEDA: currency,
    MONTODISPONIBLE: cents(balance),
    GLOSACORTA: group === "CCM" ? "CTA VISTA VITEST" : "CTA CORRIENTE VITEST",
    GLOSAESTADO: "ACTIVA",
  });
  const withAccounts = (rows: unknown[]) =>
    file([], { accounts: { observedAt: "2026-10-05T01:02:03.000Z", rows } });

  it("reads checking and vista balances in both currencies", () => {
    const out = santanderAccountBalances(
      withAccounts([depositRow("CCC", "USD", 1216.99), depositRow("CCC", "CLP", 413_441, "000099990002"), depositRow("CCM", "CLP", 0, "007099990003")])
    );
    expect(out.reason).toBeNull();
    expect(out.payload).toEqual({
      issuer: "santander",
      observed_at: "2026-10-05T01:02:03.000Z",
      accounts: [
        { number: "005199990001", product: "checking", currency: "usd", balance: 1216.99, label: "CTA CORRIENTE VITEST", status: "ACTIVA" },
        { number: "000099990002", product: "checking", currency: "clp", balance: 413_441, label: "CTA CORRIENTE VITEST", status: "ACTIVA" },
        { number: "007099990003", product: "demand_deposit", currency: "clp", balance: 0, label: "CTA VISTA VITEST", status: "ACTIVA" },
      ],
    });
  });

  it("says why when there is nothing to send, and throws on a row it does not understand", () => {
    expect(santanderAccountBalances(file([])).reason).toMatch(/predates/);
    expect(santanderAccountBalances(file([], { accounts: null, accountsError: "no summary" })).reason).toBe("no summary");
    expect(() => santanderAccountBalances(withAccounts([depositRow("XYZ", "CLP", 1)]))).toThrow(/product group/);
    expect(() => santanderAccountBalances(withAccounts([{ ...depositRow("CCC", "CLP", 1), MONTODISPONIBLE: "12" }]))).toThrow(/18-digit/);
  });
});
