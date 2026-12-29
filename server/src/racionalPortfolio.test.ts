import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrokerMovement, BrokerMovementsPayload, BrokerNotification, BrokerNotificationsApplyDetails } from "nw-tracker-contracts";
import { equityShareUnitsThroughYmd } from "./brokerageEquityMtm.js";
import { accountWithRoleOptional } from "./accountRoles.js";
import { settleBrokerCashOpenings, settleBrokerPositionOpenings, applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { cashOpeningBalance, supplyCashOpeningByHand } from "./cashOpeningBalances.js";
import { listCheckingRoleAccountIds } from "./checkingCartolaLoaders.js";
import { clpCashBalanceLive } from "./clpCashAccounts.js";
import { db } from "./db.js";
import { loadEquityTaxLotEvents } from "./equityTaxLotEvents.js";
import type { InstrumentFacts } from "./marketSymbols.js";
import { aroundTheClockMarketId } from "./marketSession.js";
import { insertMovement } from "./movementWrites.js";
import { applyRacionalRead } from "./racionalMovementsImport.js";
import { portfolioCajaClpAccountId, registerListedInstruments, type ListedInstrumentRegistration } from "./racionalPortfolio.js";
import { racionalEquityAccountId } from "./brokerAdapter.js";
import { brokerMovement } from "./test/brokerMovementFixtures.js";
import { brokerNotification } from "./test/brokerNotificationFixtures.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/** A synthetic Bolsa fund as Racional prints it, and as the registry holds it. */
const FUND = "ZZFUNDTEST";
const FUND_TICKER = `${FUND}.SN`;
const STOCK = "ZZSTOCKTEST".slice(0, 10);
const BOUGHT = "2098-04-07";
const SOLD = "2098-07-25";

class Rollback extends Error {}

function register(ticker: string, display: string, currency: string, market: string): void {
  db.prepare(
    `INSERT INTO market_symbols (ticker, quote_currency, market_kind, isin, display_symbol, name, exchange, instrument_type, source, verified_at)
     VALUES (?, ?, ?, NULL, ?, NULL, NULL, NULL, 'yahoo', '2098-01-01T00:00:00.000Z')`
  ).run(ticker, currency, market, display);
}
const registerFund = () => register(FUND_TICKER, FUND, "clp", "santiago");

/** Run on an install with no broker account and no caja, then roll everything back. */
function onFreshInstall(body: () => void): void {
  try {
    db.transaction(() => {
      db.prepare(`DELETE FROM account_roles WHERE role = 'broker_cash'`).run();
      body();
      throw new Rollback();
    })();
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
}

const sale = brokerMovement({ kind: "sell", title: `Retiro · venta ${FUND}`, occurred_on: SOLD, amount: 980_000, currency: "clp", ticker: FUND, units: "730", price: 1342.46, movement_id: "retiro-1#sell:fund" });
const cajaOut = brokerMovement({ kind: "portfolio_cash_withdrawal", title: "Retiro · caja", occurred_on: SOLD, amount: 47_000, currency: "clp", movement_id: "retiro-1#caja" });
const fee = (day: string) => brokerMovement({ kind: "fee", title: "Comisión", occurred_on: day, amount: 1_500, currency: "clp" });
const interest = brokerMovement({ kind: "interest", title: "Intereses", occurred_on: "2098-06-06", amount: 0.35, currency: "usd" });
const LIST = [sale, cajaOut, fee("2098-05-22"), fee("2098-06-19"), interest];

const purchase = (portfolio: BrokerNotification["portfolio"] = { positions: [{ ticker: FUND, amount: 950_000 }], cash: 50_000 }, messageId = "<vitest-portfolio-1@test>") =>
  brokerNotification({ kind: "portfolio_buy", subject: "Invertiste $1.000.000 en tu Portafolio", occurred_at: `${BOUGHT}T22:00:00Z`, amount: 1_000_000, currency: "clp", message_id: messageId, portfolio });

/** Read more than a commission month after the sale, unless `readAt` says otherwise. */
const READ_AT = "2098-09-05T00:00:00.000Z";
const list = (movements: BrokerMovement[] = LIST, registration: ListedInstrumentRegistration | null = null, readAt = READ_AT) => {
  const out = applyRacionalRead({ broker: "racional", read_at: readAt, movements }, "vitest-list.json", registration);
  settleBrokerPositionOpenings("racional");
  settleBrokerCashOpenings("racional");
  return out;
};
const mails = (notifications: BrokerNotification[]): BrokerNotificationsApplyDetails => applyBrokerNotifications({ broker: "racional", notifications });
const states = (d: BrokerNotificationsApplyDetails) => d.planned.map((r) => [r.state, r.code ?? null, r.units]);
const movementCount = () => (db.prepare(`SELECT COUNT(*) AS n FROM movements`).get() as { n: number }).n;
const racionalClp = () => accountWithRoleOptional("broker_cash", "racional|clp")!;

/** Every movement of the fund, the caja and Racional CLP, by what they are and not by id. */
function ledger(): unknown[] {
  const name = new Map<number, string>([
    [racionalEquityAccountId(FUND), "fund"],
    [portfolioCajaClpAccountId()!, "caja"],
    [racionalClp(), "clp"],
  ]);
  return (
    db.prepare(`SELECT account_id, from_account_id, to_account_id, amount_minor, units_delta, flow_kind, occurred_on FROM movements ORDER BY occurred_on, amount_minor, units_delta`).all() as {
      account_id: number | null;
      from_account_id: number | null;
      to_account_id: number | null;
      amount_minor: number;
      units_delta: number | null;
      flow_kind: string | null;
      occurred_on: string;
    }[]
  )
    .filter((m) => [m.account_id, m.from_account_id, m.to_account_id].some((id) => id != null && name.has(id)))
    .map((m) => [m.occurred_on, name.get(m.account_id ?? -1), name.get(m.from_account_id ?? -1), name.get(m.to_account_id ?? -1), m.amount_minor, m.units_delta, m.flow_kind].map((v) => v ?? null));
}

describe("a Racional list that names what no account holds", () => {
  it("creates the fund and the caja it states and books every row, once", () => {
    onFreshInstall(() => {
      registerFund();
      const first = list();
      expect(first).toMatchObject({ problems: [], clean: true, inserted: 5 });
      expect(first.held).toBeUndefined();
      expect(first.accounts_created?.map((a) => a.name).sort()).toEqual(["Caja portafolio Racional", "Racional CLP", "Racional USD", FUND]);
      const fund = racionalEquityAccountId(FUND);
      expect(db.prepare(`SELECT equity_ticker, import_key, color_rgb IS NOT NULL AS coloured FROM accounts WHERE id = ?`).get(fund)).toEqual({
        equity_ticker: FUND_TICKER,
        import_key: `import:panel|ticker=${FUND_TICKER}|key=${FUND.toLowerCase()}_sn`,
        coloured: 1,
      });
      // The sale of shares no purchase states leaves the position empty, its start recorded as missing.
      expect(equityShareUnitsThroughYmd(fund, "2099-01-01")).toBe(0);
      expect(list()).toMatchObject({ inserted: 0, clean: true });
    });
  });

  it("holds a sale nothing can place, with the rest of its Retiro, writes the others, and books it once the instrument is known", () => {
    onFreshInstall(() => {
      const registration = { registered: [], unregistered: [{ symbol: FUND, currency: "clp", error: "no such symbol" }] };
      const first = list(LIST, registration);
      expect(first).toMatchObject({ problems: [], clean: false, movements_blocked: false, inserted: 3 });
      expect(first.held?.map((h) => h.kind).sort()).toEqual(["portfolio_cash_withdrawal", "sell"]);
      expect(first.held?.find((h) => h.kind === "sell")?.reason).toMatch(/no instrument of that symbol quoted in CLP.*no such symbol/);
      const unasked = list(LIST, { registered: [], unregistered: [{ symbol: FUND, currency: "clp", error: "could not ask Yahoo", not_asked: true }] });
      expect(unasked.held?.find((h) => h.kind === "sell")?.reason).toMatch(/not looked up yet: could not ask Yahoo/);
      registerFund();
      expect(list()).toMatchObject({ clean: true, inserted: 2, duplicates: 3 });
      expect(list()).toMatchObject({ clean: true, inserted: 0 });
    });
  });

  it("never takes another market's instrument of the same symbol for it", () => {
    onFreshInstall(() => {
      register(FUND, FUND, "usd", "nyse");
      expect(list().held?.map((h) => h.kind)).toContain("sell");
    });
  });

  it("creates a stock a dividend or a trade of the list names, in the row's currency", () => {
    onFreshInstall(() => {
      register(STOCK, STOCK, "usd", "nyse");
      const out = list([
        brokerMovement({ kind: "buy", title: `Compra ${STOCK}`, occurred_on: "2098-05-06", amount: 100, currency: "usd", ticker: STOCK, units: "4", price: 25 }),
        brokerMovement({ kind: "dividend", title: `Dividendo ${STOCK}`, occurred_on: "2098-06-06", amount: 1.7, currency: "usd", ticker: STOCK }),
      ]);
      expect(out).toMatchObject({ clean: true, inserted: 2 });
      expect(equityShareUnitsThroughYmd(racionalEquityAccountId(STOCK), "2099-01-01")).toBe(4);
    });
  });

  it("holds only the rows of an instrument the account creator refuses", () => {
    onFreshInstall(() => {
      register("ZZCOINTEST-USD", "ZZCOINTEST", "usd", aroundTheClockMarketId());
      const out = list([brokerMovement({ kind: "buy", title: "Compra ZZCOINTEST", occurred_on: "2098-05-06", amount: 100, currency: "usd", ticker: "ZZCOINTEST", units: "4", price: 25 }), interest]);
      expect(out).toMatchObject({ problems: [], inserted: 1, clean: false });
      expect(out.held).toMatchObject([{ kind: "buy", reason: expect.stringMatching(/none could be created/) }]);
    });
  });

  it("knows a commission entered by hand a day off its listed day, each standing for one row", () => {
    onFreshInstall(() => {
      registerFund();
      list([sale, cajaOut]);
      const caja = portfolioCajaClpAccountId()!;
      const byHand = (occurredOn: string) => insertMovement({ accountId: caja, amount: -1_500, currency: "clp", occurredOn, note: "vitest hand", flowKind: "cash_fee", evidence: APP_EVIDENCE });
      byHand("2098-05-23");
      byHand("2098-06-20");
      const before = movementCount();
      const fees = [fee("2098-05-22"), fee("2098-06-19")];
      expect(list(fees)).toMatchObject({ inserted: 0, duplicates: 2 });
      expect(movementCount()).toBe(before);
      // The next month's is none of them, though the money is the same.
      expect(list([...fees, fee("2098-07-23")])).toMatchObject({ inserted: 1, duplicates: 2 });
      expect(list([...fees, fee("2098-07-23")])).toMatchObject({ inserted: 0, duplicates: 3 });
    });
  });

  it("holds a commission while there is no caja, and leaves no account behind for rows set aside", () => {
    onFreshInstall(() => {
      registerFund();
      expect(list([fee("2098-05-22")]).held).toHaveLength(1);
      const blocked = list([sale, cajaOut, brokerMovement({ kind: "interest", title: "Interés", occurred_on: sale.occurred_on, amount: 1, currency: "usd", incomplete: "vitest: its detail was not read" })]);
      expect(blocked).toMatchObject({ movements_blocked: true, inserted: 0 });
      expect(blocked.accounts_created).toBeUndefined();
      expect(() => racionalEquityAccountId(FUND)).toThrow(/found 0/);
      expect(portfolioCajaClpAccountId()).toBeNull();
    });
  });
});

describe("a managed portfolio's purchase mail", () => {
  it("ends the same whether the mail or the list came first: no shares left, its cost known, the caja empty", () => {
    const run = (steps: (() => unknown)[]): unknown[] => {
      let out: unknown[] = [];
      onFreshInstall(() => {
        registerFund();
        for (const step of steps) step();
        const fund = racionalEquityAccountId(FUND);
        expect(equityShareUnitsThroughYmd(fund, "2099-01-01")).toBe(0);
        expect(loadEquityTaxLotEvents(fund).events).toMatchObject([
          { kind: "acquire", date: BOUGHT, units: 730, cost: 950_000 },
          { kind: "dispose", date: SOLD, units: 730, proceeds: 980_000 },
        ]);
        expect(clpCashBalanceLive(portfolioCajaClpAccountId()!).value_clp).toBe(0);
        out = ledger();
        const before = movementCount();
        expect(states(mails([purchase()]))).toEqual([["duplicate", null, null]]);
        list();
        expect(movementCount()).toBe(before);
      });
      return out;
    };
    const listFirst = run([() => list(), () => mails([purchase()])]);
    const mailFirst = run([() => mails([purchase()]), () => list(), () => mails([purchase()])]);
    expect(mailFirst).toEqual(listFirst);
  });

  it("books the caja's pesos and waits for the fund's shares while the portfolio is held", () => {
    onFreshInstall(() => {
      registerFund();
      expect(states(mails([purchase()]))).toEqual([
        ["manual", "portfolio_shares_unstated", null],
        ["new", null, null],
      ]);
      expect(clpCashBalanceLive(portfolioCajaClpAccountId()!).value_clp).toBe(50_000);
    });
  });

  it.each<[string, () => BrokerNotification[], BrokerMovement[]]>([
    ["the caja does not end at zero", () => [purchase()], [sale, { ...cajaOut, amount: 47_001 }, fee("2098-05-22"), fee("2098-06-19")]],
    ["a commission is missing", () => [purchase()], [sale, cajaOut, fee("2098-05-22")]],
    ["the fund was sold twice", () => [purchase()], [...LIST, { ...sale, occurred_on: "2098-06-25", amount: 10_000, units: "7", movement_id: "other#sell:fund" }]],
    ["there were two purchases", () => [purchase(), purchase(undefined, "<vitest-portfolio-2@test>")], LIST],
    [
      "it bought two funds",
      () => [purchase({ positions: [{ ticker: FUND, amount: 900_000 }, { ticker: "ZZOTHER", amount: 50_000 }], cash: 50_000 })],
      LIST,
    ],
  ])("never books shares when %s", (_why, sent, movements) => {
    onFreshInstall(() => {
      registerFund();
      list(movements);
      const funds = mails(sent()).planned.filter((r) => r.code === "portfolio_shares_unstated");
      expect(funds.length).toBeGreaterThan(0);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM movements WHERE to_account_id = ?`).get(racionalEquityAccountId(FUND))).toEqual({ n: 0 });
    });
  });

  it("waits for a read of the list a commission month past the sale, and asks for it once that day came", () => {
    onFreshInstall(() => {
      registerFund();
      list(LIST, null, "2098-07-30T00:00:00.000Z");
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2098-08-06T15:00:00Z") });
      try {
        const early = mails([purchase()]);
        expect(states(early)[0]).toEqual(["manual", "portfolio_shares_unstated", null]);
        expect(early.fetch?.needed).toBe(false);
        vi.setSystemTime(new Date("2098-08-30T15:00:00Z"));
        expect(mails([purchase()]).fetch).toMatchObject({ needed: true, reasons: [expect.stringMatching(/from 2098-08-29 on proves its shares/)] });
        list([], null, "2098-08-30T15:00:00.000Z");
        expect(states(mails([purchase()]))[0]).toEqual(["new", null, "730"]);
        expect(mails([purchase()]).fetch?.needed).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("does not take the shares when the portfolio was charged again after the sale: it was not all sold", () => {
    onFreshInstall(() => {
      registerFund();
      list([...LIST, fee("2098-08-22")]);
      expect(states(mails([purchase()]))[0]).toEqual(["manual", "portfolio_shares_unstated", null]);
    });
  });

  it("does not take the shares of a sale past a split for the shares bought", () => {
    onFreshInstall(() => {
      registerFund();
      list();
      db.prepare(`INSERT INTO equity_splits (ticker, ex_date, numerator, denominator, source, recorded_at) VALUES (?, '2098-06-06', 2, 1, 'manual', '2098-06-06T00:00:00Z')`).run(FUND_TICKER);
      expect(states(mails([purchase()]))[0]).toEqual(["manual", "portfolio_shares_unstated", null]);
    });
  });

  it("recognises a purchase booked by hand, as its parts or whole, whatever the body states", () => {
    for (const parts of [[950_000, 50_000], [1_000_000]]) {
      for (const portfolio of [purchase().portfolio, null]) {
        onFreshInstall(() => {
          registerFund();
          list();
          const targets = [racionalEquityAccountId(FUND), portfolioCajaClpAccountId()!];
          for (const [i, amount] of parts.entries()) {
            insertMovement({ fromAccountId: racionalClp(), toAccountId: targets[i]!, amount, currency: "clp", occurredOn: BOUGHT, note: "vitest hand", unitsDelta: i === 0 ? 730 : null, flowKind: i === 0 ? "stock_buy" : null, evidence: APP_EVIDENCE });
          }
          const before = movementCount();
          expect(states(mails([purchase(portfolio)]))).toEqual([["duplicate", null, null]]);
          expect(movementCount()).toBe(before);
        });
      }
    }
  });

  it("creates no caja for a purchase already on file whole", () => {
    onFreshInstall(() => {
      registerFund();
      list([sale]);
      insertMovement({ fromAccountId: racionalClp(), toAccountId: racionalEquityAccountId(FUND), amount: 1_000_000, currency: "clp", occurredOn: BOUGHT, note: "vitest hand", unitsDelta: 730, flowKind: "stock_buy", evidence: APP_EVIDENCE });
      expect(states(mails([purchase()]))).toEqual([["duplicate", null, null]]);
      expect(portfolioCajaClpAccountId()).toBeNull();
    });
  });

  it("asks a person when the body states no lines and nothing is on file", () => {
    onFreshInstall(() => {
      expect(states(mails([purchase(null)]))).toEqual([["manual", null, null]]);
    });
  });
});

describe("registerListedInstruments", () => {
  afterEach(() => {
    db.prepare(`DELETE FROM market_symbols WHERE ticker IN (?, ?)`).run(FUND, FUND_TICKER);
  });
  const facts = (quote: string, display: string): InstrumentFacts => ({ quote_currency: quote, market_kind: quote === "clp" ? "santiago" : "nyse", exchange: null, name: null, instrument_type: "ETF", display_symbol: display });
  const payload = { broker: "racional" as const, read_at: "2098-09-05T00:00:00.000Z", movements: [sale, sale] };
  const registered = () => db.prepare(`SELECT ticker FROM market_symbols WHERE display_symbol = ?`).all(FUND);

  it("asks once for the Santiago listing of a symbol paid in pesos, and registers it", async () => {
    const asked: string[] = [];
    const describe = async (s: string) => (asked.push(s), facts("clp", FUND));
    expect((await registerListedInstruments(payload, { dryRun: true, describe })).registered).toEqual([FUND_TICKER]);
    expect(asked).toEqual([]);
    expect(await registerListedInstruments(payload, { dryRun: false, describe })).toEqual({ registered: [FUND_TICKER], unregistered: [] });
    expect(asked).toEqual([FUND_TICKER]);
    expect(registered()).toEqual([{ ticker: FUND_TICKER }]);
    expect((await registerListedInstruments(payload, { dryRun: false, describe })).registered).toEqual([]);
  });

  it("registers nothing quoted in another currency, and reports what the provider cannot describe", async () => {
    const other = await registerListedInstruments(payload, { dryRun: false, describe: async () => facts("usd", FUND) });
    expect(other.unregistered[0]?.error).toMatch(/another listing/);
    const failed = await registerListedInstruments(payload, { dryRun: false, describe: async () => Promise.reject(new Error("not found")) });
    expect(failed.unregistered).toEqual([{ symbol: FUND, currency: "clp", error: "not found" }]);
    expect(registered()).toEqual([]);
  });
});

describe("an overdraft of Racional's pesos while a portfolio's sale waits for its instrument", () => {
  /** The fund's symbol while its lookup gives no answer. */
  const NO_ANSWER: ListedInstrumentRegistration = { registered: [], unregistered: [{ symbol: FUND, currency: "clp", error: "no such symbol" }] };
  const deposit = brokerNotification({ kind: "deposit", subject: "Tu depósito", occurred_at: "2098-04-05T15:00:00Z", amount: 1_000_000, currency: "clp", message_id: "<vitest-portfolio-deposit@test>" });
  /** Spends what the portfolio gave back: more than was ever deposited, by its gain. */
  const conversion = brokerNotification({ kind: "wallet_funded", subject: "Agregaste dólares", occurred_at: "2098-07-28T15:00:00Z", amount: 1_000, currency: "usd", clp_amount: 1_027_000, message_id: "<vitest-portfolio-fx@test>" });
  const money = [deposit, purchase()];
  const opening = () => {
    const c = cashOpeningBalance(racionalClp());
    return c == null ? null : { basis: c.basis, amount: c.amount };
  };
  const entries = () => (db.prepare(`SELECT COUNT(*) AS n FROM movements WHERE flow_kind = 'opening_balance'`).get() as { n: number }).n;

  it("plants nothing while the sale is held, and the same ledger follows whichever comes last: the conversion or the lookup's answer", () => {
    const ledgers: unknown[] = [];
    onFreshInstall(() => {
      mails(money);
      list(LIST, NO_ANSWER);
      mails([...money, conversion]);
      expect(opening()).toBeNull();
      expect(entries()).toBe(0);
      registerFund();
      list();
      mails([...money, conversion]);
      expect(opening()).toBeNull();
      ledgers.push(ledger());
    });
    onFreshInstall(() => {
      registerFund();
      mails(money);
      list();
      mails([...money, conversion]);
      expect(opening()).toBeNull();
      ledgers.push(ledger());
    });
    // The conversion read before any list: the portfolio's own mail says money went where only the list tells of its return.
    onFreshInstall(() => {
      mails([...money, conversion]);
      expect(opening()).toBeNull();
      list(LIST, NO_ANSWER);
      expect(opening()).toBeNull();
      registerFund();
      list();
      mails([...money, conversion]);
      expect(entries()).toBe(0);
      ledgers.push(ledger());
    });
    expect(ledgers[1]).toEqual(ledgers[0]);
    expect(ledgers[2]).toEqual(ledgers[0]);
  });

  it("withdraws what was read from the overdraft before the held rows were known, and still proves what they cannot cover", () => {
    onFreshInstall(() => {
      mails([deposit, conversion]);
      expect(opening()).toEqual({ basis: "implied", amount: 27_000 });
      list(LIST, NO_ANSWER);
      expect(opening()).toBeNull();
      expect(entries()).toBe(0);
      // 1.027.000 wait to arrive: a second conversion of 1.200.000 needs 200.000 more than the documents ever brought: 2.227.000 spent, 2.027.000 brought.
      mails([deposit, conversion, { ...conversion, clp_amount: 1_200_000, occurred_at: "2098-07-29T15:00:00Z", message_id: "<vitest-portfolio-fx-2@test>" }]);
      expect(opening()).toEqual({ basis: "implied", amount: 200_000 });
    });
  });

  it("counts nothing that arrives after the overdraft", () => {
    onFreshInstall(() => {
      mails([deposit, { ...conversion, occurred_at: "2098-07-20T15:00:00Z" }]);
      list(LIST, NO_ANSWER);
      expect(opening()).toEqual({ basis: "implied", amount: 27_000 });
    });
  });

  /** The «Retiro» as a list states it when the crawl could not open it. */
  const unopened = brokerMovement({ kind: "withdrawal", title: "Retiro", occurred_on: SOLD, amount: 1_027_000, currency: "clp", incomplete: "vitest: its detail was not read" });
  const sendUnopened = (rows: BrokerMovement[] = [unopened]) => list(rows, null, "2098-07-26T00:00:00.000Z");
  const byHand = (fromAccountId: number, toAccountId: number, amount: number, flowKind: string | null, day = SOLD) =>
    insertMovement({ fromAccountId, toAccountId, amount, currency: "clp", occurredOn: day, note: "vitest hand", unitsDelta: flowKind === "stock_sell" ? 730 : null, flowKind, evidence: APP_EVIDENCE });
  const bank = () => (db.prepare(`SELECT id FROM accounts WHERE id IN (${[...listCheckingRoleAccountIds()].join(",")}) ORDER BY id LIMIT 1`).get() as { id: number }).id;
  /** The fund and the caja, as another «Retiro» left them. */
  const portfolio = () => {
    registerFund();
    list([{ ...sale, occurred_on: "2098-05-02", amount: 10 }, { ...cajaOut, occurred_on: "2098-05-02", amount: 10 }]);
  };

  it("cannot be judged while a «Retiro» nobody opened, or a day nobody could read, may have brought the money", () => {
    onFreshInstall(() => {
      mails([deposit, conversion]);
      expect(opening()).toEqual({ basis: "implied", amount: 27_000 });
      expect(sendUnopened()).toMatchObject({ clean: false, problems: [], set_aside: [{ kind: "withdrawal" }] });
      expect(opening()).toBeNull();
    });
    onFreshInstall(() => {
      mails([deposit, conversion]);
      const read = (days: Partial<BrokerMovementsPayload>) => {
        applyRacionalRead({ broker: "racional", read_at: READ_AT, movements: [], ...days }, "vitest-list.json", null);
        settleBrokerCashOpenings("racional");
      };
      read({ partial_days: [SOLD], unread_days: [SOLD] });
      expect(opening()).toBeNull();
      // A later read lists the day whole: this one has nothing left to say of it.
      read({ partial_days: [SOLD] });
      expect(opening()).toEqual({ basis: "implied", amount: 27_000 });
    });
  });

  it("an unopened «Retiro» is on file once the portfolio's sale and caja of its day add up to it", () => {
    onFreshInstall(() => {
      portfolio();
      byHand(racionalEquityAccountId(FUND), racionalClp(), 980_000, "stock_sell");
      expect(sendUnopened()).toMatchObject({ clean: false });
      byHand(portfolioCajaClpAccountId()!, racionalClp(), 47_000, null);
      expect(sendUnopened()).toMatchObject({ clean: true, inserted: 0, duplicates: 1 });
      expect(sendUnopened([unopened, { ...unopened }])).toMatchObject({ clean: false });
    });
  });

  it("an unopened «Retiro» is on file as the one bank payment of its day and amount that the wallet funds without it", () => {
    onFreshInstall(() => {
      list([interest, fee("2098-05-22")]);
      byHand(racionalClp(), bank(), 1_027_000, null);
      settleBrokerCashOpenings("racional");
      // The wallet never had that money: this «Retiro» may be the sale that brought it.
      expect(sendUnopened()).toMatchObject({ clean: false });
      expect(sendUnopened()).toMatchObject({ clean: false });
      byHand(bank(), racionalClp(), 3_000_000, null, "2098-04-06");
      expect(sendUnopened()).toMatchObject({ clean: true, inserted: 0, duplicates: 1 });
      byHand(racionalClp(), bank(), 1_027_000, null);
      expect(sendUnopened()).toMatchObject({ clean: false });
    });
  });

  it("keeps the balance a person entered", () => {
    onFreshInstall(() => {
      mails([deposit, conversion]);
      supplyCashOpeningByHand(racionalClp(), { amount: 30_000, acquired_on: null, cost: null });
      list(LIST, NO_ANSWER);
      expect(opening()).toEqual({ basis: "manual", amount: 30_000 });
    });
  });
});
