/**
 * What a read of Fintual's goals leaves in the database, poll after poll. `expected` in
 * `server/contracts/data/fintualGoalsReadCases.json` was written by the server's own read of the site,
 * before ingest took it over, from the same answers ingest's test decodes into `payload`: it is never
 * written again from this code. Every figure is invented.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { db } from "./db.js";
import { declareFintualGoal } from "./fintualGoalDeclare.js";
import type { BrokerGoalsApplyDetails, BrokerGoalsPayload } from "nw-tracker-contracts";
import { receiveIngestPrepared } from "./ingestHandlers.js";

/** `fails`: a read that changes nothing. `public`: what Fintual's public endpoints answer, by serie; nothing when absent. */
type Poll = {
  name: string;
  at: string;
  fails?: true;
  public?: { series: unknown[]; prices: Record<string, unknown[]> };
  payload: BrokerGoalsPayload;
  expected: Record<string, unknown>;
};
const CASES = JSON.parse(fs.readFileSync(new URL("../contracts/data/fintualGoalsReadCases.json", import.meta.url), "utf8")) as { polls: Poll[] };

const RESERVE = "990088101";
const APV_A = "990088102";
const APV_B = "990088103";
/** Goals nobody tracks at first; the first is declared by its proof. */
const UNTRACKED = ["990088104", "990088105"];
const IDS = [RESERVE, APV_A, APV_B, ...UNTRACKED];
const inIds = IDS.map((id) => `'${id}'`).join(", ");

let filesDir = "";
let accounts: { id: number; name: string }[] = [];
let messagesBefore = 0;

beforeAll(() => {
  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-fintual-goals-"));
  vi.stubEnv("NW_TRACKER_SYNC_FILES_DIR", filesDir);
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-16T12:00:00Z"));
  messagesBefore = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM app_messages`).get() as { m: number }).m;
  const declare = (goalId: string, name: string, apvRegime: "a" | "b" | null, units: number) => {
    const { accountId } = declareFintualGoal({
      goalId,
      name,
      fundName: `Fund ${name}`,
      publicSerie: Number(goalId),
      apvRegime,
      categorySlug: apvRegime ? null : "fondo_reserva",
      rnProxy: false,
    });
    accounts.push({ id: accountId, name });
    if (units > 0) {
      db.prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, units_delta) VALUES (?, 1000, 'clp', '2030-01-02', 'vitest-goals-read', ?)`).run(accountId, units);
    }
    return accountId;
  };
  const reserve = declare(RESERVE, "Vitest Reserva", null, 100);
  declare(APV_A, "Vitest APV A", "a", 47);
  declare(APV_B, "Vitest APV B", "b", 0);
  db.prepare(`INSERT INTO fund_unit_daily (series_key, day, unit_value, note) VALUES (?, '2030-01-14', 1490, 'vitest')`).run(`fintual_goal_${RESERVE}`);
  expect(reserve).toBeGreaterThan(0);
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(filesDir, { recursive: true, force: true });
  db.prepare(`DELETE FROM app_messages WHERE id > ?`).run(messagesBefore);
  db.prepare(`DELETE FROM sync_source_failure_streaks WHERE source IN ('fintual', 'fintual_official_serie')`).run();
  for (const table of ["fintual_goal_navs", "fintual_goal_reads", "fintual_goal_sightings", "fintual_goal_names"]) db.prepare(`DELETE FROM ${table} WHERE goal_id IN (${inIds})`).run();
  db.prepare(`DELETE FROM fund_unit_daily WHERE series_key LIKE 'fintual_goal_9900881%'`).run();
  for (const a of accounts) db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(a.id);
  db.prepare(`DELETE FROM fintual_goals WHERE goal_id IN (${inIds})`).run();
  for (const a of accounts) db.prepare(`DELETE FROM accounts WHERE id = ?`).run(a.id);
});

/** Rows as they stand, without what differs from one database to the next (ids, write times). */
function rows(sql: string): Record<string, unknown>[] {
  return (db.prepare(sql).all() as Record<string, unknown>[]).map(({ id: _id, created_at: _created, updated_at: _updated, account_id, ...rest }) => ({
    ...(account_id === undefined ? {} : { account: accounts.find((a) => a.id === account_id)?.name ?? account_id }),
    ...rest,
  }));
}

const jsonFile = (name: string) => JSON.parse(fs.readFileSync(path.join(filesDir, name), "utf8")) as Record<string, unknown>;

/** The lines of the sync log that state a goal, from the messages after `messageId`. */
function logLinesSince(messageId: number): string[] {
  const bodies = db.prepare(`SELECT body FROM app_messages WHERE id > ? AND title = 'Sync' ORDER BY id`).all(messageId) as { body: string }[];
  return bodies.flatMap((m) => m.body.split("\n")).filter((line) => /Vitest/.test(line));
}

/** The accounts a read declared join the ones the test did. */
function noteDeclaredAccounts(): void {
  const declared = db.prepare(`SELECT a.id, a.name FROM fintual_goals g JOIN accounts a ON a.import_key = g.import_key WHERE g.goal_id IN (${inIds}) ORDER BY g.goal_id`).all() as typeof accounts;
  for (const a of declared) if (!accounts.some((known) => known.id === a.id)) accounts.push(a);
}

function stored(messageId: number): Record<string, unknown> {
  noteDeclaredAccounts();
  const own = accounts.map((a) => a.id).join(", ");
  const { fetchedAt: _fetchedAt, ...snapshot } = jsonFile(".fintual-goals-latest.json");
  return {
    accounts: rows(`SELECT name, import_key, notes, asset_group_id FROM accounts WHERE id IN (${own}) ORDER BY id`).map(({ asset_group_id, ...a }) => ({
      ...a,
      group: (db.prepare(`SELECT slug FROM asset_groups WHERE id = ?`).get(asset_group_id) as { slug: string }).slug,
    })),
    fintual_goals: rows(`SELECT * FROM fintual_goals WHERE goal_id IN (${inIds}) ORDER BY goal_id`).map(({ display_order: _order, ...g }) => g),
    fintual_goal_names: rows(`SELECT * FROM fintual_goal_names WHERE goal_id IN (${inIds}) ORDER BY name_key`),
    fintual_goal_navs: rows(`SELECT * FROM fintual_goal_navs ORDER BY goal_id`),
    fintual_goal_reads: rows(`SELECT * FROM fintual_goal_reads WHERE goal_id IN (${inIds}) ORDER BY goal_id, check_kind, read_ymd`),
    fintual_goal_sightings: rows(`SELECT * FROM fintual_goal_sightings WHERE goal_id IN (${inIds}) ORDER BY goal_id, closure_ymd`),
    fund_unit_daily: rows(`SELECT * FROM fund_unit_daily WHERE series_key LIKE 'fintual_goal_9900881%' ORDER BY series_key, day`),
    valuations: rows(`SELECT * FROM valuations WHERE account_id IN (${own}) ORDER BY account_id, as_of_date`),
    conditions: rows(`SELECT condition_key, title, body, resolved_at IS NULL AS open FROM app_messages WHERE id > ${messagesBefore} AND condition_key LIKE 'fintual%' ORDER BY id`).map(
      ({ condition_key, ...m }) => ({ condition: String(condition_key).replace(/:(\d+)$/, (_, id: string) => `:${accounts.find((a) => a.id === Number(id))?.name ?? id}`), ...m })
    ),
    sync_log: logLinesSince(messageId),
    state: [Object.fromEntries(Object.entries(jsonFile(".global-sync-state.json")).filter(([key]) => key.startsWith("fintualLast") || key === "fintualEveningSettledYmd"))],
    snapshot: [snapshot],
  };
}

const asked: string[] = [];

async function send(payload: BrokerGoalsPayload, dryRun = false, answers?: Poll["public"]): Promise<BrokerGoalsApplyDetails> {
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    asked.push(String(input));
    if (!String(input).startsWith("https://inversiones.fintual.com/")) throw new Error(`unrouted ${String(input)}`);
    const url = new URL(String(input));
    return Response.json((url.pathname.endsWith("/serie") ? answers?.series : answers?.prices[url.searchParams.get("fund_serie") ?? ""]) ?? []);
  });
  const result = await receiveIngestPrepared("broker.goals", payload, { source: { channel: "web_session", ref: "vitest-goals", fetched_at: payload.read_at }, dryRun });
  return result.details as BrokerGoalsApplyDetails;
}

const lastMessageId = () => (db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM app_messages`).get() as { m: number }).m;
/** Every file as text, and every row the read may touch. */
const everything = () => ({
  files: fs.readdirSync(filesDir).sort().map((f) => [f, fs.readFileSync(path.join(filesDir, f), "utf8")]),
  rows: fs.existsSync(path.join(filesDir, ".fintual-goals-latest.json")) ? stored(0) : null,
  messages: lastMessageId(),
});

it("leaves the rows the server's own read of the same answers left, poll after poll", async () => {
  const got: Record<string, unknown>[] = [];
  for (const poll of CASES.polls) {
    vi.setSystemTime(new Date(poll.at));
    const before = everything();
    if (poll.fails) {
      await expect(send(poll.payload)).rejects.toThrow(/its balance was not read/);
      expect(everything()).toEqual(before);
    } else await send(poll.payload, true, poll.public);
    expect(everything()).toEqual(before);
    const messageId = lastMessageId();
    if (!poll.fails) await send(poll.payload, false, poll.public);
    got.push(stored(messageId));
  }
  expect(got).toEqual(CASES.polls.map((p) => p.expected));
});

it("changes no figure when the same read is sent again, and nothing at all when an older one is", async () => {
  const last = CASES.polls.at(-1)!;
  const first = CASES.polls[0]!;
  const figures = () => ({ ...stored(lastMessageId()), sync_log: [] });
  const before = figures();
  expect(await send(last.payload)).toMatchObject({ changes: 0 });
  expect(figures()).toEqual(before);
  const all = everything();
  expect(await send(first.payload)).toMatchObject({ outcome: "older_reading" });
  expect(everything()).toEqual(all);
});

it("writes nothing for a read nobody waits for, and never asks the site for goals", async () => {
  // Noon of a business day after a settled evening.
  const at = "2030-01-28T15:00:00.000Z";
  vi.setSystemTime(new Date(at));
  const figures = () => ({ ...stored(lastMessageId()), sync_log: [] });
  const before = figures();
  expect(await send({ ...CASES.polls.at(-1)!.payload, read_at: at })).toMatchObject({ outcome: "not_due" });
  expect(figures()).toEqual(before);
  expect(asked.filter((url) => !url.startsWith("https://inversiones.fintual.com/"))).toEqual([]);
});

it("refuses a read that lacks a tracked goal's balance, leaving everything as it was", async () => {
  const at = "2030-01-28T23:00:00.000Z";
  vi.setSystemTime(new Date(at));
  const { goals, ...rest } = CASES.polls[0]!.payload;
  const payload = { ...rest, read_at: at, goals: goals.map((g) => (g.goal_id === RESERVE ? { ...g, balance: { not_read: "HTTP 500" } } : g)) };
  const before = everything();
  await expect(send(payload)).rejects.toThrow(/its balance was not read \(HTTP 500\)/);
  expect(everything()).toEqual(before);
});
