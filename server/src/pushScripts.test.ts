import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/**
 * scripts/notify.sh and scripts/heartbeat.sh (docs/push-alerts-plan.md P1, P2), run as the agents
 * run them, against a stand-in server on 127.0.0.1 that plays both /api/health and the ntfy and
 * healthchecks endpoints. Each run gets a bare environment and an env file of its own, so no real
 * `.env` (or NTFY_TOPIC / HEARTBEAT_URL in this process) can reach a real relay.
 */

const run = promisify(execFile);
const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts");

type Hit = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };

let dir = "";
let stub: http.Server;
let base = "";
let hits: Hit[] = [];
/** What the stand-in answers: the health body and the push/ping status. */
let health: { status: number; body: string } = { status: 200, body: JSON.stringify({ ok: true }) };
let pushStatus = 200;
let demoHealth: { status: number; body: string } = { status: 200, body: JSON.stringify({ ok: true }) };
let envFile = "";
let statePath = "";
let gapPath = "";
let demoStatePath = "";
/** Status the stand-in answers to a gap report. */
let outageStatus = 200;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-push-scripts-"));
  stub = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf8")));
    req.on("end", () => {
      hits.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      if (req.url === "/api/health" || req.url === "/demo/api/health") {
        const answer = req.url === "/api/health" ? health : demoHealth;
        res.writeHead(answer.status, { "content-type": "application/json" });
        res.end(answer.body);
        return;
      }
      if (req.url === "/api/ingest/server-outages") {
        res.writeHead(outageStatus);
        res.end("{}");
        return;
      }
      res.writeHead(pushStatus);
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => stub.close(() => resolve()));
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  hits = [];
  health = { status: 200, body: JSON.stringify({ ok: true, commit: "abc" }) };
  demoHealth = { status: 200, body: JSON.stringify({ ok: true }) };
  pushStatus = 200;
  outageStatus = 200;
  const tag = Math.random().toString(36).slice(2);
  envFile = path.join(dir, `env-${tag}`);
  statePath = path.join(dir, `heartbeat-state-${tag}`);
  gapPath = path.join(dir, `heartbeat-gap-${tag}`);
  demoStatePath = path.join(dir, `demo-heartbeat-state-${tag}`);
  fs.writeFileSync(envFile, "");
});

async function script(name: string, args: string[], env: Record<string, string> = {}) {
  const { stdout, stderr } = await run("bash", [path.join(scriptsDir, name), ...args], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: os.tmpdir(),
      NW_ENV_FILE: envFile,
      NW_HEALTH_URL: `${base}/api/health`,
      NW_HEARTBEAT_STATE: statePath,
      NW_HEARTBEAT_GAP_STATE: gapPath,
      NW_DEMO_HEARTBEAT_STATE: demoStatePath,
      ...env,
    },
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

function pushes(): Hit[] {
  return hits.filter((h) => h.url !== "/api/health" && h.url !== "/demo/api/health" && h.url !== "/api/ingest/server-outages");
}

describe("scripts/notify.sh", () => {
  it("does nothing without NTFY_TOPIC", async () => {
    expect(await script("notify.sh", ["Deploy failed: abc"], { NTFY_SERVER: base })).toEqual({ stdout: "", stderr: "" });
    expect(hits).toEqual([]);
  });

  it("publishes the title only, as JSON to the server's root, with no click URL", async () => {
    await script("notify.sh", ['Tests failed: "abc" \\ «no» (not deployed)\nsecond'], { NTFY_TOPIC: "push_test_topic", NTFY_SERVER: base });
    expect(pushes()).toHaveLength(1);
    const hit = pushes()[0];
    expect(hit?.method).toBe("POST");
    expect(hit?.url).toBe("/");
    expect(hit?.headers["click"]).toBeUndefined();
    expect(hit?.headers["title"]).toBeUndefined();
    expect(JSON.parse(hit?.body ?? "")).toEqual({ topic: "push_test_topic", title: 'Tests failed: "abc" \\ «no» (not deployed)second', priority: 4 }); // json-ok: the stub reading what the script sent
  });

  it("reads the topic and server from the env file, and takes a priority", async () => {
    fs.writeFileSync(envFile, `OTHER=1\nNTFY_TOPIC="from_file"\nNTFY_SERVER=${base}\n`);
    await script("notify.sh", ["Server answering again", "3"]);
    expect(JSON.parse(pushes()[0]?.body ?? "")).toEqual({ topic: "from_file", title: "Server answering again", priority: 3 }); // json-ok: the stub reading what the script sent
  });

  it("exits 0 when the relay refuses, with one stderr line naming neither topic nor URL", async () => {
    pushStatus = 500;
    const out = await script("notify.sh", ["x"], { NTFY_TOPIC: "secret_topic", NTFY_SERVER: base });
    expect(out.stderr).toMatch(/^notify: push not sent \(curl exit 22\)$/);
    expect(out.stderr).not.toContain("secret_topic");
  });

  it("refuses a topic ntfy would not take, sending nothing", async () => {
    const out = await script("notify.sh", ["x"], { NTFY_TOPIC: 'bad"topic', NTFY_SERVER: base });
    expect(out.stderr).toMatch(/not a valid ntfy topic/);
    expect(hits).toEqual([]);
  });
});

describe("scripts/heartbeat.sh", () => {
  it("does nothing at all without HEARTBEAT_URL, not even the health check", async () => {
    expect(await script("heartbeat.sh", [])).toEqual({ stdout: "", stderr: "" });
    expect(hits).toEqual([]);
  });

  it("pings while the server is healthy, with one log line per state change", async () => {
    const env = { HEARTBEAT_URL: `${base}/ping/check-uuid` };
    expect((await script("heartbeat.sh", [], env)).stdout).toMatch(/answers \/api\/health; pinging/);
    expect((await script("heartbeat.sh", [], env)).stdout).toBe("");
    expect(pushes().map((h) => h.url)).toEqual(["/ping/check-uuid", "/ping/check-uuid"]);
  });

  it("does not ping when health is down or not ok, and says so once", async () => {
    fs.writeFileSync(envFile, `HEARTBEAT_URL=${base}/ping/check-uuid\n`);
    health = { status: 200, body: JSON.stringify({ ok: false }) };
    expect((await script("heartbeat.sh", [])).stdout).toMatch(/does not answer \/api\/health: no ping/);
    health = { status: 503, body: JSON.stringify({ ok: true }) };
    expect((await script("heartbeat.sh", [])).stdout).toBe("");
    expect(pushes()).toEqual([]);
    health = { status: 200, body: JSON.stringify({ ok: true }) };
    expect((await script("heartbeat.sh", [])).stdout).toMatch(/pinging/);
    expect(pushes()).toHaveLength(1);
  });

  it("exits 0 when the ping fails, logging it once", async () => {
    pushStatus = 500;
    const env = { HEARTBEAT_URL: `${base}/ping/check-uuid` };
    const out = await script("heartbeat.sh", [], env);
    expect(out.stdout).toMatch(/heartbeat ping failed/);
    expect(out.stdout).not.toContain("check-uuid");
    expect((await script("heartbeat.sh", [], env)).stdout).toBe("");
  });
});

describe("scripts/heartbeat.sh — the demo part", () => {
  const demoEnv = () => ({ DEMO_HEALTH_URL: `${base}/demo/api/health`, DEMO_HEARTBEAT_URL: `${base}/ping/demo-check` });
  const pings = () => pushes().map((h) => h.url);

  it("pings the demo check on a healthy demo, with no local URLs set, and logs once per state change", async () => {
    expect((await script("heartbeat.sh", [], demoEnv())).stdout).toMatch(/demo answers .*pinging the demo heartbeat/);
    expect((await script("heartbeat.sh", [], demoEnv())).stdout).toBe("");
    expect(pings()).toEqual(["/ping/demo-check", "/ping/demo-check"]);
    // The local server is not asked: HEARTBEAT_URL is unset.
    expect(hits.some((h) => h.url === "/api/health")).toBe(false);
  });

  it("does not ping when the demo is down or not ok, whatever the local server does", async () => {
    const env = { ...demoEnv(), HEARTBEAT_URL: `${base}/ping/local-check` };
    demoHealth = { status: 200, body: JSON.stringify({ ok: false }) };
    expect((await script("heartbeat.sh", [], env)).stdout).toMatch(/demo does not answer/);
    demoHealth = { status: 502, body: "" };
    expect((await script("heartbeat.sh", [], env)).stdout).toBe("");
    // The local part went on beside the failing demo.
    expect(pings()).toEqual(["/ping/local-check", "/ping/local-check"]);
  });

  it("pings the demo while the local server is down", async () => {
    health = { status: 503, body: "" };
    const out = await script("heartbeat.sh", [], { ...demoEnv(), HEARTBEAT_URL: `${base}/ping/local-check` });
    expect(out.stdout).toMatch(/does not answer \/api\/health: no ping/);
    expect(out.stdout).toMatch(/pinging the demo heartbeat/);
    expect(pings()).toEqual(["/ping/demo-check"]);
  });

  it("needs both demo URLs, and never prints either", async () => {
    await script("heartbeat.sh", [], { DEMO_HEALTH_URL: `${base}/demo/api/health` });
    await script("heartbeat.sh", [], { DEMO_HEARTBEAT_URL: `${base}/ping/demo-check` });
    expect(hits).toEqual([]);
    pushStatus = 500;
    const out = await script("heartbeat.sh", [], demoEnv());
    expect(out.stdout).toMatch(/demo heartbeat ping failed/);
    expect(out.stdout).not.toContain("demo-check");
  });
});

describe("scripts/heartbeat.sh — gap reports", () => {
  const T0 = 1_800_000_000;
  const env = (now: number, extra: Record<string, string> = {}) => ({ HEARTBEAT_URL: `${base}/ping/local-check`, NW_HEARTBEAT_NOW: String(now), ...extra });
  const reports = () => hits.filter((h) => h.url === "/api/ingest/server-outages").map((h) => JSON.parse(h.body) as { from_at: number; to_at: number }); // json-ok: the stub reading what the script sent

  it("reports a gap of more than five minutes at the first healthy answer after it, once", async () => {
    await script("heartbeat.sh", [], env(T0));
    await script("heartbeat.sh", [], env(T0 + 60));
    expect(reports()).toEqual([]);
    const out = await script("heartbeat.sh", [], env(T0 + 60 + 301));
    expect(out.stdout).toMatch(/answers again after a gap/);
    expect(reports()).toEqual([{ from_at: T0 + 60, to_at: T0 + 361 }]);
    await script("heartbeat.sh", [], env(T0 + 420));
    expect(reports()).toHaveLength(1);
  });

  it("does not report a gap of five minutes or less (a deploy's restart), nor the first run", async () => {
    await script("heartbeat.sh", [], env(T0));
    await script("heartbeat.sh", [], env(T0 + 300));
    expect(reports()).toEqual([]);
  });

  it("counts unhealthy runs in between as part of the gap", async () => {
    await script("heartbeat.sh", [], env(T0));
    health = { status: 503, body: "" };
    await script("heartbeat.sh", [], env(T0 + 120));
    await script("heartbeat.sh", [], env(T0 + 240));
    health = { status: 200, body: JSON.stringify({ ok: true }) };
    await script("heartbeat.sh", [], env(T0 + 400));
    expect(reports()).toEqual([{ from_at: T0, to_at: T0 + 400 }]);
  });

  it("keeps a report the server did not accept and sends it again at the next run, once accepted", async () => {
    await script("heartbeat.sh", [], env(T0));
    outageStatus = 500;
    expect((await script("heartbeat.sh", [], env(T0 + 1000))).stdout).toMatch(/not accepted/);
    expect(reports()).toHaveLength(1);
    outageStatus = 200;
    await script("heartbeat.sh", [], env(T0 + 1060));
    expect(reports()).toEqual([
      { from_at: T0, to_at: T0 + 1000 },
      { from_at: T0, to_at: T0 + 1000 },
    ]);
    await script("heartbeat.sh", [], env(T0 + 1120));
    expect(reports()).toHaveLength(2);
  });

  it("drops a report the server refuses as invalid (400), sends the token from the env file and never prints it", async () => {
    fs.writeFileSync(envFile, "INGEST_TOKEN=secret-ingest-token\n");
    await script("heartbeat.sh", [], env(T0));
    outageStatus = 400;
    const out = await script("heartbeat.sh", [], env(T0 + 1000));
    expect(out.stdout).not.toContain("secret-ingest-token");
    expect(out.stdout).not.toMatch(/not accepted/);
    const hit = hits.find((h) => h.url === "/api/ingest/server-outages");
    expect(hit?.headers.authorization).toBe("Bearer secret-ingest-token");
    outageStatus = 200;
    await script("heartbeat.sh", [], env(T0 + 1060));
    expect(reports()).toHaveLength(1);
  });
});
