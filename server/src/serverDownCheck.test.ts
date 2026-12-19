import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/**
 * scripts/server-down-check.sh, the deploy agent's `server-down` check, run as the agent runs it:
 * bash and sqlite3 against a database of its own (a synthetic `app_messages`), with a stand-in
 * health endpoint and the clock given by NW_SERVER_DOWN_NOW.
 */

const run = promisify(execFile);
const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/server-down-check.sh");
const T0 = 4_102_444_800; // 2100-01-01T00:00:00Z, in epoch seconds

let dir = "";
let dbPath = "";
let statePath = "";
let healthy: http.Server;
let healthyUrl = "";
let downUrl = "";
type Push = { topic: string; title: string; priority: number };
let pushes: Push[] = [];
let ntfy: Record<string, string> = {};

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-server-down-"));
  healthy = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf8")));
    req.on("end", () => {
      // The same stand-in plays the ntfy relay (scripts/notify.sh posts to its root).
      if (req.method === "POST") pushes.push(JSON.parse(body) as Push); // json-ok: the stub reading what the script sent
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => healthy.listen(0, "127.0.0.1", resolve));
  healthyUrl = `http://127.0.0.1:${(healthy.address() as AddressInfo).port}`;
  // A port nothing listens on: a server that was there and is gone.
  const gone = http.createServer();
  await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
  downUrl = `http://127.0.0.1:${(gone.address() as AddressInfo).port}`;
  await new Promise<void>((resolve) => gone.close(() => resolve()));
});

afterAll(async () => {
  await new Promise<void>((resolve) => healthy.close(() => resolve()));
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  pushes = [];
  ntfy = {};
  dbPath = path.join(dir, `messages-${Math.random().toString(36).slice(2)}.db`);
  statePath = path.join(dir, `state-${Math.random().toString(36).slice(2)}`);
  const db = new Database(dbPath);
  db.exec(
    `CREATE TABLE app_messages (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       kind TEXT NOT NULL,
       created_at TEXT NOT NULL DEFAULT (datetime('now')),
       read_at TEXT,
       title TEXT NOT NULL,
       body TEXT NOT NULL,
       condition_key TEXT,
       resolved_at TEXT,
       job_id INTEGER,
       resolved_by TEXT
     )`
  );
  db.close();
});

async function check(api: string, nowS: number, dry = false): Promise<string> {
  const { stdout } = await run("bash", [script, ...(dry ? ["--dry-run"] : [])], {
    env: {
      ...process.env,
      NW_SERVER_DOWN_DB: dbPath,
      NW_SERVER_DOWN_STATE: statePath,
      NW_SERVER_DOWN_API: api,
      NW_SERVER_DOWN_NOW: String(nowS),
      NW_SERVER_DOWN_AFTER_S: "600",
      // No real .env and no topic from this process: pushes go to the stand-in only when a test says so.
      NW_ENV_FILE: path.join(dir, "no-such-env"),
      NTFY_TOPIC: "",
      NTFY_SERVER: "",
      ...ntfy,
    },
  });
  return stdout.trim();
}

type Row = { title: string; condition_key: string; resolved_at: string | null; resolved_by: string | null };

function rows(): Row[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    // sql-rows-ok: the test's own database, not the app's
    return db.prepare(`SELECT title, condition_key, resolved_at, resolved_by FROM app_messages ORDER BY id`).all() as Row[];
  } finally {
    db.close();
  }
}

describe("scripts/server-down-check.sh", () => {
  it("raises server-down once the server has not answered for 10 minutes, once, and resolves it at the first healthy answer", async () => {
    expect(await check(downUrl, T0)).toMatch(/does not answer/);
    expect(fs.readFileSync(statePath, "utf8").trim()).toBe(String(T0));
    expect(await check(downUrl, T0 + 540)).toBe("");
    expect(rows()).toEqual([]);
    expect(await check(downUrl, T0 + 600)).toMatch(/^Raised server-down/);
    expect(await check(downUrl, T0 + 780)).toBe("");
    expect(rows()).toEqual([{ title: "Server not answering", condition_key: "server-down", resolved_at: null, resolved_by: null }]);
    expect(await check(healthyUrl, T0 + 960)).toMatch(/^Resolved server-down/);
    expect(rows()).toEqual([
      { title: "Server not answering", condition_key: "server-down", resolved_at: expect.any(String), resolved_by: "check" },
    ]);
    expect(fs.existsSync(statePath)).toBe(false);
  });

  it("pushes a title on raise and on resolve, and nothing in between or on a dry run", async () => {
    ntfy = { NTFY_TOPIC: "push_test_topic", NTFY_SERVER: healthyUrl };
    await check(downUrl, T0);
    await check(downUrl, T0 + 700, true);
    expect(pushes).toEqual([]);
    await check(downUrl, T0 + 600);
    await check(downUrl, T0 + 780);
    expect(pushes).toEqual([{ topic: "push_test_topic", title: "Server not answering", priority: 5 }]);
    await check(healthyUrl, T0 + 960);
    await check(healthyUrl, T0 + 1020);
    expect(pushes.map((p) => p.title)).toEqual(["Server not answering", "Server answering again"]);
  });

  it("starts the clock again after a healthy answer: two short outages raise nothing", async () => {
    await check(downUrl, T0);
    await check(healthyUrl, T0 + 300);
    await check(downUrl, T0 + 420);
    expect(await check(downUrl, T0 + 900)).toBe("");
    expect(rows()).toEqual([]);
  });

  it("with --dry-run says what it would do and changes nothing", async () => {
    expect(await check(downUrl, T0, true)).toMatch(/^Would note/);
    expect(fs.existsSync(statePath)).toBe(false);
    fs.writeFileSync(statePath, `${T0}\n`);
    expect(await check(downUrl, T0 + 700, true)).toMatch(/^Would raise server-down/);
    expect(rows()).toEqual([]);
    expect(await check(healthyUrl, T0 + 800, true)).toBe("");
    expect(fs.existsSync(statePath)).toBe(true);
  });
});
