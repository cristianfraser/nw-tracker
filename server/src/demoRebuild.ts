import fs from "node:fs";
import path from "node:path";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { z } from "zod";
import { raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { chileWallClockAt } from "./chileDate.js";
import { liveEnvText } from "./config.js";
import { servedDemoStoryOf } from "./demoStory.js";
import { fetchOut } from "./httpOut.js";

/**
 * The hosted demo's story is told again every night: once the home server has published the day's
 * market it asks Render to deploy the `demo` branch again (its deploy hook, `DEMO_DEPLOY_HOOK_URL`),
 * and that build generates, because the market now covers the day the served story was told
 * (`demoRegenerationReason`). A hook's 200 only says that a deploy started, and a failed build
 * leaves the old story serving, so each night first checks that the last one asked for landed.
 *
 * Only from 01:00 to 03:00 Chile, after hours in the US and Europe: the deploy takes the demo down
 * for under a minute, and a publish catching up at boot must not do that by day.
 */
export const DEMO_REBUILD_CONDITION_KEY = "demo-rebuild";
const DEMO_REBUILD_TITLE = "Demo rebuild failed";
const DEMO_URL = "https://nw-tracker-demo.onrender.com";
const HOOK_PREFIX = "https://api.render.com/deploy/";
const HEALTH_TRIES = 3;

const stateSchema = z.object({ requested_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });

/** The hook, or null when not configured. It is a secret: no message here may carry it. */
export function demoDeployHookUrl(env?: NodeJS.ProcessEnv): string | null {
  const url = liveEnvText("DEMO_DEPLOY_HOOK_URL", env);
  if (url != null && !url.startsWith(HOOK_PREFIX)) throw new Error(`DEMO_DEPLOY_HOOK_URL is not a Render deploy hook (${HOOK_PREFIX}…)`);
  return url;
}

export function inDemoRebuildWindow(now: Date): boolean {
  const { hour } = chileWallClockAt(now);
  return hour >= 1 && hour < 3;
}

/** What is wrong with the rebuild asked for on `requestedOn`, or null when the demo tells that day's story. */
async function rebuildProblem(requestedOn: string, retryMs: number): Promise<string | null> {
  let error = "";
  for (let attempt = 1; attempt <= HEALTH_TRIES; attempt++) {
    if (attempt > 1) await new Promise((r) => setTimeout(r, retryMs));
    try {
      const res = await fetchOut("demo:health", `${DEMO_URL}/api/health`, undefined, { timeoutMs: 15_000 });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const told = servedDemoStoryOf(await res.text())?.generated_on ?? null;
      if (told != null && told >= requestedOn) return null;
      return `The rebuild asked for on ${requestedOn} did not land: the demo tells ${told == null ? "no dated story" : `the story of ${told}`}. The service's Events page on Render has the build's log.`;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }
  return `The demo did not answer, so the rebuild asked for on ${requestedOn} could not be checked: ${error}`;
}

/** Checks the last rebuild and asks for tonight's. Never throws for the demo's sake: the publish it follows went well. */
export async function rebuildDemoAfterPublish(opts: { stateFile: string; now?: Date; retryMs?: number }): Promise<void> {
  const now = opts.now ?? new Date();
  const problems: string[] = [];
  try {
    const hook = demoDeployHookUrl();
    if (hook == null) {
      console.log("demo-rebuild: not configured (set DEMO_DEPLOY_HOOK_URL to rebuild the demo every night)");
      return;
    }
    if (!inDemoRebuildWindow(now)) {
      console.log("demo-rebuild: skipped, not the hour (01:00–03:00 Chile)");
      return;
    }
    if (fs.existsSync(opts.stateFile)) {
      const last = parseJsonWith(stateSchema, fs.readFileSync(opts.stateFile, "utf8"), path.basename(opts.stateFile));
      const problem = await rebuildProblem(last.requested_on, opts.retryMs ?? 10_000);
      if (problem != null) problems.push(problem);
    }
    const res = await fetchOut("render:deploy-hook", hook, { method: "POST" });
    if (!res.ok) throw new Error(`Render's deploy hook answered HTTP ${res.status}`);
    fs.writeFileSync(opts.stateFile, JSON.stringify({ requested_on: chileWallClockAt(now).ymd }));
    console.log("demo-rebuild: asked Render for tonight's deploy");
  } catch (e) {
    problems.push(`Tonight's rebuild was not asked for: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (problems.length === 0) {
    resolveAppMessages(DEMO_REBUILD_CONDITION_KEY);
    return;
  }
  console.error(`demo-rebuild: ${problems.join(" ")}`);
  raiseConditionOnce(DEMO_REBUILD_CONDITION_KEY, DEMO_REBUILD_TITLE, problems.join("\n"), { jobId: null });
}
