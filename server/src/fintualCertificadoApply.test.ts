/**
 * A certificado sent by a run (`automatic`), beside the goals' mails and a read of the goals: what it
 * declares, joins and writes, and that the end does not depend on the order they come in. Every case runs in
 * a transaction that is rolled back; ids, names, prices and amounts are invented.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { addDaysIso, type BrokerGoalsPayload, type BrokerNotification, type FundAccountTransactionsApplyDetails, type FundAccountTransactionsPayload, type FundInvestment, type FundTransaction } from "nw-tracker-contracts";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { db } from "./db.js";
import { declareFintualGoal } from "./fintualGoalDeclare.js";
import { fintualGoalById } from "./fintualGoals.js";
import { fintualGoalUnitsFromMovements } from "./fintualGoalUnits.js";
import { movementArrival, movementArrivesAs } from "./flows/flowFirstSeen.js";
import { FINTUAL_PUBLIC_SERIES_URL } from "./fintualGoalDiscovery.js";
import { fintualGoalAccountsNamed } from "./fintualNamedGoals.js";
import { receiveIngestPrepared } from "./ingestHandlers.js";
import { answerStateBonus } from "./stateBonuses.js";
import { brokerNotification, fintualRetiroPaid } from "./test/brokerNotificationFixtures.js";

const TODAY = "2030-01-16";
const FIRST = "2029-10-01";
const CASA = { id: "990088201", name: "Vitest Casa Nueva" };
const RETIRO = { id: "990088202", name: "Vitest Jubilación APV-A" };
/** The name the first mails of {@link RETIRO} print. */
const OLD_NAME = "Vitest Futuro";

const DAYS: string[] = [];
for (let d = FIRST; d <= TODAY; d = addDaysIso(d, 1)) if (![0, 6].includes(new Date(`${d}T12:00:00Z`).getUTCDay())) DAYS.push(d);
/** The last day the certificado covers. */
const CLOSING = DAYS.at(-2)!;

const wave = (base: number, step: number) => new Map(DAYS.map((d, i) => [d, Math.round((base + step * i + (i % 3) * 1.7) * 10_000) / 10_000]));
const CASA_PRICES = wave(2000, 1.1);
const APV_PRICES = wave(1500, 0.9);
type Prices = ReadonlyMap<string, number>;
const OTHER_PRICES = wave(900, 0.3);
const HALF = Math.floor(DAYS.length / 10);

const serieRow = (id: number, fundId: number, fund: string, name: string, tax: string) => ({ id, managed_fund: { id: fundId, name: fund, country: 1 }, name, tax_treatment: { id: 9, name: tax, description: "" } });
const LIST = [serieRow(9101, 4, "risky norris", "a", "108"), serieRow(9102, 4, "risky norris", "apv", "APV"), serieRow(9103, 3, "moderate pitt", "a", "108"), serieRow(9104, 3, "moderate pitt", "apv", "APV")];
const PUBLISHED: Record<number, Prices> = { 9101: CASA_PRICES, 9102: APV_PRICES, 9103: OTHER_PRICES, 9104: OTHER_PRICES };

const asked: string[] = [];
function publish(prices: Record<number, Prices> = PUBLISHED): void {
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    asked.push(String(input));
    if (String(input) === FINTUAL_PUBLIC_SERIES_URL) return Response.json(LIST);
    const url = new URL(String(input));
    if (url.origin !== "https://inversiones.fintual.com") throw new Error(`unrouted ${String(input)}`);
    const serie = Number(url.searchParams.get("fund_serie"));
    const q = [...url.searchParams.values()].filter((v) => /^\d{4}-\d{2}-\d{2}$/.test(v)).sort();
    const rows = [...(prices[serie] ?? [])].filter(([d]) => d >= q[0]! && d <= q.at(-1)!);
    return Response.json(rows.map(([date, value], i) => ({ id: i + 1, managed_fund_serie: serie, date, value })));
  });
}

type Flow = { day: string; clp: number; units: number; medio?: string };
type Inv = { id: string; name: string; serie: string; regime: "a" | "b" | null; prices: Prices; flows: Flow[] };

const flow = (prices: Prices, day: string, clp: number, medio?: string): Flow => ({ day, clp, units: Math.round((clp / prices.get(day)!) * 10_000) / 10_000, ...(medio ? { medio } : {}) });

const casa = (o: Partial<Inv> = {}): Inv => ({
  ...CASA,
  serie: "A",
  regime: null,
  prices: CASA_PRICES,
  flows: [flow(CASA_PRICES, "2029-10-03", 700_123), flow(CASA_PRICES, "2029-10-05", 700_123), flow(CASA_PRICES, "2029-12-04", -300_321)],
  ...o,
});
const retiro = (o: Partial<Inv> = {}): Inv => ({
  ...RETIRO,
  serie: "APV",
  regime: "a",
  prices: APV_PRICES,
  // The first two under the old name; the bonus has no mail.
  flows: [flow(APV_PRICES, "2029-10-09", 400_456), flow(APV_PRICES, "2029-10-23", 410_789), flow(APV_PRICES, "2029-11-13", 61_234, "Deposito CL"), flow(APV_PRICES, "2029-12-11", 420_987)],
  ...o,
});

const held = (inv: Inv) => Math.round(inv.flows.reduce((s, f) => s + f.units, 0) * 10_000) / 10_000;

function certificado(invs: Inv[], o: Partial<FundAccountTransactionsPayload> = {}): FundAccountTransactionsPayload {
  const transactions = invs.flatMap((inv) =>
    inv.flows.map((f): FundTransaction => ({
      date: f.day,
      investment: { id: inv.id, name: inv.name },
      medio: f.medio ?? "Transferencia electronica",
      clp_in: Math.max(f.clp, 0),
      clp_out: Math.max(-f.clp, 0),
      units_in: Math.max(f.units, 0),
      units_out: Math.max(-f.units, 0),
      unit_value: inv.prices.get(f.day)!,
    }))
  );
  const investments = invs.map((inv): FundInvestment => ({
    id: inv.id,
    name: inv.name,
    apv_regime: inv.regime,
    holdings: [{ fund: "Fondo Sintético", serie: inv.serie }],
    last_day: CLOSING,
    units_balance: held(inv),
    unit_values: DAYS.filter((d) => d >= inv.flows[0]!.day && d <= CLOSING).map((d) => [d, inv.prices.get(d)!]),
  }));
  return { provider: "fintual", document: "vitest-certificado.csv", max_month: null, transactions, investments, automatic: true, ...o };
}

let refs = 0;
async function sendCertificado(payload: FundAccountTransactionsPayload): Promise<FundAccountTransactionsApplyDetails> {
  refs += 1;
  const r = await receiveIngestPrepared("fund_account.transactions", payload, { source: { channel: "manual", ref: `vitest-cert-${refs}`, fetched_at: `${TODAY}T23:00:00.000Z` } });
  return r.details as FundAccountTransactionsApplyDetails;
}

/** The mail of an inflow: executed the day before the certificado's settlement. */
function mail(f: Flow, goal: string, units: string | null = f.units.toFixed(4)): BrokerNotification {
  const day = addDaysIso(f.day, -1);
  return brokerNotification({
    kind: "goal_investment",
    subject: "Invertimos tu depósito",
    message_id: `<vitest-cert-${goal}-${f.day}@test>`,
    occurred_at: `${day}T22:30:00.000Z`,
    amount: f.clp,
    currency: "clp",
    funded_from: "deposit",
    allocations: [{ goal_name: goal, fund_name: "Fondo Sintético", serie: "A", apv_regime: null, amount: f.clp, units: units ?? "0" }],
    executed_on: day,
  });
}
const retiroMail = (f: Flow, goal: string, paidTo: "bank" | "broker_balance") =>
  fintualRetiroPaid({ goal, amount_clp: -f.clp, units: Math.abs(f.units).toFixed(4), at: `${addDaysIso(f.day, 1)}T15:00:00.000Z`, message_id: `<vitest-cert-out-${f.day}@test>`, paid_to: paidTo });

function goalsRead(goals: { inv: Inv; name?: string; type: string }[]): BrokerGoalsPayload {
  return {
    broker: "fintual",
    currency: "clp",
    read_at: `${TODAY}T23:00:00.000Z`,
    not_valued: [],
    goals: goals.map(({ inv, name, type }) => {
      const units = held(inv);
      const value = Math.round(units * inv.prices.get(TODAY)!);
      return {
        goal_id: inv.id,
        name: name ?? inv.name,
        goal_type: type,
        regime: inv.regime,
        listed_value: value,
        listed_by_itself: false,
        balance: { closure_ymd: TODAY, accrued_value: value, shares_value: value, funds: [{ ticker: "VITEST", shares: units, value }], pending: { deposits: 0, withdrawals_to_sell: 0, withdrawals_to_pay: 0 } },
      };
    }),
  };
}
async function sendGoals(payload: BrokerGoalsPayload): Promise<void> {
  refs += 1;
  await receiveIngestPrepared("broker.goals", payload, { source: { channel: "web_session", ref: `vitest-read-${refs}`, fetched_at: payload.read_at } });
}

const sendMails = (...notifications: BrokerNotification[]) => applyBrokerNotifications({ broker: "fintual", notifications });

/** Runs the case in a transaction of its own that is rolled back, with its own sync files. */
async function inTransaction<T>(fn: () => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-cert-"));
  vi.stubEnv("NW_TRACKER_SYNC_FILES_DIR", dir);
  publish();
  db.exec("BEGIN");
  try {
    return await fn();
  } finally {
    db.exec("ROLLBACK");
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const accountName = (id: number | null) => (id == null ? null : (db.prepare(`SELECT name FROM accounts WHERE id = ?`).get(id) as { name: string }).name);
function rowsOf(accountId: number) {
  const rows = db
    .prepare(
      `SELECT account_id, from_account_id, to_account_id, amount_minor, units_delta, flow_kind, occurred_on FROM movements
       WHERE ? IN (account_id, from_account_id, to_account_id) ORDER BY occurred_on, amount_minor`
    )
    .all(accountId) as { account_id: number | null; from_account_id: number | null; to_account_id: number | null; amount_minor: number; units_delta: number | null; flow_kind: string | null; occurred_on: string }[];
  return rows.map(({ account_id, from_account_id, to_account_id, ...r }) => ({ on: accountName(account_id), from: accountName(from_account_id), to: accountName(to_account_id), ...r }));
}
function goalAccount(id: string): number {
  return (db.prepare(`SELECT a.id FROM accounts a JOIN fintual_goals g ON g.import_key = a.import_key WHERE g.goal_id = ?`).get(id) as { id: number }).id;
}

/** Everything the three sources leave about the goals, without row ids. */
function stands() {
  const accounts = db.prepare(`SELECT id, name, import_key, fund_series_key, (SELECT slug FROM asset_groups WHERE id = asset_group_id) AS leaf FROM accounts WHERE name LIKE 'Vitest %' AND import_key LIKE 'import:fintual|%' ORDER BY import_key`).all() as { id: number; name: string }[];
  return {
    goals: db.prepare(`SELECT goal_id, name, category_slug, apv_leaf_slug, name_words, public_serie, fund_name, rn_proxy, apv FROM fintual_goals WHERE goal_id LIKE '9900882%' ORDER BY goal_id`).all(),
    names: db.prepare(`SELECT name_key, goal_id FROM fintual_goal_names WHERE goal_id LIKE '9900882%' ORDER BY goal_id, name_key`).all(),
    accounts: accounts.map(({ id: _id, ...a }) => a),
    movements: accounts.map((a) => [a.name, rowsOf(a.id)]),
    prices: db.prepare(`SELECT series_key, day, unit_value FROM fund_unit_daily WHERE series_key LIKE 'fintual_goal_9900882%' ORDER BY series_key, day`).all(),
    open: conditions(),
  };
}
const conditions = () =>
  (db.prepare(`SELECT condition_key FROM app_messages WHERE resolved_at IS NULL AND (condition_key LIKE 'fintual-goal-name:vitest%' OR condition_key LIKE 'fintual-certificado:%') ORDER BY condition_key`).all() as { condition_key: string }[]).map((r) => r.condition_key);

const conditionText = (key: string) => (db.prepare(`SELECT body FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).get(key) as { body: string } | undefined)?.body;

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${TODAY}T23:00:00.000Z`));
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("an install with no goal", () => {
  it("declares each investment on the serie its printed prices prove, with its whole ledger and every day's price", async () => {
    await inTransaction(async () => {
      const d = await sendCertificado(certificado([casa(), retiro()]));
      expect(d.notes).toHaveLength(2);
      expect(d.skipped).toBeUndefined();
      expect(fintualGoalById(CASA.id)).toMatchObject({ name: CASA.name, publicSerie: 9101, apv: false, rnProxy: true, categorySlug: "fintual_risky_norris" });
      expect(fintualGoalById(RETIRO.id)).toMatchObject({ name: RETIRO.name, publicSerie: 9102, apv: true, categorySlug: "apv_a" });
      expect(rowsOf(goalAccount(CASA.id)).map((r) => [r.occurred_on, r.amount_minor, r.units_delta])).toEqual(casa().flows.map((f) => [f.day, f.clp, f.units]));
      expect(rowsOf(goalAccount(RETIRO.id)).map((r) => r.flow_kind)).toEqual([null, null, "state_bonus", null]);
      const prices = db.prepare(`SELECT day, unit_value FROM fund_unit_daily WHERE series_key = ? ORDER BY day`).all(`fintual_goal_${CASA.id}`) as { day: string; unit_value: number }[];
      expect(prices.map((p) => [p.day, p.unit_value])).toEqual([...CASA_PRICES].filter(([day]) => day >= addDaysIso(casa().flows[0]!.day, -10)));
      expect(conditions()).toEqual([]);
    });
  });

  it("keeps a deposit the person called the State's bonus, sent again and when its mail takes its row's place", async () => {
    await inTransaction(async () => {
      const plain = flow(APV_PRICES, "2029-11-13", 61_234);
      const inv = retiro({ flows: [...retiro().flows.slice(0, 2), plain, ...retiro().flows.slice(3)] });
      await sendCertificado(certificado([inv]));
      const goal = goalAccount(RETIRO.id);
      const deposits = () => rowsOf(goal).filter((r) => r.amount_minor === plain.clp).map((r) => r.flow_kind);
      expect(deposits()).toEqual([null]);
      const { id } = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND amount_minor = ?`).get(goal, plain.clp) as { id: number };
      answerStateBonus(goal, id, true);
      const d = await sendCertificado(certificado([inv]));
      expect(d).toMatchObject({ matched: 4, missing: [], db_only: [] });
      expect(deposits()).toEqual(["state_bonus"]);
      sendMails(mail(plain, RETIRO.name));
      await sendCertificado(certificado([inv]));
      expect(deposits()).toEqual(["state_bonus"]);
    });
  });

  it("declares a goal that is empty today", async () => {
    await inTransaction(async () => {
      const sold = casa();
      sold.flows = [sold.flows[0]!, { day: "2029-11-20", clp: -720_001, units: -sold.flows[0]!.units }];
      await sendCertificado(certificado([sold]));
      expect(rowsOf(goalAccount(CASA.id))).toHaveLength(2);
    });
  });

  it("changes nothing when it is sent again, and asks Fintual for nothing more", async () => {
    await inTransaction(async () => {
      await sendCertificado(certificado([casa(), retiro()]));
      const before = stands();
      asked.length = 0;
      const d = await sendCertificado(certificado([casa(), retiro()]));
      expect(asked).toEqual([]);
      expect(d).toMatchObject({ matched: 7, missing: [], db_only: [] });
      expect(stands()).toEqual(before);
    });
  });

  const unproven = async (inv: Inv, prices: Record<number, Prices>, why: RegExp) =>
    inTransaction(async () => {
      publish(prices);
      const d = await sendCertificado(certificado([inv]));
      expect(fintualGoalById(inv.id)).toBeNull();
      expect(d.skipped).toEqual([{ investment_id: inv.id, name: inv.name, transactions: inv.flows.length, why: expect.stringMatching(why) }]);
      expect(conditions()).toEqual([`fintual-certificado:${inv.id}`]);
      // Declared by a person, its rows are imported by the next run, which ends the notice.
      declareFintualGoal({ goalId: inv.id, name: inv.name, fundName: "Fondo", publicSerie: 9101, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: false });
      publish();
      await sendCertificado(certificado([casa({ id: inv.id, name: inv.name, regime: null })]));
      expect(rowsOf(goalAccount(inv.id))).toHaveLength(casa().flows.length);
      expect(conditions()).toEqual([]);
    });

  it("proves nothing by two series that never differ", () => unproven(casa(), { ...PUBLISHED, 9103: CASA_PRICES }, /2 public series/));
  it("proves nothing by a price nobody publishes", () => unproven(casa(), { ...PUBLISHED, 9101: OTHER_PRICES }, /no public serie|several|on every day/));
  it("is not kept from proving a goal by another fund's serie that started in its last days", async () => {
    const inv = casa();
    await inTransaction(async () => {
      publish({ ...PUBLISHED, 9103: new Map([...OTHER_PRICES].slice(-2)), 9104: new Map([...OTHER_PRICES].slice(0, -20)) });
      await sendCertificado(certificado([inv]));
      expect(fintualGoalById(inv.id)?.publicSerie).toBe(9101);
    });
  });
  it("does not take a serie while another that agrees with it lacks days", () =>
    unproven(casa(), { ...PUBLISHED, 9101: new Map([...CASA_PRICES].slice(0, -8)), 9103: CASA_PRICES }, /publishes no price of it/));
  it("never takes a régimen its name does not state", () => unproven(retiro({ regime: null }), PUBLISHED, /which régimen|no public serie/));
  it("never takes an ordinary serie for a goal named APV", () => unproven(retiro({ prices: CASA_PRICES }), PUBLISHED, /is no APV serie/));

  it("never takes another fund's serie for the one it prints, when Fintual gives no price of the printed one", () => {
    const inv = casa();
    return inTransaction(async () => {
      publish({ ...PUBLISHED, 9101: new Map(), 9103: CASA_PRICES });
      const sent = certificado([inv]);
      sent.investments![0]!.holdings = [{ fund: "Risky Norris", serie: "A" }];
      const d = await sendCertificado(sent);
      expect(fintualGoalById(inv.id)).toBeNull();
      expect(d.skipped).toEqual([expect.objectContaining({ why: expect.stringMatching(/it prints the fund Risky Norris/) })]);
    });
  });

  it("does not declare a goal from a certificado that starts after its first movement, and asks for a whole one", async () => {
    await inTransaction(async () => {
      const inv = casa();
      const sent = certificado([inv]);
      sent.transactions = sent.transactions.slice(1);
      sent.investments![0]!.unit_values = sent.investments![0]!.unit_values.filter(([d]) => d > inv.flows[0]!.day);
      await sendCertificado(sent);
      expect(fintualGoalById(inv.id)).toBeNull();
      expect(conditionText(`fintual-certificado:${inv.id}`)).toMatch(/Ask Fintual for one of the whole period/);
      await sendCertificado(certificado([inv]));
      expect(rowsOf(goalAccount(inv.id))).toHaveLength(3);
      expect(conditions()).toEqual([]);
    });
  });

  it("tells two series apart that only differ on the first days", async () => {
    await inTransaction(async () => {
      const twin = new Map([...CASA_PRICES].map(([d, v], i) => [d, i < HALF ? v * 1.01 : v]));
      publish({ ...PUBLISHED, 9103: twin });
      await sendCertificado(certificado([casa()]));
      expect(fintualGoalById(CASA.id)).toMatchObject({ publicSerie: 9101 });
    });
  });

  it("takes a day Fintual never published for no proof either way, but not a serie that starts after the goal", async () => {
    const days = [...CASA_PRICES.keys()];
    await inTransaction(async () => {
      publish({ ...PUBLISHED, 9101: new Map([...CASA_PRICES].filter(([d]) => d !== days[HALF])) });
      await sendCertificado(certificado([casa()]));
      expect(fintualGoalById(CASA.id)).toMatchObject({ publicSerie: 9101 });
    });
    await unproven(casa(), { ...PUBLISHED, 9101: new Map([...CASA_PRICES].slice(HALF)) }, /every day/);
  });

  it("proves nothing by a serie that published nothing for weeks of the goal's days", () => {
    const days = [...CASA_PRICES.keys()];
    return unproven(casa(), { ...PUBLISHED, 9101: new Map([...CASA_PRICES].filter(([d]) => d < days[3]! || d > days[20]!)) }, /publishes no price of it/);
  });

  it("says it could not ask when Fintual does not answer, with no standing notice, and declares on the next run", async () => {
    await inTransaction(async () => {
      vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
      const d = await sendCertificado(certificado([casa()]));
      expect(d.skipped).toEqual([expect.objectContaining({ why: expect.stringMatching(/could not be looked up/) })]);
      expect(conditions()).toEqual([]);
      publish();
      await sendCertificado(certificado([casa()]));
      expect(rowsOf(goalAccount(CASA.id))).toHaveLength(3);
    });
  });
});

describe("a declared goal the certificado prices as another serie", () => {
  it.each([
    ["its fund was changed", (sent: FundAccountTransactionsPayload) => sent.investments![0]!.holdings.push({ fund: "Moderate Pitt", serie: "A" }), /it held .* and Moderate Pitt A/],
    ["it was declared on the wrong one", (sent: FundAccountTransactionsPayload) => (sent.investments![0]!.unit_values = sent.investments![0]!.unit_values.map(([d]) => [d, OTHER_PRICES.get(d)!])), /valor cuota it prints/],
  ])("%s: nothing is written at prices that are not its own, and it is said", async (_what, change, why) => {
    await inTransaction(async () => {
      const inv = casa();
      await sendCertificado(certificado([{ ...inv, flows: inv.flows.slice(0, 2) }]));
      const before = stands();
      const sent = certificado([inv]);
      change(sent);
      const d = await sendCertificado(sent);
      expect(d.missing).toEqual([]);
      expect(stands().movements).toEqual(before.movements);
      expect(stands().prices).toEqual(before.prices);
      expect(conditionText(`fintual-certificado:${CASA.id}`)).toMatch(why);
      await sendCertificado(certificado([inv]));
      expect(rowsOf(goalAccount(CASA.id))).toHaveLength(3);
      expect(conditions()).toEqual([]);
    });
  });
});

describe("beside the goal's mails", () => {
  it("fills the cuotas a movement lacks, leaves its day, and reports the ones that differ without writing", async () => {
    await inTransaction(async () => {
      const inv = casa();
      declareFintualGoal({ goalId: CASA.id, name: CASA.name, fundName: "Risky Norris", publicSerie: 9101, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: true });
      const account = goalAccount(CASA.id);
      const put = db.prepare(`INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, occurred_on, note, units_delta) VALUES (?, ?, ?, 'clp', ?, 'vitest cert', ?)`);
      put.run(checkingAccountId(), account, inv.flows[0]!.clp, "2029-10-02", null);
      await sendCertificado(certificado([inv]));
      expect(rowsOf(account)[0]).toMatchObject({ occurred_on: "2029-10-02", units_delta: inv.flows[0]!.units, to: CASA.name });
      expect(rowsOf(account)).toHaveLength(3);

      const other = { ...inv, flows: inv.flows.map((f, i) => (i === 0 ? { ...f, units: f.units + 1 } : f)) };
      const before = stands();
      const d = await sendCertificado(certificado([other]));
      expect(d.differs).toEqual([expect.objectContaining({ date: "2029-10-03", units_on_file: inv.flows[0]!.units })]);
      expect(d.filled).toBeUndefined();
      expect(conditions()).toEqual([`fintual-certificado:${CASA.id}`]);
      expect({ ...stands(), open: [] }).toEqual({ ...before, open: [] });
    });
  });

  it("brings the prices from before the first mail's day, which the certificado prints as settled later", async () => {
    const first = () => (db.prepare(`SELECT MIN(day) AS day FROM fund_unit_daily WHERE series_key = ?`).get(`fintual_goal_${CASA.id}`) as { day: string }).day;
    const inv = casa();
    const deposits = async () => sendMails(mail(inv.flows[0]!, CASA.name), mail(inv.flows[1]!, CASA.name));
    for (const order of [[deposits, () => sendCertificado(certificado([inv]))], [() => sendCertificado(certificado([inv])), deposits]]) {
      await inTransaction(async () => {
        for (const send of order) await send();
        const opened = rowsOf(goalAccount(CASA.id))[0]!.occurred_on;
        expect(opened < inv.flows[0]!.day).toBe(true);
        expect(first() <= opened).toBe(true);
      });
    }
  });

  it("keeps a kind the row has", async () => {
    await inTransaction(async () => {
      await sendCertificado(certificado([retiro()]));
      db.prepare(`UPDATE movements SET flow_kind = 'fund_switch' WHERE account_id = ? AND occurred_on = '2029-11-13'`).run(goalAccount(RETIRO.id));
      await sendCertificado(certificado([retiro()]));
      expect(rowsOf(goalAccount(RETIRO.id))[2]!.flow_kind).toBe("fund_switch");
    });
  });

  it("does not declare a goal whose mails state a movement it does not have, for no value can stand on that ledger", async () => {
    await inTransaction(async () => {
      sendMails(mail(flow(CASA_PRICES, "2029-11-20", 55_555), CASA.name));
      const before = stands();
      const d = await sendCertificado(certificado([casa(), retiro()]));
      expect(fintualGoalById(CASA.id)).toBeNull();
      expect(fintualGoalById(RETIRO.id)).not.toBeNull();
      expect(d.skipped).toEqual([expect.objectContaining({ investment_id: CASA.id, why: expect.stringMatching(/1 movement\(s\) on file/) })]);
      expect(conditions()).toEqual([`fintual-certificado:${CASA.id}`]);
      expect(stands().movements[0]).toEqual(before.movements[0]);
    });
  });

  /** A withdrawal the bank received in two credits, each its own row with its part of the cuotas. */
  const splitOut = async (order: ("mail" | "certificado")[]) =>
    inTransaction(async () => {
      const inv = casa();
      const out = inv.flows[2]!;
      const paid = addDaysIso(out.day, 1);
      const number = "9900990088";
      db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ? AND currency = 'clp'`).run(checkingAccountId());
      db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(checkingAccountId(), number);
      for (const clp of [200_000, 100_321]) db.prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, ?, 'clp', ?, 'vitest cert')`).run(checkingAccountId(), clp, paid);
      const send = { mail: async () => sendMails(mail(inv.flows[0]!, CASA.name), mail(inv.flows[1]!, CASA.name), { ...retiroMail(out, CASA.name, "bank"), destination_account: number }), certificado: () => sendCertificado(certificado([inv])) };
      for (const s of order) await send[s]();
      return stands();
    });

  it("knows a withdrawal paid in parts by their pesos and cuotas together, in either order", async () => {
    const mailFirst = await splitOut(["mail", "certificado"]);
    expect(mailFirst.open).toEqual([]);
    expect(mailFirst.goals).toHaveLength(1);
    // The two payments left Fintual's balance: the goal sold once, on the day the certificado prints.
    expect(mailFirst.movements[0]![1]).toHaveLength(3);
    expect(await splitOut(["certificado", "mail"])).toEqual(mailFirst);
    expect(await splitOut(["mail", "certificado", "mail", "certificado"])).toEqual(mailFirst);
  });

  it("asks whose the money is when no investment has it all", async () => {
    await inTransaction(async () => {
      const inv = retiro();
      sendMails(mail(inv.flows[0]!, OLD_NAME), mail(flow(APV_PRICES, "2029-11-20", 55_555), OLD_NAME));
      await sendCertificado(certificado([inv]));
      expect(fintualGoalById(RETIRO.id)).toBeNull();
      expect(fintualGoalAccountsNamed(OLD_NAME)).toHaveLength(1);
      expect(conditions()).toEqual([`fintual-goal-name:${OLD_NAME.toLowerCase()}`]);
    });
  });
});

describe("a ledger a person kept before the goals were declared from documents", () => {
  it("is never written by a run: what it lacks is said", async () => {
    await inTransaction(async () => {
      const key = "import:fintual|cert|key=vitest_run";
      declareFintualGoal({ goalId: CASA.id, name: CASA.name, fundName: "Risky Norris", publicSerie: 9101, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: true });
      const account = goalAccount(CASA.id);
      db.prepare(`UPDATE accounts SET import_key = NULL WHERE id = ?`).run(account);
      db.prepare(`UPDATE fintual_goals SET import_key = ? WHERE goal_id = ?`).run(key, CASA.id);
      db.prepare(`UPDATE accounts SET import_key = ? WHERE id = ?`).run(key, account);
      db.prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, ?, 'clp', '2029-10-03', 'vitest cert')`).run(account, casa().flows[0]!.clp);
      const before = stands();
      asked.length = 0;
      const d = await sendCertificado(certificado([casa()]));
      expect(asked).toEqual([]);
      expect(d.missing).toEqual([]);
      expect(d.notes).toEqual([expect.stringMatching(/2 of its movements are not on file/)]);
      expect(stands()).toEqual(before);
    });
  });

  it("learns the name the certificado prints for the goal's own id, so its mails need no answer", async () => {
    await inTransaction(async () => {
      declareFintualGoal({ goalId: CASA.id, name: "Vitest otro nombre", fundName: "Risky Norris", publicSerie: 9101, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: true });
      const key = "import:fintual|cert|key=vitest_run";
      const account = goalAccount(CASA.id);
      db.prepare(`UPDATE accounts SET import_key = NULL WHERE id = ?`).run(account);
      db.prepare(`UPDATE fintual_goals SET import_key = ? WHERE goal_id = ?`).run(key, CASA.id);
      db.prepare(`UPDATE accounts SET import_key = ? WHERE id = ?`).run(key, account);
      await sendCertificado(certificado([casa()]));
      expect(db.prepare(`SELECT name, source FROM fintual_goal_names WHERE goal_id = ?`).all(CASA.id)).toContainEqual({ name: CASA.name, source: "certificado" });
    });
  });
});

describe("a goal the signed-in read lists while its ledger lacks movements", () => {
  /** The earlier polls' figures: with the read's own day, enough to prove the serie. */
  const sight = (inv: Inv) => {
    const put = db.prepare(`INSERT INTO fintual_goal_sightings (goal_id, closure_ymd, unit_value, valuation_clp) VALUES (?, ?, ?, 5000000)`);
    for (const day of DAYS.slice(-7, -1)) put.run(inv.id, day, inv.prices.get(day));
  };
  const c = casa();
  const read = () => sendGoals(goalsRead([{ inv: c, type: "inbox" }]));

  it("is not declared over a ledger that sells more than it bought: the read stands, and the certificado declares it whole", async () => {
    await inTransaction(async () => {
      sendMails(retiroMail(c.flows[2]!, CASA.name, "broker_balance"));
      sight(c);
      await read();
      expect(fintualGoalById(CASA.id)).toBeNull();
      expect(fintualGoalUnitsFromMovements(fintualGoalAccountsNamed(CASA.name)[0]!)).toBeNull();
      await sendCertificado(certificado([c]));
      await read();
      expect(fintualGoalUnitsFromMovements(goalAccount(CASA.id))).toBe(held(c));
    });
  });

  it("declared, does not take a mail's withdrawal of more than its ledger holds, which waits for a person", async () => {
    await inTransaction(async () => {
      sendMails(mail(c.flows[0]!, CASA.name));
      sight(c);
      await read();
      expect(fintualGoalById(CASA.id)).not.toBeNull();
      const out = retiroMail({ day: "2029-12-04", clp: -1_500_000, units: -(c.flows[0]!.units + 5) }, CASA.name, "broker_balance");
      const planned = sendMails(out).planned;
      expect(planned).toEqual([expect.objectContaining({ state: "manual", detail: expect.stringMatching(/fewer cuotas/) })]);
      expect(fintualGoalUnitsFromMovements(goalAccount(CASA.id))).toBe(c.flows[0]!.units);
      // One the ledger holds is booked, and the certificado's end is the same.
      sendMails(mail(c.flows[0]!, CASA.name), mail(c.flows[1]!, CASA.name), retiroMail(c.flows[2]!, CASA.name, "broker_balance"));
      expect(rowsOf(goalAccount(CASA.id))).toHaveLength(3);
    });
  });
});

describe("whatever order they come in", () => {
  const c = casa();
  const r = retiro();
  const mails = [mail(c.flows[0]!, CASA.name), mail(c.flows[1]!, CASA.name), retiroMail(c.flows[2]!, CASA.name, "bank"), mail(r.flows[0]!, OLD_NAME), mail(r.flows[1]!, OLD_NAME), mail(r.flows[3]!, RETIRO.name)];
  const sources: Record<string, () => Promise<unknown>> = {
    mails: async () => sendMails(...mails),
    oldMails: async () => sendMails(...mails.slice(0, 4)),
    newMails: async () => sendMails(...mails.slice(4)),
    certificado: () => sendCertificado(certificado([c, r])),
    goals: () => sendGoals(goalsRead([{ inv: c, name: "Vitest Casa Renombrada", type: "inbox" }, { inv: r, type: "apv" }])),
  };
  const permute = (xs: string[]): string[][] => (xs.length < 2 ? [xs] : xs.flatMap((x, i) => permute([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
  /** The mails are staged: every run sends them again, and the certificado and the goals are read again. */
  const settle = async () => {
    for (const s of ["mails", "certificado", "goals"]) await sources[s]!();
  };
  const reached = (order: string[]) =>
    inTransaction(async () => {
      for (const s of order) await sources[s]!();
      const first = stands();
      await settle();
      const second = stands();
      await settle();
      expect(stands(), `third pass of ${order.join(", ")}`).toEqual(second);
      return { first, second };
    });

  it("the three leave the same goals, movements, names and prices, and nothing open", async () => {
    const orders = [...permute(["mails", "certificado", "goals"]), ...permute(["oldMails", "newMails", "certificado", "goals"])];
    const want = (await reached(["mails", "certificado", "goals"])).first;
    expect(want.open).toEqual([]);
    expect(want.goals).toHaveLength(2);
    expect(want.goals[0]).toMatchObject({ name: "Vitest Casa Renombrada", category_slug: "fondo_reserva" });
    expect(want.accounts).toEqual([expect.objectContaining({ name: "Vitest Casa Renombrada" }), expect.objectContaining({ name: RETIRO.name })]);
    for (const order of orders) {
      const { first, second } = await reached(order);
      expect(second, order.join(", ")).toEqual(want);
      // The goals read last leaves nothing for a second pass once the mails are in.
      if (order.at(-1) === "goals" && order.at(-2) === "certificado") expect(first, order.join(", ")).toEqual(want);
    }
  });

  it.each([
    ["an inflow", mail(flow(CASA_PRICES, "2029-11-20", 55_555), CASA.name)],
    ["a withdrawal of more than it holds", retiroMail(flow(CASA_PRICES, "2029-11-20", -9_555_555), CASA.name, "broker_balance")],
  ])("%s the certificado lacks is never booked on a goal it declared, whichever comes first", async (_what, stray) => {
    const good = mails.slice(0, 2);
    const run = (order: (() => Promise<unknown>)[]) =>
      inTransaction(async () => {
        for (const send of order) await send();
        return stands();
      });
    const cert = () => sendCertificado(certificado([c]));
    const strayIn = async (order: (() => Promise<unknown>)[]) => {
      const s = await run(order);
      expect(s.movements[0]![1]).toHaveLength(3);
      expect(s.goals).toHaveLength(1);
      return s;
    };
    const direct = await strayIn([cert, async () => sendMails(stray)]);
    expect(await strayIn([cert, async () => sendMails(stray), cert])).toEqual(direct);
    const late = await strayIn([cert, async () => sendMails(...good), async () => sendMails(stray)]);
    expect(await strayIn([cert, async () => sendMails(...good, mails[2]!), async () => sendMails(stray), cert])).toEqual(late);
  });

  it("a mail that only announced a deposit does not keep the certificado's row from the investment's mail", async () => {
    const told = brokerNotification({ kind: "deposit_announced", subject: "Tu depósito se asignó", occurred_at: "2029-10-02T15:00:00.000Z", message_id: "<vitest-cert-told@test>", amount: c.flows[0]!.clp, currency: "clp", goal_name: CASA.name });
    const run = (...order: (() => Promise<unknown>)[]) =>
      inTransaction(async () => {
        for (const send of order) await send();
        return stands();
      });
    const cert = () => sendCertificado(certificado([c]));
    const want = await run(async () => sendMails(told, mails[0]!), cert);
    expect(want.movements[0]![1]).toHaveLength(3);
    expect(await run(cert, async () => sendMails(told), async () => sendMails(told, mails[0]!))).toEqual(want);
  });

  it("two deposits of the same day, pesos and cuotas are two rows, whichever comes first and however often", async () => {
    const twin = flow(CASA_PRICES, "2029-10-03", 700_123);
    const inv = casa({ flows: [twin, twin, c.flows[2]!] });
    const twins = ["one", "two"].map((n) => ({ ...mail(twin, CASA.name), message_id: `<vitest-cert-twin-${n}@test>` }));
    const run = (...order: (() => Promise<unknown>)[]) =>
      inTransaction(async () => {
        for (const send of order) await send();
        return stands();
      });
    const cert = () => sendCertificado(certificado([inv]));
    const both = async () => sendMails(...twins);
    const want = await run(both, cert);
    expect(want.movements[0]![1]).toHaveLength(3);
    expect(want.open).toEqual([]);
    for (const order of [[cert, both], [cert, both, cert, both], [cert, async () => sendMails(twins[0]!), cert, both], [async () => sendMails(twins[1]!), cert, both, cert]]) {
      expect(await run(...order)).toEqual(want);
    }
  });

  it("the row a mail puts in the certificado's place is no new movement: it arrived when that one did", async () => {
    await inTransaction(async () => {
      await sendCertificado(certificado([c]));
      const [first] = db.prepare(`SELECT id FROM movements WHERE account_id = ? ORDER BY occurred_on`).all(goalAccount(CASA.id)) as { id: number }[];
      movementArrivesAs(first!.id, { kind: "stamped", stamp: { on: "2029-12-20", at: "2029-12-20T12:00:00.000Z", seq: 1 } });
      const known = movementArrival(first!.id);
      sendMails(mail(c.flows[0]!, CASA.name));
      const [now] = db.prepare(`SELECT id FROM movements WHERE ? IN (account_id, to_account_id) ORDER BY occurred_on`).all(goalAccount(CASA.id)) as { id: number }[];
      expect(now!.id).not.toBe(first!.id);
      expect(movementArrival(now!.id)).toEqual(known);
    });
  });

  it("a withdrawal kept in Fintual's peso balance ends the same before and after the certificado", async () => {
    const out = retiroMail(c.flows[2]!, CASA.name, "broker_balance");
    const run = (order: (() => Promise<unknown>)[]) =>
      inTransaction(async () => {
        for (const send of order) await send();
        return stands();
      });
    const mailFirst = await run([async () => sendMails(...mails.slice(0, 2), out), sources.certificado!]);
    expect(mailFirst.movements[0]![1]).toContainEqual(expect.objectContaining({ from: CASA.name, to: expect.any(String), amount_minor: 300_321 }));
    const certFirst = await run([sources.certificado!, async () => sendMails(...mails.slice(0, 2), out), sources.certificado!]);
    expect(certFirst).toEqual(mailFirst);
  });
});
