/**
 * The goals' read, held to the answers and payloads `server/contracts/data/fintualGoalsReadCases.json`
 * shares with the server's test (`fintualGoalsRead.test.ts` there), whose rows were written down while the
 * server still read the site itself. Every figure is invented.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FintualSignInNeededError } from "nw-tracker-contracts/fintualSession";
import { ClassifiedStepError } from "../stepFailure.js";
import { API_GOALS, decodeFintualApiGoals, fetchGoalsWithSavedToken } from "./goalsByToken.js";
import type { FintualGql } from "./gqlRequest.js";
import { goalsEnvelope, readGoals } from "./readings.js";

type Poll = { name: string; at: string; answers: { request: string; variables: { id?: string }; body: unknown }[]; payload: unknown };
const CASES = JSON.parse(fs.readFileSync(new URL("../../../server/contracts/data/fintualGoalsReadCases.json", import.meta.url), "utf8")) as { polls: Poll[] };

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-fintual-goals-"));
  vi.stubEnv("CFRASER_CSV_DIR", root);
  vi.stubEnv("NW_TRACKER_ROOT_DOTENV", "0");
  vi.stubEnv("NW_TRACKER_SYNC_FILES_DIR", root);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(root, { recursive: true, force: true });
});

const siteOf = (poll: Poll): FintualGql => (operation, _query, variables) => {
  const found = poll.answers.find((a) => a.request === operation && a.variables.id === variables.id);
  return found ? Promise.resolve(structuredClone(found.body)) : Promise.reject(new Error(`no answer to ${operation} ${JSON.stringify(variables)}`));
};
const tokenOf = (poll: Poll) => () => Promise.resolve(poll.answers.find((a) => a.request === API_GOALS)?.body ?? null);
const noSite: FintualGql = () => Promise.reject(new Error("the site was asked"));
const noToken = () => Promise.reject(new Error("the API was asked"));

const some = <T>(read: T | null): T => {
  if (read === null) throw new Error("no reading");
  return read;
};

it.each(CASES.polls.map((p) => [p.name, p] as const))("sends %s, from the site and from its file", async (_name, poll) => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(poll.at) });
  const live = goalsEnvelope(some(await readGoals({ stored: false, gql: siteOf(poll) }, tokenOf(poll))));
  expect(live.payload).toEqual(poll.payload);
  expect(live.payload.read_at).toBe(poll.at);
  expect(goalsEnvelope(some(await readGoals({ stored: true, gql: noSite }, noToken)))).toEqual(live);
});

describe("a read that goes wrong", () => {
  const poll = CASES.polls[0]!;
  const failing = (id: string, err: Error): FintualGql => (operation, query, variables, opts) =>
    variables.id === id ? Promise.reject(err) : siteOf(poll)(operation, query, variables, opts);
  // A reading's file is named by its instant: each read here has its own.
  let reads = 0;
  const read = (gql: FintualGql) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(poll.at) + 60_000 * reads++ });
    return readGoals({ stored: false, gql }, () => Promise.resolve(null));
  };

  it("says of one goal why its balance was not read, and reads the others", async () => {
    const goals = some(await read(failing("990088104", new Error("HTTP 500")))).value.goals;
    expect(goals.filter((g) => "not_read" in g.balance).map((g) => [g.goal_id, g.balance])).toEqual([["990088104", { not_read: "HTTP 500" }]]);
  });

  it("fails whole when nobody is signed in, whichever answer says so", async () => {
    await expect(read(failing("990088104", new FintualSignInNeededError("ended")))).rejects.toThrow(FintualSignInNeededError);
    await expect(read(failing("990088104", new ClassifiedStepError({ class: "transient", kind: "min_gap" }, "not yet")))).rejects.toThrow("not yet");
    await expect(read(failing("990088104", new ClassifiedStepError({ class: "transient", kind: "timeout" }, "the sign-in ran out")))).rejects.toThrow("the sign-in ran out");
    await expect(read(() => Promise.resolve({ me: null }))).rejects.toThrow(FintualSignInNeededError);
  });

  it("is no stored reading when a goal's answer is missing: the one before it is sent", async () => {
    const whole = some(await read(siteOf(poll)));
    const later = some(await read(failing("990088104", new Error("HTTP 500"))));
    expect(later.read_at > whole.read_at).toBe(true);
    expect(some(await readGoals({ stored: true, gql: noSite }, noToken)).read_at).toBe(whole.read_at);
  });
});

describe("a saved API token", () => {
  const save = (token: object) => fs.writeFileSync(path.join(root, ".fintual-api-session.json"), JSON.stringify(token));
  const answering = (status: number, body: unknown) => {
    const asked = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(Response.json(body, { status })));
    vi.stubGlobal("fetch", asked);
    return asked;
  };
  beforeEach(() => {
    vi.stubEnv("FINTUAL_EMAIL", "vitest@example.invalid");
    vi.stubEnv("FINTUAL_COOKIE", "vitest-cookie");
  });

  it("is sent only for this account, with the older file's names too", async () => {
    const asked = answering(200, { data: [] });
    expect(await fetchGoalsWithSavedToken()).toBeNull();
    save({ email: "another@example.invalid", token: "t" });
    expect(await fetchGoalsWithSavedToken()).toBeNull();
    expect(asked).not.toHaveBeenCalled();
    save({ apiUserEmail: "vitest@example.invalid", apiAccessToken: "t" });
    expect(await fetchGoalsWithSavedToken()).toEqual({ data: [] });
    expect(asked.mock.calls[0]?.[1].headers).toMatchObject({ "X-User-Email": "vitest@example.invalid", "X-User-Token": "t" });
  });

  it("gives way to the web session where nothing says whose account this is", async () => {
    vi.stubEnv("FINTUAL_EMAIL", "");
    const asked = answering(200, { data: [] });
    save({ email: "vitest@example.invalid", token: "t" });
    expect(await fetchGoalsWithSavedToken(() => null)).toBeNull();
    expect(asked).not.toHaveBeenCalled();
  });

  it("gives way to the web session once refused, stays on file, and any other failure is one", async () => {
    save({ email: "vitest@example.invalid", token: "t" });
    answering(401, {});
    expect(await fetchGoalsWithSavedToken()).toBeNull();
    expect(fs.existsSync(path.join(root, ".fintual-api-session.json"))).toBe(true);
    answering(400, { error: "bad request" });
    await expect(fetchGoalsWithSavedToken()).rejects.toThrow("Fintual GET /goals HTTP 400");
  });

  it("lists the goals that state an id and a value", () => {
    const goal = (id: unknown, nav: unknown) => ({ id, attributes: { name: "Vitest", nav, goal_type: "apv", regime: "a" } });
    expect(decodeFintualApiGoals({ data: [goal(1, "10.5"), goal(2, null), goal(null, 3), {}] })).toEqual([
      { goal_id: "1", name: "Vitest", goal_type: "apv", regime: "a", listed_value: 10.5, listed_by_itself: true },
    ]);
  });
});
