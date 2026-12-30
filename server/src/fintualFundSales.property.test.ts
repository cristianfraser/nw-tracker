/**
 * The day of a goal's sale and the day of its money: which source dates it, the rows it leaves, and that the order its mail,
 * the bank's lines, the certificado and the prices arrive in changes nothing. Each example runs in a transaction that is
 * rolled back, on days of 2097 no fixture uses; prices and amounts are invented.
 */
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FundTransaction } from "nw-tracker-contracts";
import { accountOrNull, fintualClpBalanceAccountId } from "./brokerAdapter.js";
import { applyFetchedBankAccountMovements } from "./bankAccountMovementsApply.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { db } from "./db.js";
import { fundSalesOnFile } from "./fintualFundSaleRows.js";
import { recordCertificadoSales, saleDayByPrice, settleFundSales } from "./fintualFundSales.js";
import { declareFintualGoal } from "./fintualGoalDeclare.js";
import { fintualGoalById } from "./fintualGoals.js";
import { ensureFintualNamedGoalAccount, fintualGoalAccountsNamed, joinFintualNamedGoalAccount } from "./fintualNamedGoals.js";
import { retryPaidWithdrawals } from "./fintualPaidWithdrawals.js";
import { settleSplitRetiros } from "./fintualSplitRetiros.js";
import { dateFundSales, provenUndatedFundSales, undateFundSales } from "./fintualUndatedFundSales.js";
import { rolledBack } from "./ingestReceiver.js";
import { deleteMovements, restateMovementDay } from "./movementWrites.js";
import { fundDisposalFacts, fundLotAccounts } from "./taxFacts/disposals.js";
import { fintualRetiroPaid, goalBoughtLongAgo } from "./test/brokerNotificationFixtures.js";

const GOAL_ID = "990077101";
const GOAL = "Vitest Venta Fechada";
const NUMBER = "9900990088";
const NOW = "2097-04-02T15:00:00.000Z";
const UNITS = 432.1234;
const day = (d: number) => `2097-03-${String(d).padStart(2, "0")}`;
/** 11–15 March 2097 is a Monday to a Friday; each day has its own price. */
const PRICES: Record<number, number> = { 6: 2101.1111, 7: 2107.2222, 8: 2113.3333, 11: 2119.4444, 12: 2125.5555, 13: 2131.6666, 14: 2137.7777, 15: 2143.8888 };
const SOLD = 12;
const PAID = 14;
const AMOUNT = Math.round(UNITS * PRICES[SOLD]!);

type Doc =
  | { what: "mail"; paid_to?: "broker_balance"; units?: string }
  | { what: "listing"; amounts: number[]; also_on?: number }
  | { what: "certificado"; sold?: number }
  | { what: "prices"; but?: number };

const mailOf = (d: Extract<Doc, { what: "mail" }>) =>
  fintualRetiroPaid({ goal: GOAL, amount_clp: AMOUNT, units: d.units ?? String(UNITS), at: `${day(PAID)}T16:00:00.000Z`, destination_account: NUMBER, message_id: "<vitest-dated-sale@test>", ...(d.paid_to ? { paid_to: d.paid_to } : {}) });
const printed = (sold: number): FundTransaction => ({ date: day(sold), investment: { id: GOAL_ID, name: GOAL }, medio: "Transferencia electronica", clp_in: 0, clp_out: AMOUNT, units_in: 0, units_out: UNITS, unit_value: PRICES[sold]! });

function install() {
  const goal = goalBoughtLongAgo(declareFintualGoal({ goalId: GOAL_ID, name: GOAL, fundName: "Vitest Fund", publicSerie: 990771, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: false }).accountId);
  const checking = checkingAccountId();
  db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ? AND currency = 'clp'`).run(checking);
  db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(checking, NUMBER);
  return { goal, checking };
}

function arrive(doc: Doc): void {
  if (doc.what === "mail") applyBrokerNotifications({ broker: "fintual", notifications: [mailOf(doc)] });
  else if (doc.what === "listing") {
    const credits = [...doc.amounts.map((amount) => ({ amount, on: PAID })), ...(doc.also_on == null ? [] : [{ amount: AMOUNT, on: doc.also_on }])];
    const movements = credits.map(({ amount, on }) => ({ date: day(on), description: "Transf. Fintual AGF", amount, currency: "clp", document_no: null, wire_reference: null }));
    applyFetchedBankAccountMovements({ account: { issuer: "santander", product: "checking", currency: "clp", number: NUMBER }, movements, rejected_rows: [] }, "vitest-dated-sale.json", new Date(NOW));
  } else if (doc.what === "certificado") {
    recordCertificadoSales([printed(doc.sold ?? SOLD)]);
    settleFundSales();
  } else {
    const add = db.prepare(`INSERT INTO fund_unit_daily (series_key, day, unit_value, note) VALUES (?, ?, ?, 'vitest')`);
    for (const [d, price] of Object.entries(PRICES)) if (Number(d) !== doc.but) add.run(fintualGoalById(GOAL_ID)!.seriesKey, day(Number(d)), price);
  }
}

const rowsOf = ({ goal, checking }: { goal: number; checking: number }) => {
  const balance = accountOrNull(() => fintualClpBalanceAccountId());
  const name = (id: number | null) => (id == null ? null : id === goal ? "goal" : id === checking ? "bank" : id === balance ? "balance" : "other");
  const rows = db
    .prepare(`SELECT occurred_on, account_id, from_account_id, to_account_id, amount_minor, units_delta FROM movements WHERE occurred_on LIKE '2097-03-%' ORDER BY occurred_on, amount_minor, id`)
    .all() as { occurred_on: string; account_id: number | null; from_account_id: number | null; to_account_id: number | null; amount_minor: number; units_delta: number | null }[];
  return rows.map((r) => [r.occurred_on, r.account_id == null ? `${name(r.from_account_id)} → ${name(r.to_account_id)}` : name(r.account_id), r.amount_minor, r.units_delta]);
};
const basis = () => fundSalesOnFile().map((s) => [s.sold_on, s.basis]);

/**
 * The ledger once the documents arrived in this order, and the next poll changes nothing of it. `answered`: the bank's
 * documents answer for the payment's days, which is when credits that add up to a withdrawal are taken for it.
 */
function after(docs: readonly Doc[], answered = false) {
  return rolledBack(() => {
    const at = install();
    for (const d of docs) arrive(d);
    if (answered) {
      db.prepare(`INSERT INTO checking_cartola_imports (account_id, period_month, source_file, period_from, period_to) VALUES (?, '2097-03', 'vitest-dated-sale.pdf', '2097-03-01', '2097-03-31')`).run(at.checking);
      settleSplitRetiros();
    }
    // What a price that came last says is read by the next document.
    settleFundSales();
    const end = { rows: rowsOf(at), basis: basis() };
    const ids = () => db.prepare(`SELECT id, occurred_on, from_account_id FROM movements ORDER BY id`).all();
    const before = ids();
    retryPaidWithdrawals();
    for (const d of docs) if (d.what === "mail") arrive(d);
    expect(ids()).toEqual(before);
    return end;
  });
}

const split = [
  [day(SOLD), "goal → balance", AMOUNT, UNITS],
  [day(PAID), "balance → bank", AMOUNT, null],
];
const whole = [[day(PAID), "goal → bank", AMOUNT, UNITS]];
const mail: Doc = { what: "mail" };
const listing: Doc = { what: "listing", amounts: [AMOUNT] };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a goal's withdrawal paid days after its sale", () => {
  it("leaves the goal on the day the certificado prints, and its pesos the balance on the payment's", () => {
    expect(after([mail, { what: "certificado" }])).toEqual({ rows: split, basis: [[day(SOLD), "certificado"]] });
  });

  it("is dated by the one published price its pesos and cuotas are", () => {
    expect(after([{ what: "prices" }, mail])).toEqual({ rows: split, basis: [[day(SOLD), "price"]] });
  });

  it.each<[string, Doc[]]>([
    ["nothing on file says the day", [mail]],
    ["a day's price is missing", [{ what: "prices", but: 11 }, mail]],
    ["no day's price fits", [{ what: "prices" }, { what: "mail", units: "431.0000" }]],
  ])("stays one row on the payment's day, not proven, when %s", (_why, docs) => {
    const end = after(docs);
    expect(end.rows.map((r) => r.slice(0, 2))).toEqual([[day(PAID), "goal → bank"]]);
    expect(end.basis).toEqual([[day(PAID), "payment"]]);
  });

  it("stays one row when it was sold and paid on one day", () => {
    expect(after([mail, { what: "certificado", sold: PAID }])).toEqual({ rows: whole, basis: [[day(PAID), "certificado"]] });
  });

  it("into Fintual's own balance is one row, on the day of the sale", () => {
    expect(after([{ what: "mail", paid_to: "broker_balance" }, { what: "prices" }])).toEqual({ rows: [split[0]], basis: [[day(SOLD), "price"]] });
  });

  it("ends the same in every order its mail, the bank's credits, the certificado and the prices arrive in", () => {
    const scene = fc.record({
      amounts: fc.constantFrom<number[]>([AMOUNT], [AMOUNT - 300_000, 300_000]),
      proofs: fc.subarray<Doc>([{ what: "certificado" }, { what: "prices" }]),
    });
    fc.assert(
      fc.property(
        scene.chain(({ amounts, proofs }) => {
          const docs: Doc[] = [mail, { what: "listing", amounts }, ...proofs];
          return fc.tuple(fc.shuffledSubarray(docs, { minLength: docs.length }), fc.shuffledSubarray(docs, { minLength: docs.length }));
        }),
        ([a, b]) => {
          const end = after(a, true);
          expect(end).toEqual(after(b, true));
          expect(end.rows.filter((r) => r[1] === "goal → balance")).toHaveLength(a.length > 2 ? 1 : 0);
        }
      ),
      { numRuns: 60 }
    );
  }, 120_000);
});

describe("the days a price may name", () => {
  const seriesKey = "vitest_sale_days";
  const publishYearEnd = (last: number) => {
    const add = db.prepare(`INSERT INTO fund_unit_daily (series_key, day, unit_value, note) VALUES (?, ?, ?, 'vitest')`);
    for (const [d, price] of [["2026-12-30", 1980], ["2026-12-31", last], ["2027-01-04", 2020]] as const) add.run(seriesKey, d, price);
  };
  const sale = { amount_minor: 1_980_000, units: 1000, paid_on: "2027-01-04" };

  it("give a sale of the year's last days its own year", () => {
    rolledBack(() => {
      publishYearEnd(1990);
      expect(saleDayByPrice(seriesKey, sale)).toBe("2026-12-30");
    });
  });

  it("are not told apart when two have one price, even with the banks closed on one", () => {
    rolledBack(() => {
      publishYearEnd(1980);
      expect(saleDayByPrice(seriesKey, sale)).toBeNull();
    });
  });
});

describe("a goal sold on 30 December and paid on 3 January", () => {
  it("is a redemption of the sale's year, and its pesos close that year in Fintual's balance", () => {
    rolledBack(() => {
      const at = install();
      const paid = fintualRetiroPaid({ goal: GOAL, amount_clp: AMOUNT, units: String(UNITS), at: "2097-01-03T16:00:00.000Z", destination_account: NUMBER, message_id: "<vitest-year-end@test>" });
      applyBrokerNotifications({ broker: "fintual", notifications: [paid] });
      const goal = fundLotAccounts().filter((a) => a.accountId === at.goal);
      const redeemed = (year: number) => fundDisposalFacts({ fromYmd: `${year}-01-01`, throughYmd: `${year}-12-31` }, { method: "fifo", accounts: goal }).map((d) => [d.date, d.proceeds]);
      expect([redeemed(2096), redeemed(2097)]).toEqual([[], [["2097-01-03", AMOUNT]]]);
      recordCertificadoSales([{ ...printed(SOLD), date: "2096-12-30" }]);
      settleFundSales();
      expect([redeemed(2096), redeemed(2097)]).toEqual([[["2096-12-30", AMOUNT]], []]);
      const balance = db.prepare(`SELECT SUM(IIF(to_account_id = @id, amount_minor, 0) - IIF(from_account_id = @id, amount_minor, 0)) FROM movements WHERE occurred_on LIKE @year || '%'`).pluck();
      expect(["2096-12", "2097-01"].map((year) => balance.get({ id: fintualClpBalanceAccountId(), year }))).toEqual([AMOUNT, -AMOUNT]);
    });
  });
});

describe("two goals paid the same pesos", () => {
  const OTHER = "Vitest Otra Venta";
  /** The same documents, the second goal's mail of a payment one day later among them. */
  const ends = (order: readonly ("first" | "second" | "prices" | "listing")[]) =>
    rolledBack(() => {
      const at = install();
      goalBoughtLongAgo(declareFintualGoal({ goalId: "990077102", name: OTHER, fundName: "Vitest Fund B", publicSerie: 990772, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: false }).accountId);
      const mails = { first: mailOf({ what: "mail" }), second: { ...mailOf({ what: "mail", units: "100.0000" }), goal_name: OTHER, message_id: "<vitest-dated-other@test>", occurred_at: `${day(PAID + 1)}T16:00:00.000Z` } };
      const sent: (typeof mails)["first"][] = [];
      for (const o of order) {
        if (o === "listing" || o === "prices") arrive(o === "listing" ? { what: "listing", amounts: [AMOUNT], also_on: PAID + 1 } : { what: "prices" });
        else {
          sent.push(mails[o]);
          applyBrokerNotifications({ broker: "fintual", notifications: sent });
        }
      }
      settleFundSales();
      return { rows: rowsOf(at), sales: fundSalesOnFile().map(({ message_id, sold_on, basis }) => ({ message_id, sold_on, basis })) };
    });

  it("each keep their own sale, whichever arrived first and whichever is dated", () => {
    const orders = [["first", "second", "prices", "listing"], ["second", "first", "listing", "prices"], ["prices", "listing", "second", "first"], ["listing", "first", "prices", "second"], ["prices", "second", "listing", "first"]] as const;
    const [end, ...others] = orders.map(ends);
    expect(end!.sales.map((s) => [s.sold_on, s.basis])).toEqual([[day(SOLD), "price"], [day(PAID + 1), "payment"]]);
    expect(end!.rows.map((r) => r[1])).toEqual(["goal → balance", "balance → bank", "other → bank"]);
    for (const o of others) expect(o).toEqual(end);
  });
});

describe("a sale mailed under a goal's former name", () => {
  it("is still dated once the certificado proves whose the name is", () => {
    rolledBack(() => {
      const checking = checkingAccountId();
      db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ? AND currency = 'clp'`).run(checking);
      db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(checking, NUMBER);
      applyBrokerNotifications({ broker: "fintual", notifications: [{ ...mailOf({ what: "mail" }), goal_name: "Vitest Nombre Viejo" }] });
      const [old] = fintualGoalAccountsNamed("Vitest Nombre Viejo");
      ensureFintualNamedGoalAccount(GOAL);
      joinFintualNamedGoalAccount({ id: old!, name: "Vitest Nombre Viejo" }, GOAL_ID, GOAL);
      const at = install();
      arrive({ what: "certificado" });
      expect(rowsOf(at)).toEqual(split);
    });
  });
});

describe("a sale proven on a day the goal's ledger did not hold its cuotas yet", () => {
  it.each<[string, Doc, unknown[]]>([
    ["paid to the bank", mail, split],
    ["into Fintual's own balance", { what: "mail", paid_to: "broker_balance" }, [split[0]]],
  ])("%s, moves there once the deposit that was missing arrives", (_where, sent, end) => {
    rolledBack(() => {
      const at = install();
      const bought = db.prepare(`SELECT id, occurred_on FROM movements WHERE account_id = ? AND units_delta > 0`).get(at.goal) as { id: number; occurred_on: string };
      restateMovementDay(bought.id, day(13));
      arrive(sent);
      arrive({ what: "certificado" });
      expect(basis()).toEqual([[day(PAID), "payment"]]);
      restateMovementDay(bought.id, bought.occurred_on);
      settleFundSales();
      expect(rowsOf(at)).toEqual(end);
      expect(basis()).toEqual([[day(SOLD), "certificado"]]);
    });
  });
});

describe("what a person did to the rows of a dated sale", () => {
  const dated = (then: (at: ReturnType<typeof install>, row: (legs: string) => number) => void) =>
    rolledBack(() => {
      const at = install();
      for (const d of [mail, listing, { what: "certificado" } as Doc]) arrive(d);
      expect(rowsOf(at)).toEqual(split);
      then(at, (legs) => {
        const sale = fundSalesOnFile()[0]!;
        return legs === "sale" ? sale.sale_movement_id! : (db.prepare(`SELECT movement_id FROM fund_sale_payments WHERE message_id = ?`).pluck().get(sale.message_id) as number);
      });
    });

  it("keeps the day they gave the sale", () => {
    dated((at, row) => {
      restateMovementDay(row("sale"), day(11));
      arrive({ what: "prices" });
      settleFundSales();
      expect(rowsOf(at)[0]).toEqual([day(11), "goal → balance", AMOUNT, UNITS]);
    });
  });

  it("leaves no sale behind a payment they deleted", () => {
    dated((at, row) => {
      deleteMovements([row("payment")]);
      settleFundSales();
      expect(rowsOf(at)).toEqual([]);
      expect(fundSalesOnFile()).toEqual([]);
    });
  });
});

describe("a withdrawal on file from before sales were dated", () => {
  it("keeps its one row on its day, whatever proves another", () => {
    rolledBack(() => {
      const at = install();
      arrive(mail);
      db.prepare(`DELETE FROM fund_sales`).run();
      for (const d of [{ what: "certificado" }, { what: "prices" }, listing, mail] as Doc[]) arrive(d);
      expect(rowsOf(at)).toEqual(whole);
      expect(fundSalesOnFile()).toEqual([]);
      // Listed for the person, and dated as a new one once they accept.
      const [proposed] = provenUndatedFundSales();
      expect(proposed).toMatchObject({ booked_on: day(PAID), sold_on: day(SOLD), basis: "certificado", amount_minor: AMOUNT });
      dateFundSales([proposed!]);
      expect(rowsOf(at)).toEqual(split);
      expect(provenUndatedFundSales()).toEqual([]);
      undateFundSales(proposed!.movement_ids);
      arrive(mail);
      settleFundSales();
      expect(rowsOf(at)).toEqual(whole);
      expect(fundSalesOnFile()).toEqual([]);
    });
  });
});
