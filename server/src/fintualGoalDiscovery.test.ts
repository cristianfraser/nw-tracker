import { afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { accountWithRoleOptional } from "./accountRoles.js";
import type { FintualGoalRow } from "./fintualGoalsSnapshot.js";
import type { FintualGoalAccruedBalance } from "./fintualRealAssetNav.js";
import {
  discoverFintualGoals,
  lookUpFintualSeries,
  FINTUAL_PUBLIC_SERIES_URL,
  parseFintualPublicSeries,
  proveFintualGoalSerie,
  type FintualPublicSerie,
  type UntrackedFintualGoal,
} from "./fintualGoalDiscovery.js";
import { hasOpenAppMessage } from "./appMessages.js";
import { ensureFintualNamedGoalAccount, fintualGoalNameConditionKey } from "./fintualNamedGoals.js";
import { fintualGoalById } from "./fintualGoals.js";

const GOAL_ID = "990088001";
const DAYS = ["2097-03-04", "2097-03-05", "2097-03-06", "2097-03-07", "2097-03-10"];
const DAY = DAYS[4]!;
/** The goal's valor cuota on each of {@link DAYS}. */
const PRICES = [4300, 4310.25, 4305.5, 4318, 4321.5];
const row: FintualGoalRow = { id: GOAL_ID, name: "Vitest discovered", navClp: 5_000_000, goalType: "apv", regime: "a" };

const serieRow = (id: number, fundId: number, fund: string, name: string, tax: string, country = 1) => ({
  id,
  managed_fund: { id: fundId, name: fund, country },
  name,
  tax_treatment: { id: 9, name: tax, description: "" },
});
const LIST = [
  serieRow(9001, 4, "risky norris", "a", "108"),
  serieRow(9002, 4, "risky norris", "apv", "APV"),
  serieRow(9003, 3, "moderate pitt", "apv", "APV"),
  serieRow(9004, 6, "risky hayek", "e10f", "PPR", 2),
];

/** Fintual's public endpoints, with each serie's official prices on the first of {@link DAYS}. */
function publicFintual(prices: Record<number, readonly number[]>): { fetchImpl: typeof fetch; asked: number[] } {
  const asked: number[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (String(input) === FINTUAL_PUBLIC_SERIES_URL) return Response.json(LIST);
    const serie = Number(url.searchParams.get("fund_serie"));
    asked.push(serie);
    return Response.json((prices[serie] ?? []).map((value, i) => ({ id: i + 1, managed_fund_serie: serie, date: DAYS[i], value })));
  }) as typeof fetch;
  return { fetchImpl, asked };
}

/** The polls of the days before the last, whose figures are on file; the last is what the read states now. */
function sightEarlierDays(count = 4): void {
  const put = db.prepare(`INSERT INTO fintual_goal_sightings (goal_id, closure_ymd, unit_value, valuation_clp) VALUES (?, ?, ?, 5000000)`);
  for (let i = 4 - count; i < 4; i += 1) put.run(GOAL_ID, DAYS[i], PRICES[i]);
}
const sightedDays = () =>
  (db.prepare(`SELECT closure_ymd FROM fintual_goal_sightings WHERE goal_id = ? ORDER BY closure_ymd`).all(GOAL_ID) as { closure_ymd: string }[]).map((r) => r.closure_ymd);
const OTHER = PRICES.map((p) => p / 2);

const balance: FintualGoalAccruedBalance = {
  closureYmd: DAY,
  accruedValuationClp: 4_321_500,
  sharesValuationClp: 4_321_500,
  funds: [{ ticker: "VITEST", shares: 1000, valuationClp: 4_321_500 }],
  pending: { fulfillmentDepositsClp: 0, fulfillmentWithdrawalsClp: 0, paymentWithdrawalsClp: 0 },
};

/** The two halves as the handler runs them: the public lookups, then the write. */
async function discover(opts: { dryRun: boolean; fetchImpl: typeof fetch }, goal: UntrackedFintualGoal = { row, balance }): Promise<string[]> {
  const lookups = await lookUpFintualSeries([goal], opts.fetchImpl);
  return discoverFintualGoals([goal], lookups, { dryRun: opts.dryRun });
}

afterEach(() => {
  db.prepare(`DELETE FROM fintual_goal_sightings WHERE goal_id = ?`).run(GOAL_ID);
  const account = accountWithRoleOptional("fintual_goal", GOAL_ID);
  db.prepare(`DELETE FROM fintual_goals WHERE goal_id = ?`).run(GOAL_ID);
  if (account != null) db.prepare(`DELETE FROM accounts WHERE id = ?`).run(account);
});

describe("parseFintualPublicSeries", () => {
  it("keeps the Chilean series and throws on a row that does not read", () => {
    expect(parseFintualPublicSeries(LIST)).toEqual([
      { id: 9001, fundId: 4, fundName: "risky norris", serieName: "a", apv: false },
      { id: 9002, fundId: 4, fundName: "risky norris", serieName: "apv", apv: true },
      { id: 9003, fundId: 3, fundName: "moderate pitt", serieName: "apv", apv: true },
    ]);
    expect(() => parseFintualPublicSeries([{ id: 1, name: "a" }])).toThrow(/does not read/);
    expect(() => parseFintualPublicSeries({})).toThrow(/not an array/);
  });
});

describe("proveFintualGoalSerie", () => {
  const serie = (id: number): FintualPublicSerie => ({ id, fundId: id, fundName: "f", serieName: "a", apv: false });
  const sightings = (valuationClp: number) => DAYS.map((closureYmd, i) => ({ goalId: GOAL_ID, closureYmd, unitValue: PRICES[i]!, valuationClp }));
  const official = (prices: readonly number[]) => new Map(prices.map((p, i) => [DAYS[i]!, p]));
  const candidate = (id: number, prices: readonly number[]) => ({ serie: serie(id), official: official(prices) });

  it("takes the one serie that carries the goal's price on every published day", () => {
    const others = [candidate(2, OTHER), candidate(3, [])];
    expect(proveFintualGoalSerie(sightings(5_000_000), [candidate(1, PRICES), ...others])).toEqual({ proof: { verdict: "proven", serie: serie(1) }, publishedDays: 5 });
    expect(proveFintualGoalSerie(sightings(5_000_000), others)).toMatchObject({ proof: { verdict: "none" } });
  });

  it("does not take a serie that agrees on all the days but one", () => {
    const oneOff = PRICES.map((p, i) => (i === 2 ? p * 1.01 : p));
    expect(proveFintualGoalSerie(sightings(5_000_000), [candidate(1, oneOff), candidate(2, OTHER)])).toMatchObject({ proof: { verdict: "none" } });
  });

  it("proves nothing with fewer published days, counting a day only once every serie has it", () => {
    expect(proveFintualGoalSerie(sightings(5_000_000), [candidate(1, [])])).toEqual({ proof: { verdict: "collecting" }, publishedDays: 0 });
    expect(proveFintualGoalSerie(sightings(5_000_000), [candidate(1, PRICES), candidate(2, OTHER.slice(0, 4))])).toEqual({ proof: { verdict: "collecting" }, publishedDays: 4 });
  });

  it("proves nothing for a goal too small to tell two series apart", () => {
    const near = PRICES.map((p) => p * 1.005);
    expect(proveFintualGoalSerie(sightings(100), [candidate(1, PRICES), candidate(2, near)])).toMatchObject({ proof: { verdict: "several" } });
  });
});

describe("discoverFintualGoals", () => {
  it("declares the goal on the one serie of its tax kind that carries its valor cuota on five days", async () => {
    sightEarlierDays();
    const { fetchImpl, asked } = publicFintual({ 9001: PRICES, 9002: PRICES, 9003: OTHER });

    const lines = await discover({ dryRun: false, fetchImpl });

    // An APV goal is held to the APV series only: the «A» serie at the same price is no candidate.
    expect(asked.sort()).toEqual([9002, 9003]);
    expect(lines).toEqual([expect.stringMatching(/was declared on Risky Norris serie APV \(public serie 9002\)/)]);
    expect(fintualGoalById(GOAL_ID)).toMatchObject({
      importKey: `import:fintual|goal=${GOAL_ID}`,
      name: row.name,
      fundName: "Risky Norris",
      publicSerie: 9002,
      categorySlug: "apv_a",
      apv: true,
      rnProxy: true,
    });
    expect(accountWithRoleOptional("fintual_goal", GOAL_ID)).not.toBeNull();
    expect(sightedDays()).toEqual([]);
  });

  it("holds the goal while an account a mail created may be it under an earlier name, and asks", async () => {
    sightEarlierDays();
    const waiting = ensureFintualNamedGoalAccount("Vitest Nombre Antiguo");
    const key = fintualGoalNameConditionKey("Vitest Nombre Antiguo");
    try {
      const lines = await discover({ dryRun: false, fetchImpl: publicFintual({ 9002: PRICES, 9003: OTHER }).fetchImpl });
      expect(lines).toEqual([expect.stringMatching(new RegExp(`account ${waiting} «Vitest Nombre Antiguo», created from a mail, may be this goal`))]);
      expect(fintualGoalById(GOAL_ID)).toBeNull();
      expect(hasOpenAppMessage(key)).toBe(true);
      // The days stay on file, so the poll after the answer declares it.
      expect(sightedDays()).toEqual(DAYS);
    } finally {
      db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(key);
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(waiting);
    }
  });

  it("a dry run declares nothing and stores nothing", async () => {
    sightEarlierDays();
    const lines = await discover({ dryRun: true, fetchImpl: publicFintual({ 9002: PRICES, 9003: OTHER }).fetchImpl });
    expect(lines).toEqual([expect.stringMatching(/would be declared on Risky Norris serie APV/)]);
    expect(fintualGoalById(GOAL_ID)).toBeNull();
    expect(sightedDays()).toEqual(DAYS.slice(0, 4));
  });

  it("collects a day per poll and asks for no price before it has five", async () => {
    sightEarlierDays(3);
    const { fetchImpl, asked } = publicFintual({ 9002: PRICES, 9003: OTHER });
    expect(await discover({ dryRun: false, fetchImpl })).toEqual([expect.stringMatching(/proven by 5 published closure days: 4 on file\)/)]);
    expect(asked).toEqual([]);
    expect(sightedDays()).toEqual(DAYS.slice(1));
    expect(fintualGoalById(GOAL_ID)).toBeNull();
  });

  it("stays a note, with every day kept, while a day is unpublished or when no serie or several carry the days", async () => {
    sightEarlierDays();
    const noteWith = async (prices: Record<number, readonly number[]>) => (await discover({ dryRun: false, fetchImpl: publicFintual(prices).fetchImpl }))[0];
    expect(await noteWith({ 9002: PRICES.slice(0, 4), 9003: OTHER.slice(0, 4) })).toMatch(/5 on file, 4 published/);
    expect(await noteWith({ 9002: PRICES, 9003: PRICES })).toMatch(/2 series \(9002, 9003\) carried its valor cuota on all 5/);
    expect(await noteWith({ 9002: PRICES.map((p, i) => (i === 0 ? p * 1.01 : p)), 9003: OTHER })).toMatch(/no serie carried its valor cuota/);
    expect(sightedDays()).toEqual(DAYS);
    expect(fintualGoalById(GOAL_ID)).toBeNull();
  });

  it("a public list that cannot be read leaves the goal a note, its day kept", async () => {
    sightEarlierDays();
    const down = (async () => new Response("down", { status: 503 })) as typeof fetch;
    expect(await discover({ dryRun: false, fetchImpl: down })).toEqual([
      expect.stringMatching(/not tracked: not valued \(its serie could not be looked up: .*HTTP 503/),
    ]);
    expect(sightedDays()).toEqual(DAYS);
  });

  it("a goal whose balance was not read is a note saying why", async () => {
    const lines = await discover({ dryRun: false, fetchImpl: publicFintual({}).fetchImpl }, { row, balance: { notRead: "HTTP 500" } });
    expect(lines).toEqual([expect.stringMatching(/not tracked: not valued \(HTTP 500\)/)]);
  });
});
