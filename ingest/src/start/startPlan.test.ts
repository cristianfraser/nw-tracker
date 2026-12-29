import { describe, expect, it } from "vitest";
import type { SetupConfig } from "../setup/setupConfig.js";
import { planStart, prerequisiteProblems, startCheckLines, type StartFacts } from "./startPlan.js";

const setup = (sources: SetupConfig["sources"], extra: Partial<SetupConfig> = {}): SetupConfig => ({ version: 1, sources, ...extra });

/** A Mac with everything in place and mail alone switched on. */
const facts = (over: Partial<StartFacts> = {}, has: Partial<StartFacts["has"]> = {}): StartFacts => ({
  platform: "darwin",
  repoRoot: "/repo",
  nodeVersion: "24.18.0",
  wantedNodeVersion: "24.18.0",
  setup: setup({ mail: { enabled: true }, santander: { enabled: false } }),
  backups: false,
  databaseExists: false,
  env: {},
  liderSignInNeeded: true,
  pythonEnvBehind: [],
  portFree: { server: true, ingest: true },
  clientBuild: "current",
  clientDistIsLink: false,
  ...over,
  has: { sqlite: true, qpdf: true, pdftotext: true, pythonEnv: true, liderReader: "missing", uv: true, chrome: false, ...has },
});

const problems = (f: StartFacts): string[] => {
  const plan = planStart(f);
  return plan.ok ? [] : plan.problems;
};

describe("npm start: what it would launch", () => {
  it("with no setup it starts nothing and says to run the wizard first", () => {
    // Everything else is missing too: only the setup is named.
    const plan = planStart(facts({ setup: null, portFree: { server: false, ingest: false } }, { qpdf: false, pythonEnv: false }));
    expect(plan).toEqual({ ok: false, problems: ["This installation is not set up yet. Run npm run setup first, then npm start."] });
  });

  it("runs on a Mac only", () => {
    expect(problems(facts({ platform: "linux" }))).toEqual([expect.stringContaining("on a Mac only")]);
  });

  it("starts the ingest service, then the server with the client, the scheduler and the background jobs, on this machine only", () => {
    const plan = planStart(facts({ env: { PATH: "/bin", HOST: "0.0.0.0", DEMO_MODE: "1", BACKGROUND_JOBS_ENABLED: "0" } }));
    if (!plan.ok) throw new Error(plan.problems.join("; "));
    expect(plan.services.map((s) => [s.name, s.cwd, s.command, s.args, s.logFile])).toEqual([
      ["ingest", "/repo/ingest", "/repo/node_modules/.bin/tsx", ["src/service/main.ts"], "/repo/cfraser/ingest-service.log"],
      ["server", "/repo/server", "/repo/node_modules/.bin/tsx", ["src/index.ts"], "/repo/cfraser/server.log"],
    ]);
    const [ingest, server] = plan.services;
    expect(server!.env).toEqual({
      PATH: "/bin",
      PORT: "3001",
      HOST: "127.0.0.1",
      DEMO_MODE: "0",
      SERVE_CLIENT_DIST: "1",
      BACKGROUND_JOBS_ENABLED: "1",
      INGEST_SCHEDULER_ENABLED: "1",
      INGEST_URL: "http://127.0.0.1:3002",
    });
    expect(ingest!.env).toMatchObject({ INGEST_SERVICE_PORT: "3002", SERVER_URL: "http://127.0.0.1:3001" });
    // The service's own environment is the shell's: the server's flags are not handed to it.
    expect(ingest!.env.INGEST_SCHEDULER_ENABLED).toBeUndefined();
    expect(plan.url).toBe("http://127.0.0.1:3001");
    expect(plan.buildClient).toBe(false);
  });

  it("the two find each other on the ports the environment names", () => {
    const plan = planStart(facts({ env: { PORT: "4001", INGEST_SERVICE_PORT: "4002" } }));
    if (!plan.ok) throw new Error(plan.problems.join("; "));
    const [ingest, server] = plan.services;
    expect([server!.env.PORT, server!.env.INGEST_URL]).toEqual(["4001", "http://127.0.0.1:4002"]);
    expect([ingest!.env.INGEST_SERVICE_PORT, ingest!.env.SERVER_URL]).toEqual(["4002", "http://127.0.0.1:4001"]);
    expect(plan.url).toBe("http://127.0.0.1:4001");
    expect(() => planStart(facts({ env: { PORT: "http" } }))).toThrow("PORT");
  });

  it("builds the client when there is none or it is another commit's", () => {
    for (const clientBuild of ["missing", "stale"] as const) expect(planStart(facts({ clientBuild }))).toMatchObject({ ok: true, buildClient: true });
  });

  it("lists the sources by their switches: one never answered is off", () => {
    const plan = planStart(facts({ setup: setup({ mail: { enabled: true }, lider: { enabled: false } }), backups: true }));
    expect(plan).toMatchObject({ ok: true, backups: true, sources: { on: ["mail"], off: ["santander", "lider", "fintual", "racional", "afp-uno", "afc", "buk", "metlife", "buda"] } });
    expect(planStart(facts())).toMatchObject({ ok: true, backups: false });
  });

  it("names every missing prerequisite with the command that installs it", () => {
    const found = problems(
      facts({ nodeVersion: "22.4.0", env: { NW_TRACKER_TEST_DB: "x.db" }, portFree: { server: false, ingest: false }, clientDistIsLink: true }, { sqlite: false, qpdf: false, pdftotext: false, pythonEnv: false })
    );
    expect(found).toEqual([
      expect.stringContaining("nvm install && nvm use"),
      expect.stringContaining("node-gyp rebuild --release"),
      expect.stringContaining("NW_TRACKER_TEST_DB is set"),
      expect.stringContaining("run by its LaunchAgents"),
      expect.stringContaining("port 3001"),
      expect.stringContaining("port 3002"),
      expect.stringContaining("Fix: brew install poppler qpdf"),
      expect.stringContaining("uv sync --frozen"),
    ]);
    expect(problems(facts({ nodeVersion: "24.20.1" }, { qpdf: false }))).toEqual([expect.stringMatching(/Fix: brew install qpdf$/)]);
    expect(problems(facts({ pythonEnvBehind: ["calendars 4.1 is missing", "reader-kit is 1.9, not 2.0"] }))).toEqual([
      expect.stringMatching(/calendars 4\.1 is missing; reader-kit is 1\.9, not 2\.0.*Fix: \(cd ingest\/python && uv sync --frozen\)/),
    ]);
    expect(problems(facts({}, { sqlite: false }))).toEqual([expect.stringContaining("node-gyp rebuild --release")]);
  });

  it("--check prints the answers and the ports beside what is missing, and what would start when nothing is", () => {
    const sites = setup({ mail: { enabled: true }, afc: { enabled: true } });
    const missing = startCheckLines(facts({ setup: sites, portFree: { server: false, ingest: true } }));
    expect(missing).toEqual(expect.arrayContaining(["Sources on:  mail, afc", "Ports: server 3001 IN USE, ingest service 3002 free", "It cannot start yet:"]));
    expect(missing.filter((l) => l.startsWith("  - "))).toEqual([expect.stringContaining("port 3001"), expect.stringContaining("Google Chrome")]);
    const ready = startCheckLines(facts({ clientBuild: "stale" })).join("\n");
    expect(ready).toMatch(/the first import made[\s\S]*stale, it would be built first[\s\S]*Everything it needs is here[\s\S]*ingest-service\.log[\s\S]*server\.log/);
    // Not set up: nothing to list, only what to do.
    expect(startCheckLines(facts({ setup: null })).slice(-2)).toEqual(["It cannot start yet:", expect.stringMatching(/npm run setup first/)]);
    // The tools the setup itself needs are named before it.
    expect(startCheckLines(facts({ setup: null }, { qpdf: false })).slice(-2)).toEqual([expect.stringContaining("brew install qpdf"), expect.stringMatching(/npm run setup first/)]);
  });

  it("with no source counted on it asks for the tools every installation needs, and for nothing of the start", () => {
    const busy = facts({ env: { NW_TRACKER_TEST_DB: "x.db" }, portFree: { server: false, ingest: false }, clientDistIsLink: true }, { uv: false });
    expect(prerequisiteProblems(busy, null)).toEqual([]);
    expect(prerequisiteProblems(facts({}, { qpdf: false }), null)).toEqual([expect.stringContaining("brew install qpdf")]);
  });

  it("asks for Chrome only where a switched-on source needs it", () => {
    expect(problems(facts())).toEqual([]);
    const sites = setup({ mail: { enabled: true }, santander: { enabled: true }, afc: { enabled: true }, lider: { enabled: true } });
    expect(problems(facts({ setup: sites }))).toEqual([expect.stringContaining("sign in through it: santander, afc")]);
    expect(problems(facts({ setup: sites }, { chrome: true }))).toEqual([]);
  });

  it("installs the Lider reader itself where Lider is on and it is missing, and asks only for uv", () => {
    const lider = (enabled: boolean) => setup({ mail: { enabled: true }, lider: { enabled } });
    const missing = facts({ setup: lider(true) });
    expect(planStart(missing)).toMatchObject({ ok: true, buildLiderReader: true });
    expect(startCheckLines(missing)).toContain("Reader of Lider BCI's site: not installed, it would be installed first (Python packages and a browser are downloaded)");
    expect(problems(facts({ setup: lider(true) }, { uv: false }))).toEqual([expect.stringContaining("Fix: brew install uv")]);
    for (const fine of [facts({ setup: lider(true) }, { liderReader: "current", uv: false }), facts({ setup: lider(false) }, { uv: false })]) {
      expect(planStart(fine)).toMatchObject({ ok: true, buildLiderReader: false });
    }
  });

  it("rebuilds an outdated Lider reader where uv is there, and starts with it as it is where not", () => {
    const lider = setup({ mail: { enabled: true }, lider: { enabled: true } });
    const outdated = facts({ setup: lider }, { liderReader: "outdated" });
    expect(planStart(outdated)).toMatchObject({ ok: true, buildLiderReader: true });
    expect(startCheckLines(outdated)).toContain("Reader of Lider BCI's site: installed from other versions, it would be installed first (Python packages and a browser are downloaded)");
    const noUv = facts({ setup: lider }, { liderReader: "outdated", uv: false });
    const why = expect.stringMatching(/installed from other versions, and uv.* is missing.*brew install uv/);
    expect(planStart(noUv)).toMatchObject({ ok: true, buildLiderReader: false, waitsForYou: expect.arrayContaining([why]) });
    expect(startCheckLines(noUv)).toContainEqual(why);
  });

  it("starts, and names the sign-in a person makes, while Lider's site waits for one", () => {
    const setupWith = (enabled: boolean) => setup({ mail: { enabled: true }, lider: { enabled } });
    const waits = (f: StartFacts): string[] => {
      const plan = planStart(f);
      if (!plan.ok) throw new Error(plan.problems.join("; "));
      return plan.waitsForYou;
    };
    const needed = facts({ setup: setupWith(true) }, { liderReader: "current" });
    expect(waits(needed)).toEqual([expect.stringContaining("fetch:lider-bci -w nw-tracker-ingest -- --hand-check")]);
    expect(startCheckLines(needed).at(-1)).toBe(waits(needed)[0]);
    expect(waits({ ...needed, liderSignInNeeded: false })).toEqual([]);
    expect(waits(facts({ setup: setupWith(false) }))).toEqual([]);
  });
});
