import { pensionAccountCertificatesKind, type PensionAccountCertificatesPayload, type PensionMovement } from "nw-tracker-contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { getMergedDepositInflowEventsForAccount } from "./accountDeposits.js";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { valuationSeriesMonthlyPerformance } from "./accountPerformance.js";
import { findAfpAccountId } from "./afpAccounts.js";
import { endAfpDisplay } from "./afpUnoOfficialSync.js";
import { openAppMessageKeys } from "./appMessages.js";
import { chileCalendarAddDays } from "./chileDate.js";
import { buildDashboardAccountRow } from "./dashboardAccounts.js";
import { db } from "./db.js";
import { loadFundTaxLotEvents } from "./fundTaxLotEvents.js";
import { rolledBack } from "./ingestReceiver.js";
import { ledgerMovementDirection, listedLedgerMovements } from "./latestMovements.js";
import { getMarketSeriesPayload } from "./marketSeries.js";
import { listAccountMovementsForApi } from "./accountMovementsApi.js";
import { deleteMovements } from "./movementWrites.js";
import { minorAmountSql } from "./moneySql.js";
import { applyPensionAccountBalance, applyPensionAccountCertificates } from "./pensionAccountCertificatesApply.js";
import { upsertSpAfpFundUnits, type SpAfpFundUnitRow } from "./spAfpFundUnits.js";
import { realizeTaxLots } from "./taxLots.js";

/**
 * A synthetic member's whole life at three invented managers, zeta, omega and kappa, in fund A. Each manager
 * has a price level of its own and one peso more each day, so a price names its manager and its day.
 */
const RUT = "11.111.111-1";
const LEVEL: Record<string, number> = { zeta: 10_000, omega: 20_000, kappa: 50_000 };
const FROM = "2021-01-01";
const DAYS = 730;
const priceOn = (afp: string, day: string) => LEVEL[afp]! + Math.round((Date.parse(day) - Date.parse(FROM)) / 86_400_000);
const PRICES: SpAfpFundUnitRow[] = Object.keys(LEVEL).flatMap((afp) =>
  Array.from({ length: DAYS }, (_, i) => {
    const day = chileCalendarAddDays(FROM, i);
    return { afp, fund: "A", day, unit_value: priceOn(afp, day), provisional: false };
  })
);

function row(afp: string, code: string, day: string, cuotas: number, pesos = Math.round(Math.abs(cuotas) * priceOn(afp, day))): PensionMovement {
  return {
    period: day.slice(0, 7), direction: cuotas < 0 ? "debit" : "credit", code, description: `code ${code}`, pesos,
    cuotas: Math.abs(cuotas), valor_cuota: priceOn(afp, day), employer_rut: code === "110101" ? RUT : null, fund: "A",
  };
}

const bought = (afp: string, day: string, pesos: number) => Math.round((pesos / priceOn(afp, day)) * 100) / 100;
const LEFT_ZETA = row("zeta", "120700", "2021-06-10", -30);
const AT_OMEGA = row("omega", "110710", "2021-06-17", bought("omega", "2021-06-17", LEFT_ZETA.pesos));
const LEFT_OMEGA = row("omega", "120700", "2022-02-10", -(AT_OMEGA.cuotas + 4));
const AT_KAPPA = row("kappa", "110710", "2022-02-17", bought("kappa", "2022-02-17", LEFT_OMEGA.pesos));
const EARLIER = [
  row("zeta", "110101", "2021-03-11", 10),
  row("zeta", "110101", "2021-04-12", 21),
  row("zeta", "120506", "2021-04-12", -1),
  LEFT_ZETA, AT_OMEGA,
  row("omega", "110101", "2021-09-13", 4),
  LEFT_OMEGA, AT_KAPPA,
];
const OWN = ["2022-04-11", "2022-06-10", "2022-08-11", "2022-10-12"].map((day, i) => row("kappa", "110101", day, 1 + i));
const ownThrough = (day: string) => OWN.filter((r) => r.period <= day.slice(0, 7));
const total = (day: string) => Math.round((AT_KAPPA.cuotas + ownThrough(day).reduce((t, r) => t + r.cuotas, 0)) * 100) / 100;

const tuesdayAfter = (day: string) => chileCalendarAddDays(day, (9 - new Date(`${day}T12:00:00Z`).getUTCDay()) % 7);

/** The pair read on a day, a Tuesday: the whole life unless `from` starts it later. The site's price is Friday's. */
function read(readDay: string, { from = "2020-01", rows = [...EARLIER, ...OWN], stated = total(readDay), ...rest }: { from?: string; rows?: PensionMovement[]; stated?: number; balance_source?: "certificate" } = {}): PensionAccountCertificatesPayload {
  const listed = rows.filter((r) => r.period >= from && r.period <= readDay.slice(0, 7));
  const header = { issued_on: readDay, from_period: from, to_period: readDay.slice(0, 7) };
  const valor_cuota = priceOn("kappa", chileCalendarAddDays(readDay, -4));
  const payload = {
    manager: "kappa",
    product: "mandatory" as const,
    read_at: `${readDay}T15:00:00Z`,
    holdings: [{ fund: "A", cuotas: stated, valor_cuota, pesos: Math.round(stated * valor_cuota) }],
    recent_movements: [],
    contributions: {
      ...header,
      folio: "F1",
      rows: listed.filter((r) => r.code === "110101").map((r) => ({ period: r.period, description: "COTIZACION NORMAL", paid_on: `${r.period}-10`, pesos: r.pesos, cuotas: r.cuotas, valor_cuota: r.valor_cuota, payer_rut: RUT, fund: "A" })),
    },
    movements: [{ ...header, folio: "F2", joined_system_on: "2021-02-15", fund: "A", rows: listed }],
    ...rest,
  };
  return pensionAccountCertificatesKind.payload.parse(payload);
}

const send = (p: PensionAccountCertificatesPayload) => applyPensionAccountCertificates(p, "test:pension-whole", PRICES);
const kappa = () => findAfpAccountId({ afp: "kappa", fund: "A" })!;
const rows = () =>
  db.prepare(`SELECT occurred_on AS day, ${minorAmountSql("amount_minor", "currency")} AS amount, units_delta AS cuotas, flow_kind AS kind FROM movements WHERE account_id = ? ORDER BY occurred_on, id`).all(kappa()) as {
    day: string; amount: number; cuotas: number; kind: string | null;
  }[];
const prices = () => db.prepare(`SELECT day, unit_value FROM fund_unit_daily WHERE series_key = 'afp_kappa_cuota_a__whole' ORDER BY day`).all() as { day: string; unit_value: number }[];
const stays = () => db.prepare(`SELECT afp, from_day, sold_on FROM pension_account_stays WHERE account_id = ? ORDER BY seq`).all(kappa());
const pensionAccounts = () => db.prepare(`SELECT COUNT(*) FROM accounts WHERE fund_series_key LIKE 'afp%zeta%' OR fund_series_key LIKE 'afp%omega%'`).pluck().get();
const valueOn = (day: string) => accountMarkClpAtYmd(kappa(), day)?.value_clp ?? null;
const told = () => openAppMessageKeys("pension-history:");
const reason = () => db.prepare(`SELECT body FROM app_messages WHERE condition_key LIKE 'pension-history:%' AND resolved_at IS NULL`).pluck().get();

/** No pension account holds anything. */
function fresh(fn: () => void): void {
  rolledBack(() => {
    const ofPension = `(SELECT id FROM accounts WHERE fund_series_key LIKE 'afp\\_%' ESCAPE '\\')`;
    db.prepare(`DELETE FROM movements WHERE account_id IN ${ofPension} OR from_account_id IN ${ofPension} OR to_account_id IN ${ofPension}`).run();
    upsertSpAfpFundUnits(PRICES, { dryRun: false });
    fn();
  });
}

const swap = (out: PensionMovement, arrived: PensionMovement) => Math.round((arrived.cuotas - out.cuotas) * 10_000) / 10_000;
const WHOLE = [
  { day: "2021-03-12", amount: EARLIER[0]!.pesos, cuotas: 10, kind: null },
  { day: "2021-04-13", amount: EARLIER[1]!.pesos - EARLIER[2]!.pesos, cuotas: 20, kind: null },
  { day: "2021-06-18", amount: 0, cuotas: swap(LEFT_ZETA, AT_OMEGA), kind: "pension_manager_change" },
  { day: "2021-09-14", amount: EARLIER[5]!.pesos, cuotas: 4, kind: null },
  { day: "2022-02-18", amount: 0, cuotas: swap(LEFT_OMEGA, AT_KAPPA), kind: "pension_manager_change" },
];

describe("the whole life of a member who changed manager, on an install with nothing on file", () => {
  it("is one account of the present manager, each year in its own manager's units and price", () => {
    fresh(() => {
      expect(send(read("2022-11-22"))).toMatchObject({ applied: true, problems: [], inserted: 9, funds: [{ opening: null, earlier_manager_rows: 0, value_check: { status: "match" } }] });
      expect(rows().slice(0, 5)).toEqual(WHOLE);
      expect(rows()).toHaveLength(9);
      expect(pensionAccounts()).toBe(0);
      expect(stays()).toEqual([
        { afp: "zeta", from_day: "2021-03-12", sold_on: "2021-06-11" },
        { afp: "omega", from_day: "2021-06-18", sold_on: "2022-02-11" },
        { afp: "kappa", from_day: "2022-02-18", sold_on: null },
      ]);
      expect(valueOn("2021-05-05")).toBe(30 * priceOn("zeta", "2021-05-04"));
      // In transit: what it was sold for.
      expect(valueOn("2021-06-15")).toBe(LEFT_ZETA.pesos);
      expect(valueOn("2021-10-06")).toBe(Math.round((AT_OMEGA.cuotas + 4) * priceOn("omega", "2021-10-05")));
      expect(valueOn("2022-02-15")).toBe(LEFT_OMEGA.pesos);
      expect(valueOn("2022-03-02")).toBe(Math.round(AT_KAPPA.cuotas * priceOn("kappa", "2022-03-01")));
      expect(told()).toEqual([]);
    });
  });

  it("shows a change of manager as no money: no deposit, no income, no units bought, no gain realized", () => {
    fresh(() => {
      send(read("2022-11-22"));
      const paid = rows().filter((r) => r.kind === null);
      expect(getMergedDepositInflowEventsForAccount(kappa()).map((e) => e.amt)).toEqual(paid.map((r) => r.amount));
      const listed = listedLedgerMovements().filter((r) => r.account_id === kappa() && r.flow_kind === "pension_manager_change");
      expect(listed.map((r) => ledgerMovementDirection(r).direction)).toEqual(["neutral", "neutral"]);
      const monthly = valuationSeriesMonthlyPerformance(kappa())!.monthly;
      const change = monthly.find((m) => m.as_of_date.startsWith("2021-06"))!;
      expect(change.net_capital_flow).toBe(0);
      // Two price levels a factor of two apart: read as one price, the month would double.
      expect(Math.abs(change.nominal_pl! / change.prior_closing!)).toBeLessThan(0.02);
      const ofAccount = listAccountMovementsForApi(kappa()).filter((r) => r.flow_kind === "pension_manager_change");
      expect(ofAccount.map((r) => r.money_direction)).toEqual([null, null]);
      const { openLots, disposals } = realizeTaxLots(loadFundTaxLotEvents(kappa(), (n) => n), "fifo");
      expect(disposals).toEqual([]);
      expect(openLots.reduce((t, l) => t + l.units, 0)).toBeCloseTo(total("2022-11-22"), 6);
      expect(openLots.reduce((t, l) => t + l.cost, 0)).toBe(paid.reduce((t, r) => t + r.amount, 0));
      buildDashboardAccountRow(kappa(), "clp");
    });
  });

  it("never touches a manager's published series, and shows none of its own among the markets", () => {
    fresh(() => {
      send(read("2022-11-22"));
      expect(db.prepare(`SELECT DISTINCT series_key FROM fund_unit_daily WHERE series_key LIKE 'afp_zeta%' OR series_key LIKE 'afp_omega%'`).all()).toEqual([]);
      const published = db.prepare(`SELECT day, unit_value FROM fund_unit_daily WHERE series_key = 'afp_kappa_cuota_a' ORDER BY day`).all() as { day: string; unit_value: number }[];
      expect(prices().filter((p) => p.day >= "2022-02-18")).toEqual(published.filter((p) => p.day >= "2022-02-18"));
      // Movements of before the test database's first dollar rate.
      db.prepare(`INSERT INTO fx_daily (date, clp_per_usd) VALUES ('2021-01-01', 700)`).run();
      expect(getMarketSeriesPayload("clp").fund_series_keys.filter((k) => k.includes("kappa"))).toEqual(["afp_kappa_cuota_a"]);
      endAfpDisplay({ afp: "kappa", fund: "A" }, "2022-12-01");
      expect(prices().at(-1)!.day).toBe("2022-12-01");
    });
  });

  it("writes nothing on a repeat, and later certificates add only their own rows", () => {
    fresh(() => {
      send(read("2022-08-23"));
      const before = [rows(), prices(), stays()];
      expect(send(read("2022-08-23"))).toMatchObject({ applied: true, inserted: 0, problems: [] });
      expect(send(read("2022-08-23", { from: "2022-01" }))).toMatchObject({ applied: true, inserted: 0, problems: [] });
      expect([rows(), prices(), stays()]).toEqual(before);
      const later = read("2022-11-22", { from: "2022-01" });
      expect(applyPensionAccountBalance({ manager: "kappa", product: "mandatory", read_at: later.read_at, holdings: later.holdings, recent_movements: [] })).toMatchObject({ certificates_needed: true, funds: [{ history: "recent" }] });
      expect(send(later)).toMatchObject({ applied: true, inserted: 1, problems: [] });
      expect(send(read("2022-08-23"))).toMatchObject({ applied: true, inserted: 0, problems: [] });
      expect(rows()).toHaveLength(9);
    });
  });

  it("puts back the change of manager that was deleted, not another", () => {
    fresh(() => {
      send(read("2022-11-22"));
      const [, second] = db.prepare(`SELECT movement_id FROM pension_account_stays WHERE account_id = ? AND movement_id IS NOT NULL ORDER BY seq`).pluck().all(kappa()) as number[];
      deleteMovements([second!]);
      expect(send(read("2022-11-22"))).toMatchObject({ applied: true, inserted: 1, problems: [] });
      expect(rows().slice(0, 5)).toEqual(WHOLE);
      // The stay names it again, so a year's certificates know it.
      expect(send(read("2022-11-22", { from: "2022-01" }))).toMatchObject({ applied: true, inserted: 0, problems: [] });
      expect(db.prepare(`SELECT COUNT(*) FROM pension_account_stays WHERE account_id = ? AND movement_id IS NULL`).pluck().get(kappa())).toBe(1);
    });
  });

  it("ends the same in whichever order the certificates arrive", () => {
    const pairs = [read("2022-08-23"), read("2022-09-20", { from: "2022-05" }), read("2022-11-22", { from: "2022-07" }), read("2022-11-22")];
    const results: unknown[] = [];
    for (const order of [[0, 1, 2], [0, 2], [2, 0], [1, 0, 2], [1, 2, 0], [2, 1, 0], [3], [2, 3], [3, 0, 1]]) {
      fresh(() => {
        for (const i of order) expect(send(pairs[i]!).problems, order.join()).toEqual([]);
        results.push([rows(), prices(), stays(), told()]);
      });
    }
    for (const r of results) expect(r).toEqual(results[0]);
    expect((results[0] as unknown[][])[0]).toHaveLength(9);
  });

  it("reads a member who came back to the manager as one line too", () => {
    fresh(() => {
      const first = row("kappa", "110101", "2021-02-11", 2);
      const out = row("kappa", "120700", "2021-03-11", -2);
      const back = row("zeta", "110710", "2021-03-18", bought("zeta", "2021-03-18", out.pesos));
      const gone = row("zeta", "120700", "2022-02-10", -back.cuotas);
      const again = row("kappa", "110710", "2022-02-17", bought("kappa", "2022-02-17", gone.pesos));
      const p = read("2022-11-22", { rows: [first, out, back, gone, again, ...OWN], stated: Math.round((again.cuotas + 10) * 100) / 100 });
      expect(send(p)).toMatchObject({ applied: true, problems: [], inserted: 7 });
      expect(send(p)).toMatchObject({ applied: true, problems: [], inserted: 0 });
      expect(rows().map((r) => r.day).slice(0, 3)).toEqual(["2021-02-12", "2021-03-19", "2022-02-18"]);
    });
  });
});

describe("a pair no reading came with", () => {
  it("is taken when it proves the whole life, and says its balance was not checked", () => {
    fresh(() => {
      const r = send(read("2022-11-22", { balance_source: "certificate" }));
      expect(r).toMatchObject({ applied: true, inserted: 9, problems: [], funds: [{ value_check: { status: "waiting" } }] });
      expect(r.funds[0]!.value_check!.detail).toMatch(/not checked against the AFP/);
    });
  });

  it("adds its rows to an account that holds some of them, and none to one that holds none", () => {
    fresh(() => {
      const later = (from: string, holdings: PensionAccountCertificatesPayload["holdings"] = []) => ({ ...read("2022-11-22", { from, balance_source: "certificate" as const }), holdings });
      expect(send(later("2022-07"))).toMatchObject({ applied: false, inserted: 0 });
      send(read("2022-08-23"));
      expect(send(later("2022-09"))).toMatchObject({ applied: false, problems: [expect.stringMatching(/no reading of the account states its balance/)] });
      expect(send(later("2022-07"))).toMatchObject({ applied: true, problems: [], inserted: 1 });
      expect(send(later("2022-07"))).toMatchObject({ applied: true, problems: [], inserted: 0 });
      // The next reading of the site is what checks them.
      expect(applyPensionAccountBalance({ manager: "kappa", product: "mandatory", read_at: "2022-11-22T15:00:00Z", holdings: read("2022-11-22").holdings, recent_movements: [] })).toMatchObject({ certificates_needed: false, problems: [] });
      expect(rows()).toHaveLength(9);
    });
  });

  it("is the whole account of a member who never changed manager", () => {
    fresh(() => {
      const alone = { ...read("2022-11-22", { rows: [row("kappa", "110101", "2021-03-11", 5), ...OWN], stated: 15, balance_source: "certificate" }) };
      expect(send(alone)).toMatchObject({ applied: true, problems: [], inserted: 5, funds: [{ opening: null }] });
      expect(send(alone)).toMatchObject({ applied: true, problems: [], inserted: 0 });
      expect(told()).toEqual([]);
    });
  });

  it("empties the account when it says everything left", () => {
    fresh(() => {
      send(read("2022-08-23", { balance_source: "certificate" }));
      const paidOut = row("kappa", "122774", "2022-09-13", -total("2022-08-23"));
      const p = read("2022-09-27", { rows: [...EARLIER, ...ownThrough("2022-08-23"), paidOut], stated: 0, balance_source: "certificate" });
      expect(send(p)).toMatchObject({ applied: true, problems: [], inserted: 1 });
      expect(rows().reduce((t, r) => t + r.cuotas, 0)).toBeCloseTo(0, 4);
    });
  });

  it("is refused when it does not: its own sum would hide what is missing", () => {
    fresh(() => {
      const partial = send(read("2022-11-22", { from: "2022-05", balance_source: "certificate" }));
      expect(partial).toMatchObject({ applied: false, inserted: 0 });
      expect(partial.problems.join()).toMatch(/no reading of the account states its balance.*start in 2022-05/);
      // Nothing else says the account exists: the refusal leaves none.
      expect(partial.funds).toEqual([]);
      expect(kappa()).toBeNull();
      expect(rows()).toEqual([]);
    });
  });
});

it("refuses the certificates of an AFP whose movement codes are not known", () => {
  fresh(() => {
    expect(() => send({ ...read("2022-11-22"), manager: "modelo" })).toThrow(/AFP MODELO's movement codes are not known yet/);
  });
});

describe("certificates that do not prove the whole life", () => {
  const cases: [string, () => PensionAccountCertificatesPayload, RegExp][] = [
    ["start after the member joined", () => read("2022-11-22", { from: "2021-04" }), /start in 2021-04 and the member joined the pension system on 2021-02-15/],
    ["leave units of an earlier manager unexplained", () => read("2022-11-22", { rows: [...EARLIER.slice(1), ...OWN] }), /-10 cuotas of AFP ZETA are left unexplained/],
    ["skip one side of a change", () => read("2022-11-22", { rows: [...EARLIER.filter((r) => r !== AT_OMEGA), ...OWN] }), /does not follow one departure with one arrival/],
  ];
  for (const [name, payload, why] of cases) {
    it(`and ${name} open with a balance, and say why`, () => {
      fresh(() => {
        const r = send(payload());
        expect(r).toMatchObject({ applied: true, problems: [] });
        expect(r.funds[0]!.history_not_whole).toMatch(why);
        expect(rows()[0]).toMatchObject({ day: "2022-02-18", kind: "opening_balance", cuotas: AT_KAPPA.cuotas });
        expect(told()).toEqual([`pension-history:${kappa()}`]);
        expect(reason()).toMatch(why);
        // The proof arriving later books the years, and the notice ends.
        expect(send(read("2022-11-22"))).toMatchObject({ applied: true, problems: [] });
        expect(rows().slice(0, 5)).toEqual(WHOLE);
        expect(told()).toEqual([]);
      });
    });
  }

  it("a price that is no manager's official one fails the read", () => {
    fresh(() => {
      const r = send(read("2022-11-22", { rows: [{ ...EARLIER[0]!, valor_cuota: 777 }, ...EARLIER.slice(1), ...OWN] }));
      expect(r.applied).toBe(false);
      expect(r.problems.join()).toMatch(/período 2021-03: the valor cuota 777 .* nor another manager's/);
    });
  });

  it("a price two managers share is guessed for neither", () => {
    fresh(() => {
      upsertSpAfpFundUnits([{ afp: "sigma", fund: "A", day: "2021-03-11", unit_value: priceOn("zeta", "2021-03-11"), provisional: false }], { dryRun: false });
      expect(send(read("2022-11-22")).funds[0]!.history_not_whole).toMatch(/is that of 2 managers \(SIGMA, ZETA\)/);
    });
  });

  it("an opening a person filed something on stays, and says so", () => {
    fresh(() => {
      send(read("2022-11-22", { from: "2022-07" }));
      const opening = db.prepare(`SELECT id, flow_id FROM movements WHERE account_id = ? AND flow_kind = 'opening_balance'`).get(kappa()) as { id: number; flow_id: number };
      db.prepare(`INSERT INTO flow_notes (flow_id, account_id, notes) VALUES (?, ?, 'mine')`).run(opening.flow_id, kappa());
      const r = send(read("2022-11-22"));
      expect(r.funds[0]!.history_not_whole).toMatch(/is filed on the opening balance/);
      expect(stays()).toEqual([]);
    });
  });
});

/** The ingest side deletes a nightly's pair when the others state every row and month of it (`certificateRetention.ts`). */
describe("the pairs the retention leaves build the ledger all of them do", () => {
  const months = Array.from({ length: 22 }, (_, i) => new Date(Date.UTC(2021, 1 + i, 1)).toISOString().slice(0, 7));
  const life = months.map((m, i) => row("kappa", "110101", tuesdayAfter(`${m}-08`), 1 + (i % 5)));
  const moved = [...EARLIER, ...life.slice(13)];
  const yearBefore = (m: string) => `${Number(m.slice(0, 4)) - 1}${m.slice(4)}`;
  const nightly = (rows: PensionMovement[], m: string, whole: boolean) => {
    const listed = rows.filter((r) => r.period <= m && r.valor_cuota >= LEVEL.kappa!);
    const stated = Math.round(listed.reduce((t, r) => t + r.cuotas, 0) * 100) / 100;
    return read(tuesdayAfter(`${m}-22`), { rows, stated, ...(whole ? {} : { from: yearBefore(m) }) });
  };
  const statesOf = (p: PensionAccountCertificatesPayload) => {
    const [m] = p.movements;
    const covered = months.filter((x) => x >= m!.from_period && x <= m!.to_period);
    return [...covered, ...m!.rows.map((r) => JSON.stringify(r)), ...p.contributions.rows.map((r) => JSON.stringify(r))];
  };
  const ledgerOf = (pairs: readonly PensionAccountCertificatesPayload[]) => {
    let out: unknown;
    fresh(() => {
      for (const p of pairs) expect(send(p).problems).toEqual([]);
      out = [rows(), prices(), stays(), told()];
    });
    return out;
  };

  it.each([
    ["a first read in full, of one manager", life, true, 0],
    ["a first read in full, of a member who changed manager", moved, true, 14],
    ["only years of certificates", life, false, 11],
  ] as const)("%s", (_what, listed, firstWhole, firstMonth) => {
    const all = months.slice(firstMonth).map((m, i) => nightly([...listed], m, firstWhole && i === 0));
    const expected = ledgerOf(all);
    fc.assert(
      fc.property(fc.shuffledSubarray(all.slice(0, -1)), (candidates) => {
        const left = new Set(all);
        for (const p of candidates) {
          const others = new Set([...left].filter((o) => o !== p).flatMap(statesOf));
          if (statesOf(p).every((s) => others.has(s))) left.delete(p);
        }
        expect(ledgerOf([...left])).toEqual(expected);
      }),
      { numRuns: 15 }
    );
  }, 60_000);
});

it("an install that already holds the earlier manager's account keeps its accounts as they are", () => {
  fresh(() => {
    const zeta = { ...read("2021-05-18", { rows: EARLIER.slice(0, 3), stated: 30 }), manager: "zeta" };
    const valor_cuota = priceOn("zeta", "2021-05-14");
    send({ ...zeta, holdings: [{ fund: "A", cuotas: 30, valor_cuota, pesos: 30 * valor_cuota }] });
    send(read("2022-11-22"));
    expect(stays()).toEqual([]);
    expect(rows().some((r) => r.kind === "pension_manager_change")).toBe(false);
  });
});
