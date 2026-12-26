import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sandboxProfile } from "./sandbox.js";

let dir: string;
beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-walls-test-"))));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A process that serves one page to itself, then tries to leave. 192.0.2.1 is reserved for documentation: no host has it. */
const TRY = `
const net = require("node:net"), http = require("node:http");
const s = http.createServer((q, r) => r.end("own")).listen(Number(process.env.NW_REPLAY_SERVER_PORT), "127.0.0.1", async () => {
  const at = async (url) => fetch(url).then((r) => r.text(), (e) => e.cause?.code ?? e.code ?? e.message);
  console.log(JSON.stringify([await at("http://127.0.0.1:" + process.env.NW_REPLAY_SERVER_PORT), await at("http://192.0.2.1/"), await at("http://127.0.0.1:" + process.env.OTHER_PORT)]));
  process.exit(0);
});`;
const PORT = 20_000 + (process.pid % 30_000);

describe("the network guard", () => {
  it("lets the replay's own server through, refuses the rest and writes it down", () => {
    const log = path.join(dir, "blocked.log");
    const r = spawnSync(process.execPath, ["--import", path.join(import.meta.dirname, "networkGuard.mjs"), "-e", TRY], {
      env: { PATH: process.env.PATH, NW_REPLAY_BLOCKED_LOG: log, NW_REPLAY_SERVER_PORT: String(PORT), OTHER_PORT: String(PORT + 1) },
      encoding: "utf8",
    });
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe('["own","EREPLAYBLOCKED","EREPLAYBLOCKED"]');
    const lines = fs.readFileSync(log, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("connection to 192.0.2.1:80");
  });
});

describe.runIf(fs.existsSync("/usr/bin/sandbox-exec"))("the kernel's wall", () => {
  it("refuses other addresses and ports, and writes outside the work folder", () => {
    const work = path.join(dir, "work");
    const kept = path.join(dir, "kept");
    fs.mkdirSync(work);
    fs.mkdirSync(kept);
    fs.writeFileSync(path.join(kept, "secret"), "s");
    const profile = path.join(dir, "wall.sb");
    fs.writeFileSync(profile, sandboxProfile({ serverPort: PORT, workDir: work, readOnly: [dir], unreadable: [path.join(kept, "secret")] }));
    const inside = (...command: string[]) =>
      spawnSync("/usr/bin/sandbox-exec", ["-f", profile, ...command], { env: { PATH: process.env.PATH, NW_REPLAY_SERVER_PORT: String(PORT), OTHER_PORT: String(PORT + 1) }, encoding: "utf8" });
    expect(inside(process.execPath, "-e", TRY).stdout.trim()).toBe('["own","EPERM","EPERM"]');
    expect(inside("/usr/bin/touch", path.join(work, "a")).status).toBe(0);
    expect(inside("/usr/bin/touch", path.join(kept, "a")).status).not.toBe(0);
    expect(inside("/bin/cat", path.join(kept, "secret")).status).not.toBe(0);
    expect(inside("/usr/bin/security", "help").status).not.toBe(0);
  });
});
