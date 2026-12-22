import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasOpenAppMessage } from "./appMessages.js";
import { db } from "./db.js";
import { DEMO_REBUILD_CONDITION_KEY, demoDeployHookUrl, inDemoRebuildWindow, rebuildDemoAfterPublish } from "./demoRebuild.js";

const HOOK = "https://api.render.com/deploy/srv-vitest?key=vitest-secret";
// 01:10 Chile (UTC−3) of two consecutive nights.
const night1 = new Date("2031-01-14T04:10:00Z");
const night2 = new Date("2031-01-15T04:10:00Z");

describe("the demo's nightly rebuild", () => {
  let dir: string;
  let stateFile: string;
  let story: string | null;
  let hookStatus: number;
  let calls: string[];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-rebuild-"));
    stateFile = path.join(dir, "state.json");
    story = "2031-01-14";
    hookStatus = 200;
    calls = [];
    process.env.DEMO_DEPLOY_HOOK_URL = HOOK;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url === HOOK) return new Response("{}", { status: hookStatus });
      return Response.json({
        ok: true,
        ...(story && { demo_story: { id: "a", fingerprint: "f", generated_on: story, last_migration: "1.sql" } }),
      });
    });
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(DEMO_REBUILD_CONDITION_KEY);
  });

  const run = (now: Date) => rebuildDemoAfterPublish({ stateFile, now, retryMs: 0 });
  const body = () =>
    (db.prepare(`SELECT body FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).get(DEMO_REBUILD_CONDITION_KEY) as { body: string }).body;

  it("asks for a deploy each night, and says when last night's did not land until one does", async () => {
    await run(night1);
    expect(calls).toEqual([`POST ${HOOK}`]);
    expect(hasOpenAppMessage(DEMO_REBUILD_CONDITION_KEY)).toBe(false);

    story = "2031-01-13";
    await run(night2);
    expect(calls.at(-1)).toBe(`POST ${HOOK}`);
    expect(body()).toMatch(/2031-01-14 did not land: the demo tells the story of 2031-01-13/);

    story = "2031-01-15";
    await run(new Date("2031-01-16T04:10:00Z"));
    expect(hasOpenAppMessage(DEMO_REBUILD_CONDITION_KEY)).toBe(false);
  });

  it("reports a refused hook without its address, and asks for nothing to be checked", async () => {
    hookStatus = 404;
    await run(night1);
    expect(body()).toMatch(/HTTP 404/);
    expect(body()).not.toContain("vitest-secret");
    expect(fs.existsSync(stateFile)).toBe(false);
  });

  it("never deploys by day, nor without a hook", async () => {
    await run(new Date("2031-01-14T13:00:00Z"));
    delete process.env.DEMO_DEPLOY_HOOK_URL;
    await run(night1);
    expect(calls).toEqual([]);
    expect(inDemoRebuildWindow(night1)).toBe(true);
    expect(inDemoRebuildWindow(new Date("2031-01-14T06:00:00Z"))).toBe(false);
    expect(() => demoDeployHookUrl({ DEMO_DEPLOY_HOOK_URL: "https://example.test/x?key=s3" })).toThrow(/not a Render deploy hook/);
  });
});
