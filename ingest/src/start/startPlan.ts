/**
 * What `npm start` would launch on this machine, decided from facts handed in (the setup file, the
 * tools present, the ports): pure, so every refusal and every environment variable is tested
 * without starting anything.
 *
 * `npm start` is a personal installation in one terminal: the server (the API and the built
 * client, one address), the ingest service, and the server's scheduler, which asks the service for
 * the runs. The home server runs the same two programs as LaunchAgents and sets its flags in their
 * plists; nothing here changes a default of `server/src/config.ts`: what this command needs on, it
 * sets in the environment of the processes it starts.
 */
import { DEFAULT_INGEST_SERVICE_PORT, DEFAULT_SERVER_PORT, LIDER_HAND_CHECK_COMMAND, SOURCE_IDS, type SourceId } from "nw-tracker-contracts";
import path from "node:path";
import type { LiderReaderState } from "../lider/readerEnv.js";
import { parsePort } from "../numberArgs.js";
import type { SetupConfig } from "../setup/setupConfig.js";

/** The sources whose step opens a Chrome window (every site sign-in but Lider's, which has its own reader). */
const CHROME_SOURCES: readonly SourceId[] = ["santander", "fintual", "racional", "afp-uno", "afc", "buk", "metlife"];

/**
 * The machine's part of the facts (`machineFacts.ts`): what the setup wizard checks too. The npm packages are not
 * among them: this code runs on them, so `scripts/npm-lock-check.mjs` looks at them before it.
 */
export type MachineFacts = {
  platform: NodeJS.Platform;
  /** `process.versions.node` and the version `.nvmrc` names. */
  nodeVersion: string;
  wantedNodeVersion: string;
  has: {
    /** `better-sqlite3` loads in `server/`: npm may leave its install script unrun. */
    sqlite: boolean;
    qpdf: boolean;
    pdftotext: boolean;
    /** `ingest/python/.venv/bin/python`. */
    pythonEnv: boolean;
    /** The Lider BCI reader's own Python environment (`liderReaderState`). */
    liderReader: LiderReaderState;
    uv: boolean;
    chrome: boolean;
  };
  /** What `uv.lock` states and the Python environment lacks (`ingest/python/env_lock_check.py`); empty when they agree or none is built. */
  pythonEnvBehind: readonly string[];
};

export type StartFacts = MachineFacts & {
  repoRoot: string;
  /** `cfraser/setup.json`, or null when the wizard never ran. */
  setup: SetupConfig | null;
  /** Whether the copies that leave the machine are made (`backupsSkip`). */
  backups: boolean;
  /** `server/data/nw-tracker.db`: without it this start would be the first one. */
  databaseExists: boolean;
  env: NodeJS.ProcessEnv;
  /** Lider BCI's site waits for a person: nobody signed in here yet, or the session ended. */
  liderSignInNeeded: boolean;
  /** Whether nothing listens on each port yet. */
  portFree: { server: boolean; ingest: boolean };
  /** `client/dist` against the commit checked out: built for it, built for another, or not built. */
  clientBuild: "current" | "stale" | "missing";
  /** `client/dist` is a symlink: a checkout the home server's deploy manages. */
  clientDistIsLink: boolean;
};

export type ServiceSpec = {
  /** `server` or `ingest`: its name in the terminal and its log file's. */
  name: "server" | "ingest";
  label: string;
  cwd: string;
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  logFile: string;
};

export type StartPlan =
  | { ok: false; problems: string[] }
  | {
      ok: true;
      buildClient: boolean;
      /** Lider BCI is on and its reader is not current: this start installs it first. */
      buildLiderReader: boolean;
      /** In start order: the service listens before the server's scheduler first asks it for a run. */
      services: ServiceSpec[];
      url: string;
      healthUrl: string;
      feedUrl: string;
      sources: { on: SourceId[]; off: SourceId[] };
      backups: boolean;
      /** What waits for a person although everything can start. */
      waitsForYou: string[];
    };

const major = (version: string): string => version.replace(/^v/, "").split(".")[0] ?? "";

const liderOn = (setup: SetupConfig): boolean => setup.sources.lider?.enabled === true;
/** An outdated reader reads as it is, so without uv it is left alone; a missing one refuses the start. */
const buildsLiderReader = (facts: StartFacts, setup: SetupConfig): boolean =>
  liderOn(setup) && (facts.has.liderReader === "missing" || (facts.has.liderReader === "outdated" && facts.has.uv));

function runtimeProblems(facts: MachineFacts): string[] {
  const problems: string[] = [];
  if (major(facts.nodeVersion) !== major(facts.wantedNodeVersion)) {
    problems.push(`Node ${facts.nodeVersion} is running, and this needs Node ${facts.wantedNodeVersion} (.nvmrc). Fix: nvm install && nvm use`);
  }
  if (!facts.has.sqlite) {
    problems.push("The database module did not build (npm may skip its install script). Fix: (cd server/node_modules/better-sqlite3 && npx --yes node-gyp rebuild --release)");
  }
  return problems;
}

/** The tools to install; Chrome and uv only for the sources `setup` switches on. */
function toolProblems(facts: MachineFacts, setup: SetupConfig | null): string[] {
  const problems: string[] = [];
  const missingPdfTools = [facts.has.pdftotext ? null : "poppler", facts.has.qpdf ? null : "qpdf"].filter((t) => t !== null);
  if (missingPdfTools.length > 0) {
    problems.push(`The PDF tools are missing (${missingPdfTools.join(", ")}): every statement is a PDF. Fix: brew install ${missingPdfTools.join(" ")}`);
  }
  if (!facts.has.pythonEnv) {
    problems.push("The Python environment of the PDF parsers is not built. Fix: brew install uv && (cd ingest/python && uv sync --frozen)");
  } else if (facts.pythonEnvBehind.length > 0) {
    problems.push(`The Python environment is not the one ingest/python/uv.lock states (${facts.pythonEnvBehind.join("; ")}). Fix: (cd ingest/python && uv sync --frozen), with uv from brew install uv`);
  }
  if (setup === null) return problems;
  const chromeFor = CHROME_SOURCES.filter((source) => setup.sources[source]?.enabled === true);
  if (chromeFor.length > 0 && !facts.has.chrome) {
    problems.push(`Google Chrome is not installed, and these sources sign in through it: ${chromeFor.join(", ")}. Fix: brew install --cask google-chrome (or switch them off: npm run setup)`);
  }
  if (liderOn(setup) && facts.has.liderReader === "missing" && !facts.has.uv) {
    problems.push("uv is not installed, and it installs the reader of Lider BCI's site. Fix: brew install uv (or switch Lider off: npm run setup)");
  }
  return problems;
}

/** What this machine lacks for the app with `setup`'s sources on (null: no source), each with the command that fixes it. */
export function prerequisiteProblems(facts: MachineFacts, setup: SetupConfig | null): string[] {
  return [...runtimeProblems(facts), ...toolProblems(facts, setup)];
}

/** Every reason this machine cannot start, each with the command that fixes it; empty when it can. */
function problemsOf(facts: StartFacts, setup: SetupConfig): string[] {
  const problems = runtimeProblems(facts);
  if (facts.env.NW_TRACKER_TEST_DB?.trim()) {
    problems.push("NW_TRACKER_TEST_DB is set: npm start runs the real database, so unset it (a development server is npm run dev:server).");
  }
  if (facts.clientDistIsLink) {
    problems.push("client/dist is a link, as on a server deployed by scripts/server-deploy.sh: that installation is run by its LaunchAgents, not by npm start.");
  }
  if (!facts.portFree.server) problems.push(`Something already listens on port ${serverPort(facts.env)} (another npm start, a development server, or the LaunchAgent's server). Stop it first.`);
  if (!facts.portFree.ingest) problems.push(`Something already listens on port ${ingestPort(facts.env)} (another ingest service). Stop it first.`);
  return [...problems, ...toolProblems(facts, setup)];
}

function serverPort(env: NodeJS.ProcessEnv): number {
  return parsePort("PORT", env.PORT, DEFAULT_SERVER_PORT);
}

function ingestPort(env: NodeJS.ProcessEnv): number {
  return parsePort("INGEST_SERVICE_PORT", env.INGEST_SERVICE_PORT, DEFAULT_INGEST_SERVICE_PORT);
}

function sourcesBySwitch(setup: SetupConfig): { on: SourceId[]; off: SourceId[] } {
  const on = (s: SourceId): boolean => setup.sources[s]?.enabled === true;
  return { on: SOURCE_IDS.filter(on), off: SOURCE_IDS.filter((s) => !on(s)) };
}

/** What only a person can do for a start that works without it: an install that lacks its tool, a sign-in. Each with its command. */
function leftToAPerson(facts: StartFacts, setup: SetupConfig): string[] {
  if (!liderOn(setup)) return [];
  const lines: string[] = [];
  if (facts.has.liderReader === "outdated" && !facts.has.uv) {
    lines.push("What reads Lider BCI's site was installed from other versions, and uv, which installs the current ones, is missing: the site is read with it as it is. Fix: brew install uv, then npm start again");
  }
  if (facts.liderSignInNeeded) lines.push(`Lider BCI's site needs you to sign in, at this computer and in another terminal: ${LIDER_HAND_CHECK_COMMAND}`);
  return lines;
}

export function planStart(facts: StartFacts): StartPlan {
  if (facts.platform !== "darwin") {
    return { ok: false, problems: ["npm start runs on a Mac only, as the setup does: the passwords are in the macOS Keychain."] };
  }
  // Nothing else is looked at: without the answers there is nothing to start.
  if (facts.setup === null) {
    return { ok: false, problems: ["This installation is not set up yet. Run npm run setup first, then npm start."] };
  }
  const setup = facts.setup;
  const problems = problemsOf(facts, setup);
  if (problems.length > 0) return { ok: false, problems };

  const port = serverPort(facts.env);
  const feederPort = ingestPort(facts.env);
  const url = `http://127.0.0.1:${port}`;
  const tsx = path.join(facts.repoRoot, "node_modules", ".bin", "tsx");
  const logDir = path.join(facts.repoRoot, "cfraser");
  const services: ServiceSpec[] = [
    {
      name: "ingest",
      label: "ingest service (reads mail and sites)",
      cwd: path.join(facts.repoRoot, "ingest"),
      command: tsx,
      args: ["src/service/main.ts"],
      env: { ...facts.env, INGEST_SERVICE_PORT: String(feederPort), SERVER_URL: url },
      logFile: path.join(logDir, "ingest-service.log"),
    },
    {
      name: "server",
      label: "server (app, API, scheduler)",
      cwd: path.join(facts.repoRoot, "server"),
      command: tsx,
      args: ["src/index.ts"],
      env: {
        ...facts.env,
        PORT: String(port),
        // This machine only, whatever the shell or `.env` says.
        HOST: "127.0.0.1",
        DEMO_MODE: "0",
        SERVE_CLIENT_DIST: "1",
        BACKGROUND_JOBS_ENABLED: "1",
        INGEST_SCHEDULER_ENABLED: "1",
        INGEST_URL: `http://127.0.0.1:${feederPort}`,
      },
      logFile: path.join(logDir, "server.log"),
    },
  ];
  return {
    ok: true,
    buildClient: facts.clientBuild !== "current",
    buildLiderReader: buildsLiderReader(facts, setup),
    services,
    url,
    healthUrl: `${url}/api/health`,
    feedUrl: `${url}/api/activity/feed`,
    sources: sourcesBySwitch(setup),
    backups: facts.backups,
    waitsForYou: leftToAPerson(facts, setup),
  };
}

/**
 * What `npm start -- --check` prints: what a start would do here and every reason it cannot yet. It
 * says the setup's answers beside the problems, which the start itself leaves out when it refuses.
 */
export function startCheckLines(facts: StartFacts): string[] {
  const plan = planStart(facts);
  const lines = ["npm start, checked only: nothing was started, built or changed.", ""];
  if (facts.setup !== null) {
    const { on, off } = sourcesBySwitch(facts.setup);
    const port = (n: number, free: boolean): string => `${n} ${free ? "free" : "IN USE"}`;
    lines.push(
      `Sources on:  ${on.join(", ") || "none"}`,
      `Sources off: ${off.join(", ") || "none"}`,
      `Backups off this computer: ${facts.backups ? "on" : "off"}`,
      `Database: server/data/nw-tracker.db (${facts.databaseExists ? "on file" : "none yet: it would be created and the first import made"})`,
      `Ports: server ${port(serverPort(facts.env), facts.portFree.server)}, ingest service ${port(ingestPort(facts.env), facts.portFree.ingest)}`,
      `App build: ${facts.clientBuild === "current" ? "up to date" : `${facts.clientBuild}, it would be built first`}`,
      ...(buildsLiderReader(facts, facts.setup)
        ? [`Reader of Lider BCI's site: ${facts.has.liderReader === "missing" ? "not installed" : "installed from other versions"}, it would be installed first (Python packages and a browser are downloaded)`]
        : []),
      ""
    );
  }
  if (!plan.ok) {
    // Not set up yet: the setup asks for the same tools, so they are named here before it.
    const machine = facts.platform === "darwin" && facts.setup === null ? prerequisiteProblems(facts, null) : [];
    return [...lines, "It cannot start yet:", ...[...machine, ...plan.problems].map((p) => `  - ${p}`)];
  }
  return [...lines, "Everything it needs is here. It would start, in this order:", ...plan.services.map((s) => `  - ${s.label}; log: ${s.logFile}`), `  and serve the app on ${plan.url}`, ...plan.waitsForYou];
}
