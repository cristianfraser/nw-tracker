import { addCalendarMonths, type PensionAccountCertificatesPayload, type PensionMovement } from "nw-tracker-contracts";
import { describe, expect, it } from "vitest";
import { getMergedDepositInflowEventsForAccount } from "./accountDeposits.js";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { findAfpAccountId } from "./afpAccounts.js";
import { AFP_UNO_CUOTA_SERIES_KEY } from "./afpUnoSeries.js";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import { getBucketDailySeries } from "./dailySeries.js";
import { buildDashboardAccountRow } from "./dashboardAccounts.js";
import { db } from "./db.js";
import { rolledBack } from "./ingestReceiver.js";
import { minorAmountSql } from "./moneySql.js";
import { applyPensionAccountBalance, applyPensionAccountCertificates, fetchPensionPrices } from "./pensionAccountCertificatesApply.js";
import type { SpAfpFundUnitRow } from "./spAfpFundUnits.js";

/**
 * The pension source on an install with no account: a synthetic member who contributes 10 cuotas each
 * month of 2022, 100 held before. Each day's unit value is 1.000 plus one peso a day, so no two days share one.
 */
const unoAccountId = () => findAfpAccountId({ afp: "uno", fund: "A" });
const RUT = "11.111.111-1";
const PRICES: SpAfpFundUnitRow[] = Array.from({ length: 730 }, (_, i) => ({
  afp: "uno",
  fund: "A",
  day: chileCalendarAddDays("2021-01-01", i),
  unit_value: 1000 + i,
  provisional: false,
}));
const priceOn = (day: string) => PRICES.find((p) => p.day === day)!.unit_value;
const month = (m: number) => `2022-${String(m).padStart(2, "0")}`;

/** The 11th, or the Friday before it in June: a weekend has no value of its own. */
const contributionDay = (m: number) => `${month(m)}-${m === 6 ? "10" : "11"}`;

/** The certificates read on the 22nd of `to`, one contribution a month. */
function read(from: number, to: number, extra: PensionMovement[] = []): PensionAccountCertificatesPayload {
  const months = Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const cuotas = 100 + 10 * to;
  const valor = priceOn(`${month(to)}-${to === 6 ? "17" : "19"}`);
  const window = { from_period: month(from), to_period: month(to), issued_on: `${month(to)}-20` };
  return {
    manager: "uno",
    product: "mandatory",
    read_at: `${month(to)}-22T15:00:00Z`,
    holdings: [{ fund: "A", cuotas, valor_cuota: valor, pesos: Math.round(cuotas * valor) }],
    recent_movements: [],
    contributions: {
      ...window,
      folio: "F1",
      rows: months.map((m) => {
        const valor_cuota = priceOn(contributionDay(m));
        return { period: month(m), description: "COTIZACION NORMAL", paid_on: `${month(m)}-10`, pesos: 10 * valor_cuota, cuotas: 10, valor_cuota, payer_rut: RUT, fund: "A" };
      }),
    },
    movements: [{
      ...window,
      folio: "F2",
      fund: "A",
      rows: [
        ...months.map((m): PensionMovement => {
          const valor_cuota = priceOn(contributionDay(m));
          return { period: month(m), direction: "credit", code: "110101", description: "COTIZACION", pesos: 10 * valor_cuota, cuotas: 10, valor_cuota, employer_rut: RUT, fund: "A" };
        }),
        ...extra,
      ],
    }],
  };
}

function fromZero(fn: () => void): void {
  rolledBack(() => {
    db.prepare(`UPDATE accounts SET import_key = 'test:pension-from-zero|parked', fund_series_key = 'afp_modelo_cuota_a' WHERE import_key = 'import:afp|afp=uno|fund=A'`).run();
    db.prepare(`DELETE FROM fund_unit_daily WHERE series_key = ?`).run(AFP_UNO_CUOTA_SERIES_KEY);
    db.prepare(`DELETE FROM pension_fund_unit_official WHERE afp = 'uno'`).run();
    fn();
  });
}

async function rolledBackAsync(fn: () => Promise<void>): Promise<void> {
  db.exec("BEGIN");
  try {
    await fn();
  } finally {
    db.exec("ROLLBACK");
  }
}

const ledger = (id: number) =>
  db
    .prepare(`SELECT id, occurred_on AS day, ${minorAmountSql("amount_minor", "currency")} AS amount, units_delta AS cuotas FROM movements WHERE account_id = ? ORDER BY occurred_on, id`)
    .all(id) as { id: number; day: string; amount: number; cuotas: number }[];
const rows = (id: number) => ledger(id).map((r) => [r.day, r.amount, r.cuotas]);
const send = (p: PensionAccountCertificatesPayload) => applyPensionAccountCertificates(p, "test:pension-from-zero", PRICES);

describe("pension certificates on an install with no account", () => {
  it("create the account, its prices, what it held before and the contributions; a second send changes nothing", () => {
    fromZero(() => {
      const first = send(read(3, 6));
      expect(first).toMatchObject({ applied: true, inserted: 5, problems: [], funds: [{ fund: "A", value_check: { status: "match" } }] });
      const id = unoAccountId()!;
      expect(first.funds[0]!.account_id).toBe(id);
      expect(db.prepare(`SELECT name, fund_series_key, color_rgb IS NOT NULL AS coloured FROM accounts WHERE id = ?`).get(id)).toEqual({
        name: "UNO-A",
        fund_series_key: AFP_UNO_CUOTA_SERIES_KEY,
        coloured: 1,
      });
      // A value shows on the next business day; the opening row is the day before the first one.
      expect(rows(id).map(([day, , cuotas]) => [day, cuotas])).toEqual([
        ["2022-03-13", 120],
        ["2022-03-14", 10],
        ["2022-04-12", 10],
        ["2022-05-12", 10],
        ["2022-06-13", 10],
      ]);
      expect(accountMarkClpAtYmd(id, "2022-04-30")?.value_clp).toBe(140 * priceOn("2022-04-28"));
      // Capital of its day, no contribution: only the certificate's four are listed movements.
      const kinds = db.prepare(`SELECT flow_kind FROM movements WHERE account_id = ? ORDER BY occurred_on, id`).pluck().all(id);
      expect(kinds.map((k) => k === "opening_balance")).toEqual([true, false, false, false, false]);
      expect(getMergedDepositInflowEventsForAccount(id).map((e) => e.amt)).toEqual(ledger(id).map((r) => r.amount));
      const before = ledger(id);
      expect(send(read(3, 6))).toMatchObject({ applied: true, inserted: 0, problems: [] });
      expect(ledger(id)).toEqual(before);
    });
  });

  it("give the same ledger in whichever order they arrive", () => {
    const results: unknown[] = [];
    const reads = [read(1, 4), read(3, 6), read(6, 8)];
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 0, 2], [1, 2, 0]]) {
      fromZero(() => {
        for (const i of order) expect(send(reads[i]!).problems).toEqual([]);
        results.push(rows(unoAccountId()!));
      });
    }
    expect(results[0]).toHaveLength(9);
    for (const r of results) expect(r).toEqual(results[0]);
  });

  it("in full after a year's were applied, give the ledger the full ones give alone", () => {
    const results: unknown[] = [];
    for (const order of [[read(1, 8)], [read(3, 6), read(1, 8)]]) {
      fromZero(() => {
        for (const p of order) expect(send(p).problems).toEqual([]);
        results.push(rows(unoAccountId()!));
      });
    }
    expect(results[0]).toHaveLength(9);
    expect(results[1]).toEqual(results[0]);
  });

  it("refuse a read that leaves a month between it and the ledger unlisted, until that month arrives", () => {
    const [early, middle, late] = [read(1, 4), read(3, 6), read(6, 8)];
    for (const [first, second, ledgerHolds, states] of [[early, late, 170, 180], [late, early, 150, 140]] as const) {
      fromZero(() => {
        send(first);
        expect(send(second).problems.join()).toContain(`the ledger would hold ${ledgerHolds}.0000 cuotas; the fund manager states ${states}.0000`);
        expect(send(middle).problems).toEqual([]);
        expect(send(second).problems).toEqual([]);
        expect(rows(unoAccountId()!)).toHaveLength(9);
      });
    }
  });

  it("keep an account a refused read created, holding nothing, on every surface", () => {
    fromZero(() => {
      const unlisted: PensionMovement = { period: "2022-06", direction: "credit", code: "110101", description: "COTIZACION", pesos: 1_000, cuotas: 1, valor_cuota: priceOn("2022-06-15"), employer_rut: RUT, fund: "A" };
      const refused = send(read(3, 6, [unlisted]));
      expect(refused).toMatchObject({ applied: false, inserted: 0 });
      expect(refused.problems.join()).toMatch(/not on the contributions certificate/);
      const id = unoAccountId()!;
      expect(ledger(id)).toEqual([]);
      buildDashboardAccountRow(id, "clp");
      getBucketDailySeries([{ account_id: id, bucket_slug: "afp" }], { unit: "clp", days: 90, now: new Date("2022-07-15T15:00:00Z") });
      expect(send(read(3, 6))).toMatchObject({ applied: true, inserted: 5, problems: [] });
    });
  });

  it("add no opening row to a ledger that already holds one, however wrong its total", () => {
    fromZero(() => {
      send(read(3, 6));
      const wrong = read(5, 7);
      wrong.holdings = wrong.holdings.map((h) => ({ ...h, cuotas: 175, pesos: Math.round(175 * h.valor_cuota) }));
      expect(send(wrong).problems.join()).toMatch(/the ledger would hold 170\.0000 cuotas; the fund manager states 175\.0000/);
      expect(ledger(unoAccountId()!)).toHaveLength(5);
    });
  });
});

describe("the nightly balance and the prices", () => {
  it("asks for all the certificates there are while there is no account, and creates none", () => {
    fromZero(() => {
      const { manager, product, holdings, read_at } = read(3, 6);
      const payload = { manager, product, holdings, read_at, recent_movements: [] };
      expect(applyPensionAccountBalance(payload)).toMatchObject({ certificates_needed: true, problems: [], funds: [{ account_id: null, history: "full" }] });
      expect(applyPensionAccountBalance({ ...payload, holdings: holdings.map((h) => ({ ...h, cuotas: 0, pesos: 0 })) })).toMatchObject({ certificates_needed: false });
      expect(unoAccountId()).toBeNull();
      send(read(3, 6));
      expect(applyPensionAccountBalance(payload).funds).toMatchObject([{ certificates_needed: false, history: "recent" }]);
      // A fund the site stopped stating is stated at nothing.
      expect(applyPensionAccountBalance({ ...payload, holdings: [] }).funds).toMatchObject([{ fund: "A", stated_cuotas: 0, ledger_cuotas: 160, certificates_needed: true }]);
    });
  });

  it("reads the years with no stored value in one go, never before the source's first", async () => {
    await rolledBackAsync(async () => {
      db.prepare(`DELETE FROM pension_fund_unit_official`).run();
      const store = (day: string) => db.prepare(`INSERT INTO pension_fund_unit_official (afp, fund, day, unit_value, provisional, fetched_at) VALUES ('uno', 'A', ?, 1, 0, '')`).run(day);
      store("2012-12-31");
      const payload = read(3, 6);
      const asked: unknown[] = [];
      const from = (period: string) => ({ ...payload, movements: payload.movements.map((m) => ({ ...m, rows: m.rows.map((r) => ({ ...r, period })) })) });
      const fetchYears = async (...args: unknown[]) => {
        asked.push(args);
        return PRICES.slice(0, 1);
      };
      const thisYear = Number(chileCalendarTodayYmd().slice(0, 4));
      // Six months before the first row: from 2009 on.
      expect(await fetchPensionPrices(from("2010-03"), fetchYears)).toHaveLength(2);
      await fetchPensionPrices(from("1990-01"), fetchYears);
      // A fund the account no longer holds needs the years around its rows alone: 2010-03 and eighteen months.
      const left = from("2010-03");
      await fetchPensionPrices({ ...left, holdings: [] }, fetchYears);
      expect(asked.splice(4)).toEqual([["A", 2009, 2011]]);
      // A nightly's oldest row, twelve períodos back, reaches this year: held or left, it asks for the same.
      await fetchPensionPrices({ ...from(addCalendarMonths(chileCalendarTodayYmd().slice(0, 7), -12)), holdings: [] }, fetchYears);
      expect(asked.splice(4)).toEqual([["A", expect.any(Number), thisYear]]);
      store(chileCalendarTodayYmd());
      await fetchPensionPrices(from(`${thisYear}-10`), fetchYears);
      expect(asked).toEqual([["A", 2009, 2011], ["A", 2013, thisYear], ["A", 2002, 2011], ["A", 2013, thisYear]]);
    });
  });
});
