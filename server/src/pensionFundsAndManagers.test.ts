import { pensionAccountCertificatesKind, type PensionAccountCertificatesApplyDetails, type PensionAccountCertificatesPayload, type PensionMovement } from "nw-tracker-contracts";
import { describe, expect, it } from "vitest";
import { findAfpAccountId, listFollowedAfpFundAccounts } from "./afpAccounts.js";
import { afpCuotasCumulativeThroughDate } from "./afpUnoValuation.js";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { openAppMessageKeys } from "./appMessages.js";
import { chileCalendarAddDays } from "./chileDate.js";
import { createPanelAccount } from "./createPanelAccount.js";
import { db } from "./db.js";
import { INGEST_HANDLERS } from "./ingestHandlers.js";
import { IngestRefusal, receiveIngestDocument, rolledBack } from "./ingestReceiver.js";
import { minorAmountSql } from "./moneySql.js";
import { createMovementForAccount } from "./movementCreate.js";
import { movementArrival, setFlowArrival, type FlowArrival } from "./flows/flowFirstSeen.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { deleteMovements } from "./movementWrites.js";
import { applyPensionAccountBalance, applyPensionAccountCertificates, fetchPensionPrices } from "./pensionAccountCertificatesApply.js";
import { reportOpenPensionTransfers, settlePensionManagerTransfers } from "./pensionManagerTransfers.js";
import { syncWatchlistFromApp } from "./watchlist.js";
import { UnpublishedFundError, upsertSpAfpFundUnits, type SpAfpFundUnitRow } from "./spAfpFundUnits.js";

/**
 * Funds and managers the code has no list of, on a synthetic member. Managers `zeta` and `kappa` and the
 * fund codes are invented; each (manager, fund) has a price level of its own and one peso more each day, so
 * a price names its manager, its fund and its day.
 */
const RUT = "11.111.111-1";
const LEVEL: Record<string, number> = { "zeta|A": 10_000, "zeta|G1": 30_000, "kappa|A": 50_000, "kappa|G1": 70_000, "omega|A": 90_000, "omega|G1": 110_000 };
const FROM = "2021-01-01";
const DAYS = 730;
const priceOn = (key: string, day: string) => LEVEL[key]! + Math.round((Date.parse(day) - Date.parse(FROM)) / 86_400_000);
const pricesOf = (...keys: string[]): SpAfpFundUnitRow[] =>
  keys.flatMap((key) => {
    const [afp, fund] = key.split("|") as [string, string];
    return Array.from({ length: DAYS }, (_, i) => {
      const day = chileCalendarAddDays(FROM, i);
      return { afp, fund, day, unit_value: priceOn(key, day), provisional: false };
    });
  });
const ALL = pricesOf(...Object.keys(LEVEL));

/** A row at `key`'s price of `day`; its pesos follow from the cuotas unless given. */
function row(key: string, code: string, day: string, cuotas: number, pesos = Math.round(Math.abs(cuotas) * priceOn(key, day))): PensionMovement {
  return {
    period: day.slice(0, 7),
    direction: cuotas < 0 ? "debit" : "credit",
    code,
    description: `code ${code}`,
    pesos,
    cuotas: Math.abs(cuotas),
    valor_cuota: priceOn(key, day),
    employer_rut: code === "110101" ? RUT : null,
    fund: key.split("|")[1]!,
  };
}

/** A read on 2022-11-22 (a Tuesday) stating `holdings`; the site's price is Friday's. */
function read(manager: string, holdings: Record<string, number>, rows: Record<string, PensionMovement[]>, readDay = "2022-11-22"): PensionAccountCertificatesPayload {
  const header = { issued_on: readDay, from_period: "1981-05", to_period: readDay.slice(0, 7) };
  const priced = chileCalendarAddDays(readDay, -4);
  const contributions = Object.values(rows).flat().filter((r) => r.code === "110101");
  return {
    manager,
    product: "mandatory",
    read_at: `${readDay}T15:00:00Z`,
    holdings: Object.entries(holdings).map(([fund, cuotas]) => {
      const valor_cuota = priceOn(`${manager}|${fund}`, priced);
      return { fund, cuotas, valor_cuota, pesos: Math.round(cuotas * valor_cuota) };
    }),
    recent_movements: [],
    contributions: {
      ...header,
      folio: "F1",
      rows: contributions.map((r) => ({ period: r.period, description: "COTIZACION NORMAL", paid_on: `${r.period}-10`, pesos: r.pesos, cuotas: r.cuotas, valor_cuota: r.valor_cuota, payer_rut: RUT, fund: r.fund })),
    },
    movements: Object.entries(rows).map(([fund, list]) => ({ ...header, folio: `F-${fund}`, fund, rows: list })),
  };
}

/** `fresh` puts the prices on file. */
const send = (p: PensionAccountCertificatesPayload, prices: SpAfpFundUnitRow[] = []) => applyPensionAccountCertificates(p, "test:pension-funds", prices);
const account = (afp: string, fund: string) => findAfpAccountId({ afp, fund })!;
const rowsOf = (id: number) =>
  db
    .prepare(
      `SELECT occurred_on AS day, ${minorAmountSql("amount_minor", "currency")} AS amount, units_delta AS cuotas, flow_kind AS kind
         FROM movements WHERE account_id = ? ORDER BY occurred_on, id`
    )
    .all(id);
/** The transfers the importer wrote; one a person entered has no note. */
const transfers = () =>
  db
    .prepare(
      `SELECT from_account_id AS src, to_account_id AS dst, occurred_on AS day, ${minorAmountSql("amount_minor", "currency")} AS amount,
              units_delta AS cuotas, counter_units_delta AS counter
         FROM movements WHERE flow_kind = 'afp_fund_switch' AND note LIKE '% AFP %' ORDER BY id`
    )
    .all();
const conditions = () => openAppMessageKeys("pension-transfer:");
const contradictions = () =>
  db.prepare(`SELECT condition_key AS key, body FROM app_messages WHERE condition_key LIKE 'pension-pair-contradicted:%' AND resolved_at IS NULL ORDER BY id`).all();
const cuotas = (id: number) => afpCuotasCumulativeThroughDate(id, "2099-12-31");

/** No pension account holds anything, as on an install whose member never had another. */
function fresh(fn: () => void): void {
  rolledBack(() => {
    db.prepare(`DELETE FROM movements WHERE account_id IN (SELECT id FROM accounts WHERE fund_series_key LIKE 'afp\\_%' ESCAPE '\\')
      OR from_account_id IN (SELECT id FROM accounts WHERE fund_series_key LIKE 'afp\\_%' ESCAPE '\\')
      OR to_account_id IN (SELECT id FROM accounts WHERE fund_series_key LIKE 'afp\\_%' ESCAPE '\\')`).run();
    upsertSpAfpFundUnits(ALL, { dryRun: false });
    fn();
  });
}

describe("a fund the app has no list of", () => {
  it("is an account of its own, beside another fund held at the same time", () => {
    fresh(() => {
      const p = read("zeta", { A: 30, G1: 5 }, {
        A: [row("zeta|A", "110101", "2022-03-11", 10), row("zeta|A", "110101", "2022-04-11", 20)],
        G1: [row("zeta|G1", "110101", "2022-04-11", 5)],
      });
      expect(send(p)).toMatchObject({ applied: true, inserted: 3, problems: [], funds: [{ fund: "A", value_check: { status: "match" } }, { fund: "G1", value_check: { status: "match" } }] });
      const id = account("zeta", "G1");
      expect(db.prepare(`SELECT name, import_key, fund_series_key FROM accounts WHERE id = ?`).get(id)).toEqual({
        name: "ZETA-G1",
        import_key: "import:afp|afp=zeta|fund=G1",
        fund_series_key: "afp_zeta_cuota_g1",
      });
      expect([cuotas(account("zeta", "A")), cuotas(id)]).toEqual([30, 5]);
      expect(listFollowedAfpFundAccounts().filter((a) => a.afp === "zeta").map((a) => a.fund).sort()).toEqual(["A", "G1"]);
      syncWatchlistFromApp();
      expect(db.prepare(`SELECT label, source FROM market_display_series WHERE slug = 'afp_zeta_cuota_g1'`).get()).toEqual({ label: "ZETA-G1", source: "account" });
      expect(send(p)).toMatchObject({ applied: true, inserted: 0, problems: [] });
      expect(applyPensionAccountBalance({ manager: p.manager, product: p.product, read_at: p.read_at, holdings: p.holdings, recent_movements: [] })).toMatchObject({
        certificates_needed: false,
      });
    });
  });

  it("without published unit values is refused by name, and creates nothing", async () => {
    const p = read("zeta", {}, { X9: [] });
    p.holdings = [{ fund: "X9", cuotas: 5, valor_cuota: 100, pesos: 500 }];
    const unpublished = async (fund: string) => {
      throw new UnpublishedFundError(fund);
    };
    await expect(fetchPensionPrices(p, unpublished)).rejects.toThrow(IngestRefusal);
    await expect(fetchPensionPrices(p, unpublished)).rejects.toThrow(/AFP ZETA's fund X9.*publishes no unit values/);
    // The fund is published, without this manager.
    expect(() => send(p, [])).toThrow(/AFP ZETA's fund X9.*no value of this manager/);
    expect(findAfpAccountId({ afp: "zeta", fund: "X9" })).toBeNull();
  });
});

describe("a change of fund inside a manager", () => {
  const A = [row("zeta|A", "110101", "2022-03-11", 10)];
  const pesos = Math.round(10 * priceOn("zeta|A", "2022-05-11"));
  const bought = Math.round((pesos / priceOn("zeta|G1", "2022-05-11")) * 100) / 100;
  const sold = row("zeta|A", "120999", "2022-05-11", -10, pesos);
  const got = row("zeta|G1", "110999", "2022-05-11", bought, pesos);

  it("is one transfer, no income and no expense, and the fund left keeps no price after it", () => {
    fresh(() => {
      send(read("zeta", { A: 10 }, { A }, "2022-04-22"));
      const p = read("zeta", { G1: bought }, { A: [...A, sold], G1: [got] });
      expect(send(p)).toMatchObject({ applied: true, inserted: 1, problems: [] });
      const [a, g] = [account("zeta", "A"), account("zeta", "G1")];
      expect(transfers()).toEqual([{ src: a, dst: g, day: "2022-05-12", amount: pesos, cuotas: 10, counter: bought }]);
      expect(rowsOf(g)).toEqual([]);
      expect([cuotas(a), cuotas(g)]).toEqual([0, bought]);
      expect(db.prepare(`SELECT MAX(day) FROM fund_unit_daily WHERE series_key = 'afp_zeta_cuota_a'`).pluck().get()).toBe("2022-05-12");
      expect(listFollowedAfpFundAccounts().filter((x) => x.afp === "zeta").map((x) => x.fund)).toEqual(["G1"]);
      expect(send(p)).toMatchObject({ applied: true, inserted: 0, problems: [] });
      expect(transfers()).toHaveLength(1);
      expect(db.prepare(`SELECT MAX(day) FROM fund_unit_daily WHERE series_key = 'afp_zeta_cuota_a'`).pluck().get()).toBe("2022-05-12");
    });
  });

  it("writes the same on a first read", () => {
    fresh(() => {
      expect(send(read("zeta", { G1: bought }, { A: [...A, sold], G1: [got] }))).toMatchObject({ applied: true, inserted: 2, problems: [] });
      expect(transfers()).toHaveLength(1);
      expect([cuotas(account("zeta", "A")), cuotas(account("zeta", "G1"))]).toEqual([0, bought]);
    });
  });

  it("is never guessed: two rows that could be the other side, or none, fail the read", () => {
    fresh(() => {
      const twice = send(read("zeta", { G1: 2 * bought }, { A: [...A, sold], G1: [got, got] }));
      expect(twice).toMatchObject({ applied: false, inserted: 0 });
      expect(twice.problems.join()).toMatch(/more than one row could be the other side/);
      const none = send(read("zeta", { G1: 0 }, { A: [...A, sold], G1: [] }));
      expect(none.applied).toBe(false);
      expect(none.problems.join()).toMatch(/no other fund received them/);
      expect(transfers()).toEqual([]);
    });
  });
});

describe("a change of manager", () => {
  // 30 cuotas at zeta, sold 2022-05-11; kappa received them on 2022-05-18.
  const atZeta = [row("zeta|A", "110101", "2022-03-11", 10), row("zeta|A", "110101", "2022-04-11", 20)];
  const left = row("zeta|A", "120700", "2022-05-11", -30);
  const arrivedCuotas = 6.05;
  const arrived = row("kappa|A", "110710", "2022-05-18", arrivedCuotas);
  const atKappa = row("kappa|A", "110101", "2022-06-10", 2);
  const kappaFull = () => read("kappa", { A: arrivedCuotas + 2 }, { A: [atKappa, arrived, left, ...atZeta] });
  const zetaLast = () => read("zeta", {}, { A: [...atZeta, left] });
  const soldShows = "2022-05-12";
  const arrivalShows = "2022-05-19";

  it("on a new install is the opening balance, the earlier manager's rows left out", () => {
    fresh(() => {
      const r = send(kappaFull());
      expect(r).toMatchObject({ applied: true, inserted: 2, problems: [], funds: [{ earlier_manager_rows: 3, value_check: { status: "match" } }] });
      expect(rowsOf(account("kappa", "A"))).toEqual([
        { day: arrivalShows, amount: arrived.pesos, cuotas: arrivedCuotas, kind: "opening_balance" },
        { day: "2022-06-13", amount: atKappa.pesos, cuotas: 2, kind: null },
      ]);
      expect(findAfpAccountId({ afp: "zeta", fund: "A" })).toBeNull();
      expect(conditions()).toEqual([]);
      expect(send(kappaFull())).toMatchObject({ applied: true, inserted: 0, problems: [] });
    });
  });

  it("closes the old account with one transfer when the new manager's certificate arrives, in either order", () => {
    for (const zetaSaysItLeft of [true, false]) {
      fresh(() => {
        send(read("zeta", { A: 30 }, { A: atZeta }, "2022-04-22"));
        const zeta = account("zeta", "A");
        if (zetaSaysItLeft) {
          expect(send(zetaLast())).toMatchObject({ applied: true, inserted: 0, problems: [], funds: [{ rows: expect.arrayContaining([expect.objectContaining({ state: "open", cuotas: -30 })]) as unknown }] });
          expect(conditions()).toEqual([`pension-transfer:${zeta}`]);
          // The money in transit keeps the pesos it was sold for, and the site's empty balance agrees.
          expect(accountMarkClpAtYmd(zeta, "2022-09-01")?.value_clp).toBe(left.pesos);
          expect(applyPensionAccountBalance({ manager: "zeta", product: "mandatory", read_at: "2022-11-22T15:00:00Z", holdings: [], recent_movements: [] }).certificates_needed).toBe(false);
          expect(send(zetaLast())).toMatchObject({ applied: true, inserted: 0, problems: [] });
        }
        expect(send(kappaFull())).toMatchObject({ applied: true, inserted: 2, problems: [] });
        expect(transfers()).toEqual([{ src: zeta, dst: account("kappa", "A"), day: arrivalShows, amount: left.pesos, cuotas: 30, counter: arrivedCuotas }]);
        expect([cuotas(zeta), cuotas(account("kappa", "A"))]).toEqual([0, arrivedCuotas + 2]);
        expect(db.prepare(`SELECT MAX(day) FROM fund_unit_daily WHERE series_key = 'afp_zeta_cuota_a'`).pluck().get()).toBe(soldShows);
        expect(conditions()).toEqual([]);
        expect(send(kappaFull())).toMatchObject({ applied: true, inserted: 0, problems: [] });
        expect(send(zetaLast())).toMatchObject({ applied: true, inserted: 0, problems: [] });
        expect(conditions()).toEqual([]);
      });
    }
  });

  /** Zeta's ledger before it says anything left. */
  const zetaHeld = () => send(read("zeta", { A: 30 }, { A: atZeta }, "2022-04-22"));
  /** What the new manager's certificate says when it leaves out what other managers held. */
  const arrival = (afp: string, day: string, pesos: number) => {
    const key = `${afp}|A`;
    const units = Math.round((pesos / priceOn(key, day)) * 100) / 100;
    return () => send(read(afp, { A: units }, { A: [row(key, "110710", day, units, pesos)] }));
  };
  const outcome = () => ({ transfers: transfers().length, waiting: conditions().length });

  const open = () =>
    db.prepare(`SELECT account_id AS account, direction, occurred_on AS day, ${minorAmountSql("amount_minor", "currency")} AS pesos, cuotas FROM pension_open_transfers ORDER BY account_id, direction, day`).all() as {
      account: number; direction: string; day: string; pesos: number; cuotas: number;
    }[];
  /** The state without ids, which follow the order the documents came in. */
  const state = () => {
    const names = new Map((db.prepare(`SELECT id, import_key FROM accounts`).all() as { id: number; import_key: string }[]).map((a) => [a.id, a.import_key]));
    return {
      transfers: (transfers() as { src: number; dst: number; day: string }[]).map((t) => ({ ...t, src: names.get(t.src), dst: names.get(t.dst) })).sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))),
      openings: (db.prepare(`SELECT account_id AS account, occurred_on AS day, units_delta AS cuotas FROM movements WHERE flow_kind = 'opening_balance' AND id IN (SELECT movement_id FROM pension_arrival_openings) ORDER BY occurred_on, units_delta`).all() as { account: number }[]).map((o) => ({ ...o, account: names.get(o.account) })),
      open: open().map((o) => ({ ...o, account: names.get(o.account) })).sort((x, y) => `${x.account}`.localeCompare(`${y.account}`)),
      waiting: conditions().length,
    };
  };
  const orders = <T,>(items: T[]): T[][] => (items.length < 2 ? [items] : items.flatMap((x, i) => orders(items.filter((_, j) => j !== i)).map((rest) => [x, ...rest])));

  describe("with no certificate that states both sides", () => {
    const cases: [string, number, string, { transfers: number; waiting: number }][] = [
      ["the same pesos a week later is the transfer", left.pesos + 1, "2022-05-18", { transfers: 1, waiting: 0 }],
      ["pesos that differ by more than rounding wait on both sides", left.pesos + 2, "2022-05-18", { transfers: 0, waiting: 2 }],
      ["four weeks later still matches", left.pesos, "2022-06-09", { transfers: 1, waiting: 0 }],
      ["an arrival months later waits on both sides", left.pesos, "2022-09-14", { transfers: 0, waiting: 2 }],
      ["an arrival before the departure waits on both sides", left.pesos, "2022-05-04", { transfers: 0, waiting: 2 }],
    ];
    for (const [name, pesos, day, expected] of cases) {
      it(`${name}, whichever arrives first`, () => {
        const written = [["out", "in"], ["in", "out"]].map((order) => {
          let end: unknown;
          fresh(() => {
            zetaHeld();
            for (const side of order) (side === "out" ? () => send(zetaLast()) : arrival("kappa", day, pesos))();
            expect(outcome(), order.join()).toEqual(expected);
            // A later read of either changes nothing.
            send(zetaLast());
            arrival("kappa", day, pesos)();
            expect(outcome(), order.join()).toEqual(expected);
            end = (transfers() as { day: string; amount: number; cuotas: number; counter: number }[]).map((t) => [t.day, t.amount, t.cuotas, t.counter]);
          });
          return end;
        });
        expect(written[0]).toEqual(written[1]);
      });
    }
  });

  // Replays every order of its documents, as the group below: past 5 s on a loaded machine.
  describe("a second arrival that fits too", { timeout: 60_000 }, () => {
    const DAY = "2022-05-18";
    const kappaSamePesos = arrival("kappa", DAY, left.pesos);
    const omegaSamePesos = arrival("omega", "2022-05-25", left.pesos);
    const omegaStates = () => {
      const got = row("omega|A", "110710", "2022-05-25", Math.round((left.pesos * 1.01 / priceOn("omega|A", "2022-05-25")) * 100) / 100);
      return send(read("omega", { A: got.cuotas }, { A: [got, left, ...atZeta] }));
    };
    const endOf = (steps: (() => unknown)[]) => {
      let end: ReturnType<typeof state> | null = null;
      fresh(() => {
        zetaHeld();
        for (const step of steps) step();
        end = state();
        const ids = db.prepare(`SELECT MAX(id) FROM movements`).pluck();
        const before = ids.get();
        expect(settlePensionManagerTransfers()).toEqual({ transfers: [], openings: [], heldBack: [], contradicted: [] });
        reportOpenPensionTransfers();
        // The documents once more, the last one first.
        steps.at(-1)!();
        steps[0]!();
        expect([state(), ids.get()]).toEqual([end, before]);
      });
      return end!;
    };

    it("read later takes the transfer back: all three wait", () => {
      fresh(() => {
        zetaHeld();
        send(zetaLast());
        kappaSamePesos();
        const [zeta, kappa] = [account("zeta", "A"), account("kappa", "A")];
        expect(outcome()).toEqual({ transfers: 1, waiting: 0 });
        expect(cuotas(kappa)).toBeGreaterThan(0);
        expect(omegaSamePesos()).toMatchObject({ applied: true, inserted: 0, problems: [] });
        expect(outcome()).toEqual({ transfers: 0, waiting: 3 });
        // Nobody counts the money twice: it is in the account it left, at what it was sold for.
        expect([cuotas(zeta), cuotas(kappa), cuotas(account("omega", "A"))]).toEqual([30, 0, 0]);
        expect(accountMarkClpAtYmd(zeta, "2022-09-01")?.value_clp).toBe(left.pesos);
      });
    });

    it("leaves all three waiting, whichever came first", () => {
      const zetaSays = () => send(zetaLast());
      const ends = orders([zetaSays, kappaSamePesos, omegaSamePesos]).map(endOf);
      expect(ends[0]).toMatchObject({ transfers: [], waiting: 3 });
      expect(ends[0]!.open.map((o) => o.direction).sort()).toEqual(["in", "in", "out"]);
      for (const end of ends) expect(end).toEqual(ends[0]);
    });

    for (const [name, omega] of [["its pesos alone", omegaSamePesos], ["a certificate too", omegaStates]] as const) {
      const [zetaSays, kappaStates] = [() => send(zetaLast()), () => send(kappaFull())];
      const all = { silent: orders([kappaStates, omega]), stated: orders([zetaSays, kappaStates, omega]) };
      for (const [old, list] of Object.entries(all)) {
        it(`by ${name}, waits beside one a certificate proved, the old manager ${old}`, () => {
          const ends = list.map(endOf);
          expect(ends[0]).toMatchObject({ transfers: [], open: [{ direction: "in" }, { direction: "in" }, { direction: "out", day: soldShows, pesos: left.pesos, cuotas: 30 }], waiting: 3 });
          for (const end of ends) expect(end).toEqual(ends[0]);
        });
      }
    }

    for (const [name, day, pesos] of [["in pesos", DAY, left.pesos + 2], ["being months later", "2022-09-14", left.pesos], ["being before the departure", "2022-05-04", left.pesos]] as const) {
      it(`that does not fit, ${name}, leaves the transfer as it was`, () => {
        const ends = orders([() => send(zetaLast()), kappaSamePesos, arrival("omega", day, pesos)]).map(endOf);
        expect(ends[0]).toMatchObject({ transfers: [{ day: arrivalShows, cuotas: 30 }], open: [{ direction: "in" }], waiting: 1 });
        for (const end of ends) expect(end).toEqual(ends[0]);
      });
    }

    it("never takes back the transfer a person entered, before it came or to settle the wait", () => {
      const enter = () => {
        const kappa = account("kappa", "A");
        const units = open().find((o) => o.account === kappa)!.cuotas;
        expect(
          createMovementForAccount(kappa, {
            occurred_on: arrivalShows, amount: left.pesos, currency: "clp", units_delta: 30, counter_units_delta: units, counterpart_account_id: account("zeta", "A"), counterpart_role: "from",
          })
        ).toMatchObject({ ok: true });
        reportOpenPensionTransfers();
      };
      const byHand = () => db.prepare(`SELECT COUNT(*) FROM movements WHERE flow_kind = 'afp_fund_switch' AND id NOT IN (SELECT transfer_movement_id FROM pension_manager_transfer_matches)`).pluck().get();
      // Kappa's pesos differ, so both sides wait for the person; then omega's equal the departure's.
      const kappaOther = arrival("kappa", DAY, left.pesos + 50);
      const zetaSays = () => send(zetaLast());
      const steps = [[zetaSays, kappaSamePesos, omegaSamePesos, enter], [zetaSays, kappaOther, enter, omegaSamePesos]];
      for (const list of steps) {
        fresh(() => {
          const before = byHand() as number;
          zetaHeld();
          for (const step of list) step();
          for (let n = 0; n < 2; n++) {
            expect(outcome()).toEqual({ transfers: 0, waiting: 1 });
            expect(open().map((o) => [o.account, o.direction])).toEqual([[account("omega", "A"), "in"]]);
            expect(byHand()).toBe(before + 1);
            send(zetaLast());
            omegaSamePesos();
          }
        });
      }
    });

    /** Files a note on the transfer that reached an account. */
    const noteTransferInto = (accountId: number) => {
      const made = db.prepare(`SELECT id, flow_id FROM movements WHERE to_account_id = ?`).get(accountId) as { id: number; flow_id: number };
      db.prepare(`INSERT INTO flow_notes (flow_id, account_id, notes) VALUES (?, ?, 'vitest note')`).run(made.flow_id, accountId);
      return made;
    };

    it("leaves a transfer a person wrote a note on, and says while another side fits it", () => {
      fresh(() => {
        zetaHeld();
        send(zetaLast());
        kappaSamePesos();
        const kappa = account("kappa", "A");
        const made = noteTransferInto(kappa);
        reportOpenPensionTransfers();
        expect(contradictions()).toEqual([]);
        omegaSamePesos();
        for (let n = 0; n < 2; n++) {
          expect(outcome()).toEqual({ transfers: 1, waiting: 1 });
          expect(contradictions()).toEqual([
            { key: `pension-pair-contradicted:${made.id}`, body: expect.stringMatching(`the departure fits .* reached account ${account("omega", "A")} `) as unknown },
          ]);
          reportOpenPensionTransfers();
        }
        // The note gone, both sides are judged again.
        db.prepare(`DELETE FROM flow_notes WHERE flow_id = ?`).run(made.flow_id);
        reportOpenPensionTransfers();
        expect([outcome(), contradictions()]).toEqual([{ transfers: 0, waiting: 3 }, []]);
      });
    });

    it("says a transfer a person filed and then changed no longer joins two sides that fit", () => {
      fresh(() => {
        zetaHeld();
        send(zetaLast());
        kappaSamePesos();
        const made = noteTransferInto(account("kappa", "A"));
        db.prepare(`UPDATE movements SET amount_minor = amount_minor + 1000 WHERE id = ?`).run(made.id);
        reportOpenPensionTransfers();
        expect(contradictions()).toEqual([{ key: `pension-pair-contradicted:${made.id}`, body: expect.stringMatching(/their pesos or days no longer fit each other/) as unknown }]);
      });
    });

    it("says a certificate states another departure than the one of a transfer a person filed, until they enter it themselves", () => {
      const units = Math.round((left.pesos / priceOn("kappa|A", DAY)) * 100) / 100;
      const stated = row("omega|A", "120700", "2022-05-10", -Math.round((left.pesos / priceOn("omega|A", "2022-05-10")) * 100) / 100, left.pesos);
      const kappaSaysOmega = () => send(read("kappa", { A: units }, { A: [row("kappa|A", "110710", DAY, units, left.pesos), stated] }));
      fresh(() => {
        zetaHeld();
        send(zetaLast());
        kappaSamePesos();
        const [zeta, kappa] = [account("zeta", "A"), account("kappa", "A")];
        const made = noteTransferInto(kappa);
        const filed = () => db.prepare(`SELECT * FROM movements WHERE id = ?`).get(made.id);
        const before = filed();
        expect(kappaSaysOmega()).toMatchObject({ applied: true, inserted: 0, problems: [] });
        expect(contradictions()).toEqual([
          { key: `pension-pair-contradicted:${made.id}`, body: expect.stringContaining(`states another departure; its certificate says they left an earlier manager as ${stated.cuotas} cuotas`) as unknown },
        ]);
        expect([filed(), outcome()]).toEqual([before, { transfers: 1, waiting: 0 }]);
        deleteMovements([made.id]);
        expect(
          createMovementForAccount(kappa, {
            occurred_on: arrivalShows, amount: left.pesos, currency: "clp", units_delta: 30, counter_units_delta: units, counterpart_account_id: zeta, counterpart_role: "from",
          })
        ).toMatchObject({ ok: true });
        kappaSaysOmega();
        expect([conditions(), contradictions(), cuotas(zeta), cuotas(kappa)]).toEqual([[], [], 0, units]);
      });
    });
  });

  // Each case replays every order of its documents, twice: past 5 s on a loaded machine.
  describe("an arrival read before the earlier manager's documents", { timeout: 60_000 }, () => {
    const zetaSays = () => send(zetaLast());
    const kappaStates = () => send(kappaFull());
    const DAY = "2022-05-18";
    const kappaSamePesos = arrival("kappa", DAY, left.pesos);
    const omegaSamePesos = arrival("omega", "2022-05-25", left.pesos);
    const VALUE_DAYS = ["2022-04-20", "2022-05-15", "2022-05-19", "2022-05-26", "2022-07-01", "2022-11-18"];
    const values = () =>
      ["zeta", "kappa", "omega"].map((afp) => {
        const id = findAfpAccountId({ afp, fund: "A" });
        return VALUE_DAYS.map((day) => (id === null || cuotas(id) === 0 ? 0 : (accountMarkClpAtYmd(id, day)?.value_clp ?? 0)));
      });
    /** A peso account that stands for a manager the app does not read. */
    const inPesos = () => createPanelAccount({ account: { account_type: "clp_cash", name: "vitest AFP omega", bucket_slug: "cash_savings", exclude_from_group_totals: false } }).account_id;
    /** A person empties zeta by hand. */
    const emptyInto = (pesosAccount: number, day: string) =>
      expect(
        createMovementForAccount(account("zeta", "A"), {
          occurred_on: day, amount: day === soldShows ? left.pesos : Math.round(30 * priceOn("zeta|A", day)), currency: "clp", units_delta: 30, counterpart_account_id: pesosAccount, counterpart_role: "to",
        })
      ).toMatchObject({ ok: true });
    /** Where each fund's price series ends: the day its last units were sold. */
    const seriesEnds = () => db.prepare(`SELECT series_key AS key, MAX(day) AS day FROM fund_unit_daily WHERE series_key LIKE 'afp\\_%' ESCAPE '\\' GROUP BY series_key ORDER BY series_key`).all();
    /** The end of each order the documents may come in, the earlier manager's included, settled again and with every document sent twice. */
    const endsOf = (steps: (() => unknown)[], check?: () => void) =>
      orders(steps).map((list) => {
        let end: unknown;
        fresh(() => {
          for (const step of list) expect(step()).toMatchObject({ applied: true, problems: [] });
          end = { ...state(), values: values(), seriesEnds: seriesEnds() };
          check?.();
          const ids = db.prepare(`SELECT MAX(id) FROM movements`).pluck();
          const before = ids.get();
          reportOpenPensionTransfers();
          for (const step of list) step();
          expect([{ ...state(), values: values(), seriesEnds: seriesEnds() }, ids.get()]).toEqual([end, before]);
        });
        return end;
      });
    const CASES: [string, (() => unknown)[], object][] = [
      ["by equal pesos", [zetaHeld, zetaSays, kappaSamePesos], { transfers: [{ day: arrivalShows, cuotas: 30 }], openings: [], open: [], waiting: 0 }],
      ["by what its certificate states", [zetaHeld, zetaSays, kappaStates], { transfers: [{ day: arrivalShows, cuotas: 30, counter: arrivedCuotas }], openings: [], open: [], waiting: 0 }],
      ["by a certificate alone, the departure on no document of the old manager", [zetaHeld, kappaStates], { transfers: [{ day: arrivalShows, cuotas: 30 }], openings: [], open: [], waiting: 0 }],
    ];
    for (const [name, steps, expected] of CASES) {
      it(`becomes the transfer ${name}, in every order`, () => {
        const ends = endsOf(steps, () => expect(cuotas(account("zeta", "A"))).toBe(0));
        expect(ends[0]).toMatchObject(expected);
        for (const end of ends) expect(end).toEqual(ends[0]);
      });
    }

    it("waits beside another arrival that fits the same departure, in every order", () => {
      const ends = endsOf([zetaHeld, zetaSays, kappaSamePesos, omegaSamePesos]);
      expect(ends[0]).toMatchObject({ transfers: [], openings: [], open: [{ direction: "in" }, { direction: "in" }, { direction: "out" }], waiting: 3 });
      for (const end of ends) expect(end).toEqual(ends[0]);
    });

    it("waits when nothing says it is what left the earlier manager, in every order", () => {
      for (const kappa of [arrival("kappa", DAY, left.pesos + 2), arrival("kappa", "2022-09-14", left.pesos)]) {
        const ends = endsOf([zetaHeld, zetaSays, kappa]);
        expect(ends[0]).toMatchObject({ transfers: [], openings: [], waiting: 2 });
        for (const end of ends) expect(end).toEqual(ends[0]);
      }
    });

    // What reached kappa in May left it in September for omega.
    const kappaLeft = row("kappa|A", "120700", "2022-09-14", -arrivedCuotas);

    it("stays the opening balance when the other manager held nothing before it, in every order", () => {
      const kappaWhole = () => send(read("kappa", {}, { A: [arrived, kappaLeft] }));
      const ends = endsOf([kappaWhole, arrival("omega", "2022-09-21", kappaLeft.pesos)]);
      expect(ends[0]).toMatchObject({ openings: [{ day: arrivalShows, cuotas: arrivedCuotas }], open: [], waiting: 0 });
      for (const end of ends) expect(end).toEqual(ends[0]);
    });

    it("becomes the transfer of a chain of two changes, in every order", () => {
      const chain = endsOf([zetaSays, () => send(read("kappa", {}, { A: [arrived, kappaLeft, left, ...atZeta] })), arrival("omega", "2022-09-21", kappaLeft.pesos)]);
      expect(chain[0]).toMatchObject({ openings: [], open: [], waiting: 0 });
      for (const end of chain) expect(end).toEqual(chain[0]);
    });

    it("does not pair by equal pesos with a departure its certificate contradicts, in every order", () => {
      // The certificate states what left omega; zeta's departure has the arrival's very pesos.
      const units = Math.round((left.pesos / priceOn("kappa|A", DAY)) * 100) / 100;
      const same = row("kappa|A", "110710", DAY, units, left.pesos);
      const stated = row("omega|A", "120700", "2022-05-10", -Math.round((left.pesos / priceOn("omega|A", "2022-05-10")) * 100) / 100, left.pesos);
      const kappaSaysOmega = () => send(read("kappa", { A: units }, { A: [same, stated] }));
      const said = (afp: string) => db.prepare(`SELECT body FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).pluck().get(`pension-transfer:${account(afp, "A")}`);
      // Omega's account holds other units than the ones stated: nothing proves which left it.
      const omegaHolds = () => send(read("omega", { A: stated.cuotas + 1 }, { A: [row("omega|A", "110101", "2022-04-11", stated.cuotas + 1)] }, "2022-04-22"));
      const waits = endsOf([zetaSays, omegaHolds, kappaSaysOmega], () => expect(said("kappa")).toMatch(`says they left an earlier manager as ${stated.cuotas} cuotas`));
      expect(waits[0]).toMatchObject({ transfers: [], openings: [], open: [{ direction: "in" }, { direction: "out" }], waiting: 2 });
      for (const end of waits) expect(end).toEqual(waits[0]);
      // With no account of omega its departure can never come, but zeta still counts its units: counted once, there.
      const alone = endsOf([zetaHeld, zetaSays, kappaSaysOmega], () => {
        expect([cuotas(account("zeta", "A")), cuotas(account("kappa", "A"))]).toEqual([30, 0]);
        expect(said("kappa")).toMatch(new RegExp(`from AFP OMEGA, which has no account here, and account ${account("zeta", "A")} .* still counts 30 cuotas.*says they left an earlier manager as ${stated.cuotas} cuotas`));
      });
      expect(alone[0]).toMatchObject({ transfers: [], openings: [], open: [{ direction: "in" }, { direction: "out" }], waiting: 2 });
      for (const end of alone) expect(end).toEqual(alone[0]);
      // First without what it came from, by its pesos the transfer; the certificate read later takes it back.
      fresh(() => {
        zetaSays();
        kappaSamePesos();
        expect(outcome()).toEqual({ transfers: 1, waiting: 0 });
        kappaSaysOmega();
        expect(outcome()).toEqual({ transfers: 0, waiting: 2 });
      });
      const madeId = () => db.prepare(`SELECT transfer_movement_id FROM pension_manager_transfer_matches`).pluck().get() as number;
      // The arrival paired again with the departure its certificate states, on file by then, is no new money.
      fresh(() => {
        zetaSays();
        send(read("omega", { A: stated.cuotas }, { A: [row("omega|A", "110101", "2022-04-11", stated.cuotas)] }, "2022-04-22"));
        kappaSamePesos();
        const arrived: FlowArrival = { kind: "stamped", stamp: { on: "2022-07-01", at: "2022-07-01T00:00:00.000Z", seq: 1 } };
        setFlowArrival(movementFlowId(madeId()), arrived);
        kappaSaysOmega();
        expect(transfers()).toMatchObject([{ src: account("omega", "A") }]);
        expect(movementArrival(madeId())).toEqual(arrived);
      });
      // With omega's own document the stated one is the transfer, and zeta's waits.
      const omegaSays = () => send(read("omega", {}, { A: [row("omega|A", "110101", "2022-04-11", stated.cuotas), stated] }));
      const both = endsOf([zetaSays, omegaSays, kappaSaysOmega]);
      expect(both[0]).toMatchObject({ transfers: [{ src: "import:afp|afp=omega|fund=A", cuotas: stated.cuotas }], openings: [], open: [{ direction: "out", cuotas: 30 }], waiting: 1 });
      for (const end of both) expect(end).toEqual(both[0]);
    });

    it("waits while the price its certificate states may be more than one manager's, or the source has an account of another fund", () => {
      const units = Math.round((left.pesos / priceOn("kappa|A", DAY)) * 100) / 100;
      const stated = row("omega|A", "120700", "2022-05-10", -Math.round((left.pesos / priceOn("omega|A", "2022-05-10")) * 100) / 100, left.pesos);
      const kappaSaysOmega = () => send(read("kappa", { A: units }, { A: [row("kappa|A", "110710", DAY, units, left.pesos), stated] }));
      const put = (rows: SpAfpFundUnitRow[]) => upsertSpAfpFundUnits(rows, { dryRun: false });
      // A third manager of the fund, with prices of its own on every day but the ones given.
      const sigma = (without: string[]) => put(pricesOf("omega|A").filter((r) => !without.includes(r.day)).map((r) => ({ ...r, afp: "sigma", unit_value: r.unit_value + 200_000 })));
      const sigmaThatDay = (unit_value: number) => put([{ afp: "sigma", fund: "A", day: "2022-05-10", unit_value, provisional: false }]);
      const opens = () => expect(state()).toMatchObject({ transfers: [], openings: [{ cuotas: units }], open: [], waiting: 0 });
      const waits = () => expect(state()).toMatchObject({ transfers: [], openings: [], open: [{ direction: "in" }], waiting: 1 });
      // Zeta held units before the arrival and none since: it may be the source, unless the certificate names another.
      const zetaGone = () => {
        zetaHeld();
        emptyInto(inPesos(), "2022-06-01");
      };
      fresh(() => {
        zetaGone();
        sigma(["2022-05-10"]);
        kappaSaysOmega();
        // What is not on file could be the same price: no proof until it is.
        waits();
        sigmaThatDay(1);
        reportOpenPensionTransfers();
        opens();
        sigmaThatDay(stated.valor_cuota);
        reportOpenPensionTransfers();
        waits();
      });
      // Kappa itself had that price: the departure may be from an earlier stay there.
      fresh(() => {
        zetaGone();
        kappaSaysOmega();
        opens();
        put([{ afp: "kappa", fund: "A", day: "2022-05-10", unit_value: stated.valor_cuota, provisional: false }]);
        reportOpenPensionTransfers();
        waits();
      });
      fresh(() => {
        zetaGone();
        send(read("omega", { G1: 1 }, { G1: [row("omega|G1", "110101", "2022-04-11", 1)] }, "2022-04-22"));
        kappaSaysOmega();
        waits();
      });
    });

    it("from a manager with no account here, opens by itself once the older account is emptied, in every order", () => {
      const units = Math.round((left.pesos / priceOn("kappa|A", DAY)) * 100) / 100;
      const stated = row("omega|A", "120700", "2022-05-10", -Math.round((left.pesos / priceOn("omega|A", "2022-05-10")) * 100) / 100, left.pesos);
      const kappaSaysOmega = () => send(read("kappa", { A: units }, { A: [row("kappa|A", "110710", DAY, units, left.pesos), stated] }));
      const hasZeta = () => {
        const id = findAfpAccountId({ afp: "zeta", fund: "A" });
        return id !== null && cuotas(id) === 30;
      };
      const ends = orders([zetaHeld, zetaSays, kappaSaysOmega]).flatMap((list) =>
        [1, 2, 3].flatMap((at) => {
          let end: unknown = null;
          fresh(() => {
            const pesos = inPesos();
            for (const step of list.slice(0, at)) expect(step()).toMatchObject({ applied: true, problems: [] });
            if (!hasZeta()) return;
            if (at === 3) expect(state()).toMatchObject({ openings: [], waiting: 2 });
            emptyInto(pesos, soldShows);
            reportOpenPensionTransfers();
            for (const step of list.slice(at)) expect(step()).toMatchObject({ applied: true, problems: [] });
            end = { ...state(), cuotas: [cuotas(account("zeta", "A")), cuotas(account("kappa", "A"))] };
            for (const step of list) step();
            expect({ ...state(), cuotas: [cuotas(account("zeta", "A")), cuotas(account("kappa", "A"))] }).toEqual(end);
          });
          return end === null ? [] : [end];
        })
      );
      expect(ends.length).toBeGreaterThan(12);
      expect(ends[0]).toEqual({ transfers: [], openings: [{ account: "import:afp|afp=kappa|fund=A", day: arrivalShows, cuotas: units }], open: [], waiting: 0, cuotas: [0, units] });
      for (const end of ends) expect(end).toEqual(ends[0]);
      // Zeta bought more after the arrival and sold as much as it had: it is not emptied.
      fresh(() => {
        zetaHeld();
        kappaSaysOmega();
        expect(send(read("zeta", { A: 40 }, { A: [...atZeta, row("zeta|A", "110101", "2022-05-24", 10)] }))).toMatchObject({ applied: true, problems: [] });
        emptyInto(inPesos(), "2022-06-01");
        reportOpenPensionTransfers();
        expect([cuotas(account("zeta", "A")), state().openings, state().waiting]).toEqual([10, [], 1]);
      });
      // Zeta's units changed fund after the arrival: they are still counted, there.
      fresh(() => {
        const day = "2022-07-13";
        const pesos = Math.round(30 * priceOn("zeta|A", day));
        const bought = Math.round((pesos / priceOn("zeta|G1", day)) * 100) / 100;
        zetaHeld();
        kappaSaysOmega();
        expect(send(read("zeta", { G1: bought }, { A: [...atZeta, row("zeta|A", "120999", day, -30, pesos)], G1: [row("zeta|G1", "110999", day, bought, pesos)] }))).toMatchObject({ applied: true, problems: [] });
        expect(cuotas(account("zeta", "A"))).toBe(0);
        expect(state()).toMatchObject({ openings: [], open: [{ direction: "in" }], waiting: 1 });
        const g1 = account("zeta", "G1");
        const sold = { occurred_on: "2022-08-01", amount: Math.round(bought * priceOn("zeta|G1", "2022-08-01")), currency: "clp", units_delta: bought, counterpart_account_id: inPesos(), counterpart_role: "to" as const };
        expect(createMovementForAccount(g1, sold)).toMatchObject({ ok: true });
        reportOpenPensionTransfers();
        expect(state()).toMatchObject({ openings: [{ cuotas: units }], open: [], waiting: 0 });
      });
    });

    it("from a manager with no account here, is counted once after the entries its message asks for, however long the money was there", () => {
      const pesos = 400_000;
      const units = Math.round((pesos / priceOn("kappa|A", "2022-09-14")) * 100) / 100;
      const stated = row("omega|A", "120700", "2022-09-07", -Math.round((pesos / priceOn("omega|A", "2022-09-07")) * 100) / 100, pesos);
      const cameBack = row("kappa|A", "110710", "2022-09-14", units, pesos);
      const said = (id: number) => db.prepare(`SELECT body FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).pluck().get(`pension-transfer:${id}`);
      const through = (from: number, sold: number, soldFor: number, to: number) => {
        const omega = inPesos();
        const enter = (id: number, day: string, amount: number, n: number, role: "from" | "to") =>
          expect(createMovementForAccount(id, { occurred_on: day, amount, currency: "clp", units_delta: n, counterpart_account_id: omega, counterpart_role: role })).toMatchObject({ ok: true });
        enter(to, "2022-09-15", pesos, units, "from");
        // A read between the two opens nothing.
        reportOpenPensionTransfers();
        expect(state().openings).toEqual([]);
        enter(from, soldShows, soldFor, sold, "to");
        const held = () => accountMarkClpAtYmd(omega, "2022-11-18")?.value_clp;
        expect(held()).toBe(soldFor - pesos);
        expect(createMovementForAccount(omega, { occurred_on: "2022-09-15", amount: pesos - soldFor, currency: "clp", flow_kind: "other" })).toMatchObject({ ok: true });
        expect(held()).toBe(0);
        const others = openAppMessageKeys("").filter((k) => !k.startsWith("pension-transfer:"));
        reportOpenPensionTransfers();
        expect(openAppMessageKeys("")).toEqual(others);
      };
      fresh(() => {
        zetaSays();
        const kappaSays = () => send(read("kappa", { A: units }, { A: [cameBack, stated] }));
        kappaSays();
        const [zeta, kappa] = [account("zeta", "A"), account("kappa", "A")];
        expect([cuotas(zeta), cuotas(kappa)]).toEqual([30, 0]);
        expect(said(kappa)).toMatch(/from AFP OMEGA, which has no account here, .* still counts 30 cuotas .* is not counted/);
        through(zeta, 30, left.pesos, kappa);
        for (const again of [zetaSays, kappaSays]) expect(again()).toMatchObject({ applied: true, inserted: 0, problems: [] });
        expect([conditions(), cuotas(zeta), cuotas(kappa), state().openings]).toEqual([[], 0, units, []]);
      });
      // Gone a week: one transfer.
      fresh(() => {
        const got = Math.round((left.pesos / priceOn("kappa|A", "2022-05-18")) * 100) / 100;
        const soon = row("omega|A", "120700", "2022-05-16", -Math.round((left.pesos / priceOn("omega|A", "2022-05-16")) * 100) / 100, left.pesos);
        const kappaSays = () => send(read("kappa", { A: got }, { A: [row("kappa|A", "110710", "2022-05-18", got, left.pesos), soon] }));
        zetaSays();
        kappaSays();
        const [zeta, kappa] = [account("zeta", "A"), account("kappa", "A")];
        expect(said(kappa)).toMatch(/enter one transfer from it to this account, on 2022-05-19, /);
        expect(createMovementForAccount(zeta, { occurred_on: arrivalShows, amount: left.pesos, currency: "clp", units_delta: 30, counter_units_delta: got, counterpart_account_id: kappa, counterpart_role: "to" })).toMatchObject({ ok: true });
        for (const again of [zetaSays, kappaSays]) expect(again()).toMatchObject({ applied: true, inserted: 0, problems: [] });
        expect([conditions(), cuotas(zeta), cuotas(kappa), state().openings]).toEqual([[], 0, got, []]);
      });
      // Kappa's own first stay, on file before, whether or not the certificate states what left omega.
      for (const statement of [[stated], []]) {
        const [held, gone] = [row("kappa|A", "110101", "2022-02-11", 5), row("kappa|A", "120700", "2022-05-11", -5)];
        const kappaSays = () => send(read("kappa", { A: units }, { A: [held, gone, cameBack, ...statement] }));
        const back = () => {
          send(read("kappa", { A: 5 }, { A: [held] }, "2022-03-22"));
          expect(kappaSays()).toMatchObject({ applied: true, problems: [] });
          const kappa = account("kappa", "A");
          expect(cuotas(kappa)).toBe(5);
          expect(said(kappa)).toMatch(/still counts 5 cuotas .* is not counted.* To settle it: add a peso account/);
          return kappa;
        };
        fresh(() => {
          const kappa = back();
          through(kappa, 5, gone.pesos, kappa);
          expect(kappaSays()).toMatchObject({ applied: true, inserted: 0, problems: [] });
          expect([conditions(), cuotas(kappa)]).toEqual([[], units]);
        });
        // The first stay's money gone, and nothing entered for the arrival: it opens.
        fresh(() => {
          const kappa = back();
          expect(createMovementForAccount(kappa, { occurred_on: soldShows, amount: gone.pesos, currency: "clp", units_delta: 5, counterpart_account_id: inPesos(), counterpart_role: "to" })).toMatchObject({ ok: true });
          reportOpenPensionTransfers();
          expect([conditions(), cuotas(kappa), state().openings.length]).toEqual([[], units, 1]);
          expect(kappaSays()).toMatchObject({ applied: true, inserted: 0, problems: [] });
        });
      }
    });

    it("does not pair by equal pesos when its certificate states two arrivals and what left other funds", () => {
      fresh(() => {
        zetaSays();
        const inA = row("kappa|A", "110710", DAY, Math.round((left.pesos / priceOn("kappa|A", DAY)) * 100) / 100, left.pesos);
        const inG = row("kappa|G1", "110710", DAY, 1);
        const stated = row("omega|A", "120700", "2022-05-10", -Math.round((left.pesos / priceOn("omega|A", "2022-05-10")) * 100) / 100, left.pesos);
        send(read("kappa", { A: inA.cuotas, G1: inG.cuotas }, { A: [inA], G1: [inG, { ...stated, fund: "G1", valor_cuota: priceOn("zeta|G1", "2022-05-10") }] }));
        expect(outcome()).toEqual({ transfers: 0, waiting: 3 });
      });
    });

    describe("with another into the same account on the same day", () => {
      // Two funds at zeta, one at kappa: the certificate prints two arrivals at one price.
      const inG = [row("zeta|G1", "110101", "2022-03-11", 5)];
      const leftG = row("zeta|G1", "120700", "2022-05-11", -5);
      const zetaA = () => send(read("zeta", {}, { A: [...atZeta, left] }));
      const zetaBoth = () => send(read("zeta", {}, { A: [...atZeta, left], G1: [...inG, leftG] }));
      const got = (pesos: number) => row("kappa|A", "110710", DAY, Math.round((pesos / priceOn("kappa|A", DAY)) * 100) / 100, pesos);
      const [first, second] = [got(left.pesos), got(leftG.pesos)];
      const units = Math.round((first.cuotas + second.cuotas) * 100) / 100;
      const byPesos = () => send(read("kappa", { A: units }, { A: [first, second] }));
      const stated = () => send(read("kappa", { A: units }, { A: [first, second, left, ...atZeta], G1: [leftG, ...inG] }));

      it("each is its own opening balance, and its own transfer once the earlier manager's documents are read, in every order", () => {
        fresh(() => {
          expect(byPesos()).toMatchObject({ applied: true, inserted: 2, problems: [], funds: [{ value_check: { status: "match" } }] });
          expect(state()).toMatchObject({ openings: [{ cuotas: second.cuotas }, { cuotas: first.cuotas }], open: [], waiting: 0 });
        });
        for (const kappa of [byPesos, stated]) {
          const ends = endsOf([zetaBoth, kappa], () => expect(cuotas(account("kappa", "A"))).toBe(units));
          expect(ends[0]).toMatchObject({ openings: [], open: [], waiting: 0 });
          expect((ends[0] as { transfers: { cuotas: number; counter: number }[] }).transfers.map((t) => [t.cuotas, t.counter]).sort()).toEqual([[30, first.cuotas], [5, second.cuotas]]);
          for (const end of ends) expect(end).toEqual(ends[0]);
        }
      });

      it("the one with no departure waits, and the person is told of both when neither has one", () => {
        const one = endsOf([zetaA, byPesos]);
        expect(one[0]).toMatchObject({ transfers: [{ cuotas: 30 }], openings: [], open: [{ direction: "in", cuotas: second.cuotas }], waiting: 1 });
        for (const end of one) expect(end).toEqual(one[0]);
        fresh(() => {
          zetaHeld();
          byPesos();
          expect(open().map((o) => o.cuotas).sort()).toEqual([first.cuotas, second.cuotas].sort());
          const body = db.prepare(`SELECT body FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).pluck().get(`pension-transfer:${account("kappa", "A")}`);
          for (const s of [first, second]) expect(body).toContain(`${s.cuotas} cuotas ($${s.pesos}) reached`);
        });
      });

      it("alike in cuotas, fails the read by its day and writes nothing", () => {
        fresh(() => {
          const r = send(read("kappa", { A: 2 * first.cuotas }, { A: [first, first] }));
          expect(r).toMatchObject({ applied: false, inserted: 0 });
          expect(r.problems.join()).toMatch(new RegExp(`two rows of ${first.cuotas} cuotas that came from another manager on ${arrivalShows}`));
          expect(state()).toMatchObject({ openings: [], open: [] });
        });
      });
    });

    it("keeps its units and its value on every day after it, and nothing is counted twice", () => {
      fresh(() => {
        kappaStates();
        const kappa = account("kappa", "A");
        const after = () => VALUE_DAYS.filter((d) => d >= arrivalShows).map((d) => [afpCuotasCumulativeThroughDate(kappa, d), accountMarkClpAtYmd(kappa, d)?.value_clp]);
        const before = after();
        expect(before[0]![0]).toBe(arrivedCuotas);
        zetaHeld();
        zetaSays();
        expect(outcome()).toEqual({ transfers: 1, waiting: 0 });
        expect(after()).toEqual(before);
        expect(cuotas(account("zeta", "A"))).toBe(0);
      });
    });

    it("a read that fails leaves an opening of before the arrivals' table as it was", () => {
      fresh(() => {
        kappaSamePesos();
        const kappa = account("kappa", "A");
        const id = db.prepare(`SELECT movement_id FROM pension_arrival_openings`).pluck().get();
        db.prepare(`DELETE FROM pension_arrival_openings`).run();
        db.prepare(`INSERT INTO pension_opening_movements (account_id, movement_id) VALUES (?, ?)`).run(kappa, id);
        // The certificate says omega sent it, and states a balance its rows do not add up to.
        const units = cuotas(kappa);
        const stated = row("omega|A", "120700", "2022-05-10", -Math.round((left.pesos / priceOn("omega|A", "2022-05-10")) * 100) / 100, left.pesos);
        const says = (holds: number) => send(read("kappa", { A: holds }, { A: [row("kappa|A", "110710", DAY, units, left.pesos), stated] }));
        expect(says(units + 1)).toMatchObject({ applied: false, inserted: 0 });
        expect(db.prepare(`SELECT movement_id FROM pension_opening_movements WHERE account_id = ?`).pluck().get(kappa)).toBe(id);
        // Zeta's departure has the arrival's pesos: what the failed read stated is not on file to contradict it.
        zetaSays();
        expect(outcome()).toEqual({ transfers: 0, waiting: 1 });
        // On file it does: the arrival is not zeta's, and waits while zeta counts its units.
        expect(says(units)).toMatchObject({ applied: true, problems: [] });
        expect(outcome()).toEqual({ transfers: 0, waiting: 2 });
      });
    });

    it("is answered by the transfer a person entered, and gives up nothing filed on it without saying so", () => {
      const enter = () => {
        const entered = createMovementForAccount(account("kappa", "A"), {
          occurred_on: arrivalShows, amount: arrived.pesos, currency: "clp", units_delta: 30, counter_units_delta: arrivedCuotas, counterpart_account_id: account("zeta", "A"), counterpart_role: "from",
        });
        expect(entered).toMatchObject({ ok: true });
        reportOpenPensionTransfers();
      };
      const noteOpening = () => {
        const flow = db.prepare(`SELECT m.flow_id FROM movements m JOIN pension_arrival_openings o ON o.movement_id = m.id`).pluck().get();
        db.prepare(`INSERT INTO flow_notes (flow_id, account_id, notes) VALUES (?, ?, 'vitest note')`).run(flow, account("kappa", "A"));
        return flow;
      };
      const kappaAlone = arrival("kappa", DAY, arrived.pesos);
      fresh(() => {
        kappaAlone();
        const flow = noteOpening();
        zetaHeld();
        const kappa = account("kappa", "A");
        expect(conditions()).toEqual([`pension-transfer:${kappa}`]);
        expect(cuotas(kappa)).toBe(arrivedCuotas);
        enter();
        expect([conditions(), cuotas(kappa)]).toEqual([[`pension-transfer:${kappa}`], 2 * arrivedCuotas]);
        db.prepare(`DELETE FROM flow_notes WHERE flow_id = ?`).run(flow);
        reportOpenPensionTransfers();
        expect([conditions(), cuotas(kappa), cuotas(account("zeta", "A"))]).toEqual([[], arrivedCuotas, 0]);
      });
      // A departure that fits it alone makes the transfer of the same movement: the note stays.
      fresh(() => {
        kappaSamePesos();
        const flow = noteOpening();
        zetaSays();
        expect(outcome()).toEqual({ transfers: 1, waiting: 0 });
        expect(db.prepare(`SELECT to_account_id FROM movements WHERE flow_id = ?`).pluck().get(flow)).toBe(account("kappa", "A"));
      });
    });
  });

  it("what a certificate stated still proves the arrival when the old manager's units are read later", () => {
    for (const kappaFirst of [true, false]) {
      fresh(() => {
        send(read("zeta", { A: 10 }, { A: atZeta.slice(0, 1) }, "2022-03-22"));
        const steps = [() => send(kappaFull()), () => send(read("zeta", {}, { A: [...atZeta, left] }))];
        for (const step of kappaFirst ? steps : steps.reverse()) expect(step()).toMatchObject({ applied: true, problems: [] });
        expect(outcome(), `${kappaFirst}`).toEqual({ transfers: 1, waiting: 0 });
      });
    }
  });

  it("a certificate that states what left proves nothing of an arrival far in time or in pesos", () => {
    for (const late of [row("kappa|A", "110710", "2022-09-14", arrivedCuotas), row("kappa|A", "110710", "2022-05-18", 2 * arrivedCuotas)]) {
      fresh(() => {
        zetaHeld();
        send(zetaLast());
        send(read("kappa", { A: late.cuotas }, { A: [late, left, ...atZeta] }));
        expect(outcome()).toEqual({ transfers: 0, waiting: 2 });
      });
    }
  });

  it("two sides that waited are one transfer once a certificate states both", () => {
    fresh(() => {
      zetaHeld();
      arrival("kappa", "2022-05-18", arrived.pesos)();
      send(zetaLast());
      expect(outcome()).toEqual({ transfers: 0, waiting: 2 });
      expect(send(read("kappa", { A: arrivedCuotas + 2 }, { A: [atKappa, arrived, left, ...atZeta] }))).toMatchObject({ applied: true, problems: [] });
      expect(outcome()).toEqual({ transfers: 1, waiting: 0 });
    });
  });

  it("a transfer of the same units months away is not the side on file", () => {
    fresh(() => {
      zetaHeld();
      send(zetaLast());
      const zeta = account("zeta", "A");
      arrival("kappa", "2022-05-18", arrived.pesos)();
      const entered = createMovementForAccount(account("kappa", "A"), {
        occurred_on: "2022-10-19", amount: Math.round(arrivedCuotas * priceOn("kappa|A", "2022-10-18")), currency: "clp",
        units_delta: 30, counter_units_delta: arrivedCuotas, counterpart_account_id: zeta, counterpart_role: "from",
      });
      expect(entered).toMatchObject({ ok: true });
      reportOpenPensionTransfers();
      expect(conditions()).toHaveLength(2);
    });
  });

  it("with no proof of which account it came from waits for a person, and the transfer they enter settles it", () => {
    fresh(() => {
      // The account on file holds 31, not the 30 the certificate says left.
      send(read("zeta", { A: 31 }, { A: [...atZeta, row("zeta|A", "110101", "2022-04-20", 1)] }, "2022-04-26"));
      const zeta = account("zeta", "A");
      expect(send(kappaFull())).toMatchObject({ applied: true, inserted: 1, problems: [], funds: [{ value_check: { status: "waiting" } }] });
      const kappa = account("kappa", "A");
      expect(transfers()).toEqual([]);
      expect(cuotas(kappa)).toBe(2);
      expect(conditions()).toEqual([`pension-transfer:${kappa}`]);
      // What the account's form sends, as the message says it.
      const entered = createMovementForAccount(kappa, {
        occurred_on: arrivalShows, amount: arrived.pesos, currency: "clp", units_delta: 31, counter_units_delta: arrivedCuotas, counterpart_account_id: zeta, counterpart_role: "from",
      });
      expect(entered).toMatchObject({ ok: true, write: { flow_kind: "afp_fund_switch" } });
      expect(send(kappaFull())).toMatchObject({ applied: true, inserted: 0, problems: [], funds: [{ value_check: { status: "match" } }] });
      expect(conditions()).toEqual([]);
      expect(cuotas(kappa)).toBe(arrivedCuotas + 2);
    });
  });
});

describe("a first read of the whole life", () => {
  it("asks for everything while a fund has no ledger, and for the recent months after", () => {
    fresh(() => {
      const p = read("zeta", { A: 5 }, { A: [row("zeta|A", "110101", "2022-04-11", 5)] });
      const balance = () => applyPensionAccountBalance({ manager: "zeta", product: "mandatory", read_at: p.read_at, holdings: p.holdings, recent_movements: [] });
      expect(balance()).toMatchObject({ certificates_needed: true, funds: [{ fund: "A", account_id: null, history: "full" }] });
      send(p);
      expect(balance()).toMatchObject({ certificates_needed: false, funds: [{ fund: "A", history: "recent" }] });
    });
  });

  it("creates no account for a fund only an earlier manager's rows name", () => {
    for (const g1 of [[], [row("kappa|G1", "110101", "2021-06-10", 4), row("kappa|G1", "120700", "2022-05-11", -4)]]) {
      fresh(() => {
        const p = read("zeta", { A: 6 }, { A: [row("zeta|A", "110710", "2022-05-18", 5), row("zeta|A", "110101", "2022-06-10", 1)], G1: g1 });
        expect(send(p)).toMatchObject({ applied: true, inserted: 2, problems: [] });
        expect(findAfpAccountId({ afp: "zeta", fund: "G1" })).toBeNull();
        expect(conditions()).toEqual([]);
      });
    }
  });

  it("writes every row back to the first price, withdrawals included, and opens with what is older", () => {
    fresh(() => {
      const old: PensionMovement = { ...row("zeta|A", "110101", "2021-02-10", 7), period: "1995-03", valor_cuota: 123.45 };
      const p = read("zeta", { A: 22 }, {
        A: [row("zeta|A", "110101", "2022-04-11", 5), row("zeta|A", "122774", "2021-08-11", -3), row("zeta|A", "110101", "2021-06-10", 13), old],
      });
      expect(send(p)).toMatchObject({ applied: true, inserted: 4, problems: [], funds: [{ earlier_manager_rows: 1, opening: { occurred_on: "2021-06-10", cuotas: 7 } }] });
      expect((rowsOf(account("zeta", "A")) as { cuotas: number }[]).map((r) => r.cuotas)).toEqual([7, 13, -3, 5]);
    });
  });

  it("reads only the last stay of a member who left and came back", () => {
    fresh(() => {
      const p = read("zeta", { A: 9 }, {
        A: [
          row("zeta|A", "110101", "2022-07-11", 1),
          row("zeta|A", "110710", "2022-05-18", 8),
          row("kappa|A", "120700", "2022-05-11", -2),
          row("kappa|A", "110710", "2021-09-08", 2),
          row("zeta|A", "120700", "2021-09-01", -10),
          row("zeta|A", "110101", "2021-06-10", 10),
        ],
      });
      expect(send(p)).toMatchObject({ applied: true, inserted: 2, problems: [], funds: [{ earlier_manager_rows: 4 }] });
      expect(send(p)).toMatchObject({ applied: true, inserted: 0, problems: [] });
      expect(conditions()).toEqual([]);
    });
  });
});

/** Kept files sent again and again to a ledger that has rows (`fetch:afp-uno -- --whole-history`), as the route receives them. */
describe("a whole history against a ledger with its own rows", () => {
  const receive = (payload: PensionAccountCertificatesPayload, dryRun: boolean) => {
    const envelope = { schema_version: pensionAccountCertificatesKind.schema_version, feeder_id: "test", source: { channel: "web_session" as const, ref: "test:whole-history" }, dry_run: dryRun, payload };
    const r = receiveIngestDocument(pensionAccountCertificatesKind, envelope, (ctx) => INGEST_HANDLERS["pension_account.certificates"].apply({ ...ctx, prepared: [] }));
    return { status: r.status, details: r.details as PensionAccountCertificatesApplyDetails };
  };
  const everyRow = () => db.prepare(`SELECT * FROM movements ORDER BY id`).all();
  const states = (d: PensionAccountCertificatesApplyDetails) => d.funds.flatMap((f) => f.rows.map((r) => r.state)).sort();

  const atZeta = [row("zeta|A", "110101", "2022-03-11", 10), row("zeta|A", "110101", "2022-04-11", 20)];
  const left = row("zeta|A", "120700", "2022-05-11", -30);
  const arrived = row("kappa|A", "110710", "2022-05-18", 6.05);
  const atKappa = [row("kappa|A", "110101", "2022-06-10", 2), row("kappa|A", "110101", "2022-07-11", 3)];
  const whole = () => read("kappa", { A: 11.05 }, { A: [...atKappa, arrived, left, ...atZeta] });

  it("rebuilt by hand, the earlier manager's account and the transfer included, writes nothing, or the one row it lacks", () => {
    fresh(() => {
      send(read("zeta", { A: 30 }, { A: atZeta }, "2022-04-22"));
      const zeta = account("zeta", "A");
      send(read("kappa", { A: 11.05 }, { A: atKappa }));
      const kappa = account("kappa", "A");
      // By hand: the transfer in the place of the opening.
      deleteMovements([db.prepare(`SELECT movement_id FROM pension_opening_movements WHERE account_id = ?`).pluck().get(kappa) as number]);
      expect(
        createMovementForAccount(kappa, {
          occurred_on: "2022-05-19", amount: arrived.pesos, currency: "clp", units_delta: 30, counter_units_delta: 6.05, counterpart_account_id: zeta, counterpart_role: "from",
        })
      ).toMatchObject({ ok: true });
      const before = everyRow();
      const dry = receive(whole(), true).details;
      expect(dry).toMatchObject({ applied: true, inserted: 0, problems: [], price_days_added: [], accounts_created: [], funds: [{ opening: null }] });
      expect(states(dry)).toEqual(["present", "present", "present"]);

      rolledBack(() => {
        expect(receive(whole(), false).details).toEqual(dry);
        expect(everyRow()).toEqual(before);
      });

      const lost = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND units_delta = 3`).pluck().get(kappa) as number;
      deleteMovements([lost]);
      const without = everyRow();
      const told = receive(whole(), true).details;
      expect(told).toMatchObject({ applied: true, inserted: 1, problems: [] });
      expect(everyRow()).toEqual(without);
      const wrote = receive(whole(), false).details;
      expect(states(wrote)).toEqual(states(told));
      expect(wrote.inserted).toBe(1);
      expect(everyRow()).toHaveLength(without.length + 1);
      expect(everyRow()).toEqual(expect.arrayContaining(without));
      expect(applyPensionAccountBalance({ manager: "kappa", product: "mandatory", read_at: whole().read_at, holdings: whole().holdings, recent_movements: [] })).toMatchObject({ certificates_needed: false, problems: [] });
      expect(receive(whole(), false).status).toBe("duplicate");
    });
  });

  it("sent after a later read was applied, writes nothing and takes no newer row for a stranger", () => {
    fresh(() => {
      expect(send(whole())).toMatchObject({ applied: true, problems: [] });
      const later = read("kappa", { A: 15.05 }, { A: [...atKappa, row("kappa|A", "110101", "2022-12-05", 4)] }, "2022-12-20");
      expect(send(later)).toMatchObject({ applied: true, inserted: 1, problems: [] });
      const before = everyRow();
      const dry = receive(whole(), true).details;
      expect(dry).toMatchObject({ applied: true, inserted: 0, problems: [] });
      expect(receive(whole(), false).details).toEqual(dry);
      expect(everyRow()).toEqual(before);
      expect(send(later)).toMatchObject({ applied: true, inserted: 0, problems: [] });
    });
  });

  it("that lists older rows takes them out of the opening, and says which opening it replaces", () => {
    fresh(() => {
      const [old, recent] = [row("kappa|A", "110101", "2022-03-11", 4), row("kappa|A", "110101", "2022-07-11", 3)];
      send(read("kappa", { A: 10 }, { A: [recent] }));
      const kappa = account("kappa", "A");
      expect(send(read("kappa", { A: 10 }, { A: [recent] }, "2022-12-20"))).toMatchObject({ inserted: 0, problems: [] });
      const full = read("kappa", { A: 10 }, { A: [recent, old] });
      const dry = receive(full, true).details;
      expect(dry).toMatchObject({ applied: true, inserted: 2, problems: [], funds: [{ opening: { occurred_on: "2022-03-13", cuotas: 3 }, opening_replaced: { occurred_on: "2022-07-11", cuotas: 7 } }] });
      const real = receive(full, false).details;
      expect([real.inserted, real.funds[0]!.opening, real.funds[0]!.opening_replaced]).toEqual([dry.inserted, dry.funds[0]!.opening, dry.funds[0]!.opening_replaced]);
      expect((rowsOf(kappa) as { day: string; cuotas: number }[]).map((r) => [r.day, r.cuotas])).toEqual([["2022-03-13", 3], ["2022-03-14", 4], ["2022-07-12", 3]]);
    });
  });

  it("with a row whose price is not published yet is judged again once it is", () => {
    fresh(() => {
      const late = row("kappa|A", "110101", "2022-11-18", 2);
      const p = read("kappa", { A: 5 }, { A: [row("kappa|A", "110101", "2022-07-11", 3), late] });
      const prices = db.prepare(`SELECT afp, fund, day, unit_value FROM pension_fund_unit_official WHERE afp = 'kappa' AND fund = 'A' AND day >= '2022-11-18'`).all() as SpAfpFundUnitRow[];
      db.prepare(`DELETE FROM pension_fund_unit_official WHERE afp = 'kappa' AND fund = 'A' AND day >= '2022-11-18'`).run();
      expect(receive(p, false)).toMatchObject({ status: "applied", details: { applied: true, pending: 1 } });
      upsertSpAfpFundUnits(prices.map((r) => ({ ...r, provisional: false })), { dryRun: false });
      expect(receive(p, false)).toMatchObject({ status: "applied", details: { applied: true, pending: 0, problems: [] } });
      expect(cuotas(account("kappa", "A"))).toBe(5);
      expect(receive(p, false).status).toBe("duplicate");
    });
  });

  it("opened by a year's certificates is refused, changes no row, and is judged again once that is settled", () => {
    fresh(() => {
      send(read("kappa", { A: 11.05 }, { A: atKappa }));
      const kappa = account("kappa", "A");
      const before = everyRow();
      const dry = receive(whole(), true).details;
      expect(dry).toMatchObject({ applied: false, inserted: 0 });
      expect(dry.problems.length).toBeGreaterThan(0);
      for (let n = 0; n < 2; n++) {
        expect(receive(whole(), false)).toEqual({ status: "applied", details: dry });
        expect(everyRow()).toEqual(before);
      }
      // The nightly goes on as before.
      expect(applyPensionAccountBalance({ manager: "kappa", product: "mandatory", read_at: whole().read_at, holdings: whole().holdings, recent_movements: [] })).toMatchObject({ certificates_needed: false, problems: [] });
      expect(send(read("kappa", { A: 11.05 }, { A: atKappa }))).toMatchObject({ applied: true, inserted: 0, problems: [] });
      deleteMovements([db.prepare(`SELECT movement_id FROM pension_opening_movements WHERE account_id = ?`).pluck().get(kappa) as number]);
      expect(receive(whole(), false)).toMatchObject({ status: "applied", details: { applied: true, inserted: 1, problems: [] } });
      expect(cuotas(kappa)).toBe(11.05);
      expect(receive(whole(), false).status).toBe("duplicate");
    });
  });

  it("says the days of prices and the accounts that stay when its rows are refused", () => {
    fresh(() => {
      db.prepare(`DELETE FROM fund_unit_daily WHERE series_key = 'afp_kappa_cuota_a'`).run();
      const wrong = whole();
      wrong.contributions.rows.pop();
      wrong.contributions.rows.splice(0, 1);
      const dry = receive(wrong, true).details;
      expect(dry).toMatchObject({ applied: false, accounts_created: ["A"], price_days_added: [{ fund: "A", from: "2021-01-04" }] });
      expect(findAfpAccountId({ afp: "kappa", fund: "A" })).toBeNull();
      const real = receive(wrong, false).details;
      expect([real.accounts_created, real.price_days_added]).toEqual([dry.accounts_created, dry.price_days_added]);
      expect(db.prepare(`SELECT COUNT(*) FROM fund_unit_daily WHERE series_key = 'afp_kappa_cuota_a'`).pluck().get()).toBe(dry.price_days_added![0]!.days);
    });
  });
});
