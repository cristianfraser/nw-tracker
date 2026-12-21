import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { unemploymentFundBalanceKind } from "nw-tracker-contracts";
import { AFC_CIC_SERIES_KEY } from "./afcCicSeries.js";
import { leafAssetGroupIdForKindSlug } from "./assetGroupTree.js";
import { db } from "./db.js";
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
