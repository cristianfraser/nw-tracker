/**
 * The DJ 1929 broker comparison (`brokerCompare.ts`): the basis the broker used is found and named,
 * never counted as a difference; a real difference, or a row on one side only, differs.
 * Synthetic figures only.
 */
import { describe, expect, it } from "vitest";
import type { Dj1929CsvRow } from "nw-tracker-contracts/formats/dj1929Csv";
import { compareDj1929Broker, type Dj1929BrokerAppInterest, type Dj1929BrokerAppRow, type Dj1929Rate } from "./brokerCompare.js";

const APP_RATE: Dj1929Rate = { date: "2025-12-31", clp: 900 };
const BROKER_RATE: Dj1929Rate = { date: "2026-01-02", clp: 910 };
const RATES = [{ date: "2025-12-30", clp: 905 }, APP_RATE, BROKER_RATE];
const PRICE_DATES = ["2025-12-29", "2025-12-30", "2025-12-31"];

const app = (over: Partial<Dj1929BrokerAppRow> = {}): Dj1929BrokerAppRow => ({
  ticker: "ZZA",
  name: "ZZ Alpha Fund",
  taxId: "000000ZZ1",
  units: 2,
  priceDate: "2025-12-31",
  closes: [
    { date: "2025-12-29", priceUsd: 101 },
    { date: "2025-12-30", priceUsd: 102 },
    { date: "2025-12-31", priceUsd: 100 },
  ],
  gainsClp: 1500,
  lossesClp: 0,
  dividends: [
    { grossUsd: 1.25, withholdingUsd: 0.19 },
    { grossUsd: 1.31, withholdingUsd: 0.2 },
  ],
  ...over,
});

const asset = (value: number, gains = 1500, losses = 0): Dj1929CsvRow => ({
  operation: 13,
  name: "ZZ ALPHA FUND",
  taxId: "000000ZZ1",
  country: "US",
  valueDec31Clp: value,
  gainsClp: gains,
  lossesClp: losses,
});
const dividend = (gross: number, tax: number): Dj1929CsvRow => ({
  operation: 10,
  name: "ZZ ALPHA FUND",
  taxId: "000000ZZ1",
  country: "US",
  domicile: "1 Test Street",
  city: "Springfield",
  dividendsClp: gross,
  taxPaidClp: tax,
});
const file = (rows: Dj1929CsvRow[]) => ({ broker: "zzbroker", fileName: "dj1929.csv", receivedAt: "2026-03-20T12:00:00Z", rows });
const compare = (rows: Dj1929CsvRow[], appRows = [app()], appInterest: Dj1929BrokerAppInterest | null = null) =>
  compareDj1929Broker({ file: file(rows), app: appRows, appInterest, appRate: APP_RATE, rates: RATES, priceDates: PRICE_DATES });
const interest = (clp: number, name = "SWEEP", taxId: string | null = null): Dj1929CsvRow => ({
  operation: 11, name, taxId, country: "US", domicile: null, city: null, interestClp: clp, taxPaidClp: null,
});
const appInterest: Dj1929BrokerAppInterest = { name: "ZZ Clearing LLC", taxId: "12-3456789", country: "US", creditsUsd: [1.004, 2.006] };

describe("compareDj1929Broker", () => {
  it("agrees at the app's own basis and names no basis", () => {
    // 2 × 100 × 900; dividends 1125 + 1179, tax 171 + 180
    const r = compare([asset(180000), dividend(2304, 351)]);
    expect(r.status).toBe("agrees");
    expect(r.rate).toBeNull();
    expect(r.price_date).toBeNull();
  });

  it("finds a broker's other rate and close day, names them and does not differ", () => {
    // 2 × 102 × 910 = 185640; dividends round(1.25×910)+round(1.31×910) = 1138 + 1192; tax 173 + 182
    const r = compare([asset(185640), dividend(2330, 355)]);
    expect(r.status).toBe("agrees");
    expect(r.rate).toEqual(BROKER_RATE);
    expect(r.price_date).toBe("2025-12-30");
    const value = r.rows[0]?.fields.find((f) => f.field === "value_dec31");
    expect(value).toMatchObject({ app: 180000, app_at_broker_basis: 185640, informed: 185640, differs: false });
  });

  it("differs on a value no basis reproduces", () => {
    const r = compare([asset(190000), dividend(2304, 351)]);
    expect(r.status).toBe("differs");
    expect(r.rows[0]?.fields.find((f) => f.field === "value_dec31")?.differs).toBe(true);
  });

  it("differs on gains, which are compared as the F22 states them", () => {
    const r = compare([asset(180000, 1600), dividend(2304, 351)]);
    expect(r.status).toBe("differs");
    expect(r.rows[0]?.fields.find((f) => f.field === "gains")?.differs).toBe(true);
  });

  it("a row on one side only differs", () => {
    const onlyApp = compare([asset(180000)]);
    expect(onlyApp.status).toBe("differs");
    expect(onlyApp.rows.find((x) => x.operation === 10)?.only).toBe("app");

    const other = { ...asset(5000, 0), taxId: "000000ZZ9", name: "ZZ OTHER" };
    const onlyFile = compare([asset(180000), dividend(2304, 351), other]);
    expect(onlyFile.status).toBe("differs");
    expect(onlyFile.rows.find((x) => x.tax_id === "000000ZZ9")?.only).toBe("file");
  });

  it("allows a share count off in the sixth decimal, and not more", () => {
    // 1 share × 6000 × 900 = 5.400.000; tolerance 1 + 0,00001 × 6000 × 900 = 55 pesos
    const big = [app({ units: 1, dividends: [], closes: [{ date: "2025-12-31", priceUsd: 6000 }] })];
    expect(compare([asset(5_400_030)], big).status).toBe("agrees");
    expect(compare([asset(5_400_100)], big).status).toBe("differs");
  });

  it("holds the broker's interest to the app's at the basis it found, each credit rounded, whatever the payer's name", () => {
    // Basis 910 (from the asset row): round(1.004×910) + round(2.006×910) = 914 + 1825 = 2739
    const r = compare([asset(185640), dividend(2330, 355), interest(2739)], [app()], appInterest);
    expect(r.status).toBe("agrees");
    const row = r.rows.find((x) => x.operation === 11);
    expect(row).toMatchObject({ tax_id: "12-3456789", name: "ZZ Clearing LLC", only: null });
    expect(row?.fields[0]).toMatchObject({ field: "interest", app: 904 + 1805, app_at_broker_basis: 2739, informed: 2739, differs: false });
    // Within one peso per credit; beyond it differs.
    expect(compare([asset(185640), dividend(2330, 355), interest(2741)], [app()], appInterest).status).toBe("agrees");
    expect(compare([asset(185640), dividend(2330, 355), interest(2745)], [app()], appInterest).status).toBe("differs");
  });

  it("interest on one side only differs", () => {
    expect(compare([asset(180000), dividend(2304, 351)], [app()], appInterest).rows.find((x) => x.operation === 11)?.only).toBe("app");
    const onlyFile = compare([asset(180000), dividend(2304, 351), interest(500)]);
    expect(onlyFile.status).toBe("differs");
    expect(onlyFile.rows.find((x) => x.operation === 11)).toMatchObject({ only: "file", name: "SWEEP", tax_id: null });
  });
});
