import { afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { accountWithRoleOptional } from "./accountRoles.js";
import type { FintualGoalRow } from "./fintualApiLib.js";
import {
  discoverFintualGoals,
  FINTUAL_PUBLIC_SERIES_URL,
  parseFintualPublicSeries,
  proveFintualGoalSerie,
  type FintualPublicSerie,
} from "./fintualGoalDiscovery.js";
import { fintualGoalById } from "./fintualGoals.js";

const GOAL_ID = "990088001";
const DAY = "2097-03-10";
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

/** Fintual's public endpoints, with one official price per serie on {@link DAY}. */
function publicFintual(prices: Record<number, number>): { fetchImpl: typeof fetch; asked: number[] } {
  const asked: number[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (String(input) === FINTUAL_PUBLIC_SERIES_URL) return Response.json(LIST);
    const serie = Number(url.searchParams.get("fund_serie"));
    asked.push(serie);
    const value = prices[serie];
    return Response.json(value == null ? [] : [{ id: 1, managed_fund_serie: serie, date: DAY, value }]);
  }) as typeof fetch;
  return { fetchImpl, asked };
}

function sight(unitValue: number, valuationClp = 5_000_000): void {
  db.prepare(`INSERT INTO fintual_goal_sightings (goal_id, closure_ymd, unit_value, valuation_clp) VALUES (?, ?, ?, ?)`).run(GOAL_ID, DAY, unitValue, valuationClp);
}
const sighting = () => db.prepare(`SELECT closure_ymd FROM fintual_goal_sightings WHERE goal_id = ?`).get(GOAL_ID);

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
  const at = (unitValue: number, valuationClp: number) => ({ goalId: GOAL_ID, closureYmd: DAY, unitValue, valuationClp });

  it("takes the one serie whose official price is the goal's", () => {
    const candidates = [{ serie: serie(1), officialOnDay: 1500.01 }, { serie: serie(2), officialOnDay: 1510 }, { serie: serie(3), officialOnDay: null }];
    expect(proveFintualGoalSerie(at(1500, 5_000_000), candidates)).toEqual({ verdict: "proven", serie: serie(1) });
    expect(proveFintualGoalSerie(at(1700, 5_000_000), candidates)).toEqual({ verdict: "none", matched: [] });
  });

  it("proves nothing before the day is published, or for a goal too small to tell two series apart", () => {
    expect(proveFintualGoalSerie(at(1500, 5_000_000), [{ serie: serie(1), officialOnDay: null }])).toEqual({ verdict: "unpublished" });
    const close = [{ serie: serie(1), officialOnDay: 1500 }, { serie: serie(2), officialOnDay: 1510 }];
    expect(proveFintualGoalSerie(at(1500, 100), close)).toMatchObject({ verdict: "several" });
  });
});

describe("discoverFintualGoals", () => {
  it("declares the goal on the one serie of its tax kind that carries its valor cuota", async () => {
    sight(4321.5);
    const { fetchImpl, asked } = publicFintual({ 9001: 4321.5, 9002: 4321.5, 9003: 2000 });

    const lines = await discoverFintualGoals([row], { dryRun: false, fetchImpl });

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
    expect(sighting()).toBeUndefined();
  });

  it("a dry run declares nothing and keeps the figures", async () => {
    sight(4321.5);
    const lines = await discoverFintualGoals([row], { dryRun: true, fetchImpl: publicFintual({ 9002: 4321.5 }).fetchImpl });
    expect(lines).toEqual([expect.stringMatching(/would be declared on Risky Norris serie APV/)]);
    expect(fintualGoalById(GOAL_ID)).toBeNull();
    expect(sighting()).toEqual({ closure_ymd: DAY });
  });

  it("waits while the day is unpublished, and starts over when no serie or several carry the price", async () => {
    sight(4321.5);
    expect(await discoverFintualGoals([row], { dryRun: false, fetchImpl: publicFintual({}).fetchImpl })).toEqual([
      expect.stringMatching(new RegExp(`proven once Fintual publishes ${DAY}`)),
    ]);
    expect(sighting()).toEqual({ closure_ymd: DAY });

    expect(await discoverFintualGoals([row], { dryRun: false, fetchImpl: publicFintual({ 9002: 4321.5, 9003: 4321.5 }).fetchImpl })).toEqual([
      expect.stringMatching(/2 series \(9002, 9003\) carried its valor cuota/),
    ]);
    expect(sighting()).toBeUndefined();
    expect(fintualGoalById(GOAL_ID)).toBeNull();
  });

  it("a public list that cannot be read leaves the goal a note", async () => {
    const down = (async () => new Response("down", { status: 503 })) as typeof fetch;
    expect(await discoverFintualGoals([row], { dryRun: false, fetchImpl: down })).toEqual([
      expect.stringMatching(/not tracked: not valued \(its serie could not be looked up: .*HTTP 503/),
    ]);
  });
});
