import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { unemploymentFundBalanceKind } from "nw-tracker-contracts";
import { AFC_CIC_SERIES_KEY } from "./afcCicSeries.js";
import { applyUnemploymentFundDocuments } from "./afcCertImport.js";
import { leafAssetGroupIdForKindSlug } from "./assetGroupTree.js";
import { db } from "./db.js";
import { maxFirstSeenSeq } from "./flows/flowFirstSeen.js";
import { afpCuotasCumulativeThroughDate } from "./afpUnoValuation.js";
import { listAccountMovementsForApi } from "./accountMovementsApi.js";
import { deleteMovements } from "./movementWrites.js";
import { provisionalFeeMovementIds } from "./unemploymentFundProvisionalFees.js";
import {
  AFC_CUOTAS_BAND_REL,
  afcSaldoPriceDay,
  applyUnemploymentFundBalance,
  unemploymentFundConditionKey,
} from "./unemploymentFundBalanceApply.js";

/**
 * A synthetic AFC account on the `afc_cic` series (the test person has none): 500 cuotas since
 * 1990, valor cuota 4000 on every far-future day the reads are priced at, so the stated pesos read
 * back in cuotas — except Thursday 2097-05-30, which the lag test prices apart.
 */
const PX = 4000;
const CUOTAS = 500;
const OLD_DAY = "1990-01-02";
/** Wednesday 2097-05-29 through Tuesday 2097-06-04 (the reads fall on Sat 06-01 … Tue 06-04). */
const PRICE_DAYS = ["2097-05-29", "2097-05-31", "2097-06-01", "2097-06-02", "2097-06-03", "2097-06-04"];
const THURSDAY = "2097-05-30";
const THURSDAY_PX = 4100;
const NOTE = "vitest:afc-balance";

let accountId = 0;
let reads = 0;

function read(day: string, pesos: number | null, month: string | null = "1990-01") {
  reads += 1;
  const payload = unemploymentFundBalanceKind.payload.parse({
    provider: "afc",
    read_at: `${day}T12:${String(reads).padStart(2, "0")}:00-04:00`,
    balance_pesos: pesos,
    last_contribution_month: month,
    unavailable_reason: pesos == null ? "not available" : null,
  });
  return applyUnemploymentFundBalance(payload);
}

const verdict = (d: ReturnType<typeof read>, check: "cuotas" | "contribution_month") => d.verdicts.find((v) => v.check === check);

const openCount = (check: "cuotas" | "contribution_month") =>
  (
    db
      .prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`)
      .get(unemploymentFundConditionKey(check, accountId)) as { n: number }
  ).n;

beforeAll(() => {
  accountId = Number(
    db
      .prepare(`INSERT INTO accounts (asset_group_id, name, notes, fund_series_key, exclude_from_group_totals) VALUES (?, 'AFC balance vitest', ?, ?, 0)`)
      .run(leafAssetGroupIdForKindSlug("afc"), NOTE, AFC_CIC_SERIES_KEY).lastInsertRowid
  );
  const px = db.prepare(`INSERT INTO fund_unit_daily (series_key, day, unit_value, note) VALUES (?, ?, ?, ?)`);
  px.run(AFC_CIC_SERIES_KEY, OLD_DAY, PX, NOTE);
  for (const day of PRICE_DAYS) px.run(AFC_CIC_SERIES_KEY, day, PX, NOTE);
  px.run(AFC_CIC_SERIES_KEY, THURSDAY, THURSDAY_PX, NOTE);
  const mv = db
    .prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, units_delta) VALUES (?, ?, 'clp', ?, ?, ?)`)
    .run(accountId, CUOTAS * PX, OLD_DAY, "AFC cotizacion vitest", CUOTAS);
  db.prepare(`INSERT INTO pension_contribution_periods (movement_id, period_month) VALUES (?, '1990-01')`).run(Number(mv.lastInsertRowid));
});

afterEach(() => {
  deleteMovements([...provisionalFeeMovementIds()]);
  db.prepare(`DELETE FROM unemployment_fund_reads WHERE account_id = ?`).run(accountId);
  db.prepare(`DELETE FROM app_messages WHERE condition_key IN (?, ?)`).run(
    unemploymentFundConditionKey("cuotas", accountId),
    unemploymentFundConditionKey("contribution_month", accountId)
  );
});

afterAll(() => {
  db.prepare(`DELETE FROM pension_contribution_periods WHERE movement_id IN (SELECT id FROM movements WHERE account_id = ?)`).run(accountId);
  db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(accountId);
  db.prepare(`DELETE FROM fund_unit_daily WHERE series_key = ? AND note = ?`).run(AFC_CIC_SERIES_KEY, NOTE);
  db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
});

describe("applyUnemploymentFundBalance verdicts", () => {
  it("prices the AFC's saldo at the valor cuota of the second business day before the read", () => {
    expect(afcSaldoPriceDay("2097-06-01")).toBe(THURSDAY); // Saturday
    expect(afcSaldoPriceDay("2097-06-03")).toBe(THURSDAY); // Monday
    expect(afcSaldoPriceDay("2097-06-04")).toBe("2097-05-31"); // Tuesday → Friday
    const d = read("2097-06-03", CUOTAS * THURSDAY_PX);
    expect(verdict(d, "cuotas")).toMatchObject({ status: "ok", stated: CUOTAS });
  });

  it("compares in cuotas: a commission drift inside the band is ok, whatever the pesos", () => {
    const inside = Math.round(CUOTAS * (1 - AFC_CUOTAS_BAND_REL / 2) * PX);
    const d = read("2097-06-04", inside);
    expect(verdict(d, "cuotas")).toMatchObject({ status: "ok", diff: 0, streak: 0, app: CUOTAS });
    expect(verdict(d, "contribution_month")).toMatchObject({ status: "ok", diff: 0 });
  });

  it("a cuota difference standing two reads notifies once; one that agrees resolves it", () => {
    const missing = (CUOTAS - 10) * PX; // a month's contribution the ledger counts and the AFC does not
    expect(verdict(read("2097-06-04", missing), "cuotas")).toMatchObject({ status: "mismatch", streak: 1, notified: false });
    expect(verdict(read("2097-06-04", missing), "cuotas")).toMatchObject({ diff: 10, streak: 2, notified: true });
    expect(verdict(read("2097-06-04", missing + 1), "cuotas")).toMatchObject({ streak: 3, notified: false });
    expect(openCount("cuotas")).toBe(1);
    expect(verdict(read("2097-06-04", CUOTAS * PX), "cuotas")).toMatchObject({ status: "ok", resolved: 1 });
    expect(openCount("cuotas")).toBe(0);
  });

  it("the credited month is a verdict of its own; no balance judges no cuotas", () => {
    const first = read("2097-06-01", null, "1990-03");
    expect(verdict(first, "cuotas")).toBeUndefined();
    expect(verdict(first, "contribution_month")).toMatchObject({ status: "mismatch", diff: 2, streak: 1 });
    expect(verdict(read("2097-06-02", null, "1990-03"), "contribution_month")).toMatchObject({ streak: 2, notified: true });
    expect(openCount("contribution_month")).toBe(1);
    expect(openCount("cuotas")).toBe(0);
  });
});

describe("the AFC's commission, booked as provisional", () => {
  // Reads of Tuesday 06-04, Wednesday 06-05 and Thursday 06-06, priced on 05-31, 06-03 and 06-04.
  const FEE = 0.02;
  const ledger = () => Math.round(afpCuotasCumulativeThroughDate(accountId, "2097-06-30") * 10_000) / 10_000;
  const pesos = (cuotas: number) => Math.round(cuotas * PX);

  it("books what two reads priced on different days agree on, once, and shows it as provisional", () => {
    const first = read("2097-06-04", pesos(CUOTAS - FEE));
    expect(first.provisional_fee).toBeNull();
    expect(read("2097-06-04", pesos(CUOTAS - FEE)).provisional_fee).toBeNull(); // the same price day proves nothing more
    const second = read("2097-06-05", pesos(CUOTAS - FEE));
    expect(second.provisional_fee).toMatchObject({ cuotas: FEE, amount_clp: FEE * PX });
    expect(ledger()).toBe(CUOTAS - FEE);
    const row = listAccountMovementsForApi(accountId).find((m) => m.id === second.provisional_fee!.movement_id)!;
    expect(row).toMatchObject({ occurred_on: "2097-05-31", flow_type: "cash_fee", flow_type_name: { key: "cash_fee_provisional" }, money_direction: "out" });
    expect(read("2097-06-06", pesos(CUOTAS - FEE)).provisional_fee).toBeNull();
    // The check still counts the ledger without it.
    expect(verdict(read("2097-06-06", pesos(CUOTAS - FEE)), "cuotas")).toMatchObject({ status: "ok", app: CUOTAS });
  });

  it("books nothing when the reads disagree, the AFC is above the ledger, or its month is not the ledger's", () => {
    read("2097-06-04", pesos(CUOTAS));
    expect(read("2097-06-05", pesos(CUOTAS - FEE)).provisional_fee).toBeNull();
    db.prepare(`DELETE FROM unemployment_fund_reads WHERE account_id = ?`).run(accountId);
    read("2097-06-04", pesos(CUOTAS + FEE));
    expect(read("2097-06-05", pesos(CUOTAS + FEE)).provisional_fee).toBeNull();
    db.prepare(`DELETE FROM unemployment_fund_reads WHERE account_id = ?`).run(accountId);
    read("2097-06-04", pesos(CUOTAS - FEE), "1990-02");
    expect(read("2097-06-05", pesos(CUOTAS - FEE), "1990-02").provisional_fee).toBeNull();
    expect(ledger()).toBe(CUOTAS);
  });

  it("never exceeds the check's band in total: past it nothing is booked and the check notifies", () => {
    const band = CUOTAS * AFC_CUOTAS_BAND_REL;
    read("2097-06-04", pesos(CUOTAS - band * 0.8));
    expect(read("2097-06-05", pesos(CUOTAS - band * 0.8)).provisional_fee).not.toBeNull();
    const beyond = pesos(CUOTAS - band * 1.2);
    expect(verdict(read("2097-06-05", beyond), "cuotas")).toMatchObject({ status: "mismatch", streak: 1 });
    const last = read("2097-06-06", beyond);
    expect(last.provisional_fee).toBeNull();
    expect(verdict(last, "cuotas")).toMatchObject({ status: "mismatch", notified: true });
    expect(ledger()).toBe(CUOTAS - band * 0.8);
  });

  it("a cartola deletes the rows through its closing and keeps the later ones", () => {
    read("2097-06-04", pesos(CUOTAS - FEE));
    read("2097-06-05", pesos(CUOTAS - FEE)); // dated 05-31
    read("2097-06-05", pesos(CUOTAS - 2 * FEE));
    read("2097-06-06", pesos(CUOTAS - 2 * FEE)); // dated 06-03
    expect(ledger()).toBe(CUOTAS - 2 * FEE);
    const booked = maxFirstSeenSeq();
    // The cartola states 0,03 cuotas of commission through its closing; 06-03's step stays on top.
    applyUnemploymentFundDocuments({
      provider: "afc",
      certificate: { legs: [], total: 0 },
      statements: [
        {
          period_from: "2097-05-29",
          period_to: "2097-05-31",
          opening: { date: "2097-05-29", balance: pesos(CUOTAS) },
          contributions: 0,
          other_income: 0,
          gain: 0,
          total_income: 0,
          commissions: 120,
          other_outflows: 0,
          account_use: 0,
          total_outflows: 120,
          closing: { date: "2097-05-31", balance: pesos(CUOTAS - 0.03) },
          detail: [],
        },
      ],
    });
    const fees = listAccountMovementsForApi(accountId).filter((m) => m.flow_type === "cash_fee");
    expect(fees.map((m) => [m.occurred_on, m.units_delta, m.flow_type_name.key])).toEqual([
      ["2097-06-03", -FEE, "cash_fee_provisional"],
      ["2097-05-31", -0.03, "cash_fee"],
    ]);
    // The commission was known: its row takes the provisional one's place.
    expect(maxFirstSeenSeq()).toBe(booked);
    deleteMovements(fees.map((m) => m.id));
  });
});
