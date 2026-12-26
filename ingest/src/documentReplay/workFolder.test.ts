import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { inWorkFolder } from "./workFolder.js";

let root: string;
beforeEach(() => (root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nw-work-folder-test-")))));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it("is the owner's alone and gone when the work ends or throws, unless kept", async () => {
  let dir = "";
  const look = async (d: string) => {
    dir = d;
    return fs.statSync(d).mode & 0o777;
  };
  expect(await inWorkFolder(false, look)).toBe(0o700);
  expect(fs.existsSync(dir)).toBe(false);
  await expect(inWorkFolder(false, async (d) => look(d).then(() => Promise.reject(new Error("no"))))).rejects.toThrow("no");
  expect(fs.existsSync(dir)).toBe(false);
  await inWorkFolder(true, look);
  expect(fs.existsSync(dir)).toBe(true);
  fs.rmSync(dir, { recursive: true });
});

it("is gone when a signal stops the replay, with the processes it started", async () => {
  const script = path.join(root, "stopped.mts");
  fs.writeFileSync(
    script,
    `import { spawn } from "node:child_process";
import { inWorkFolder } from ${JSON.stringify(path.join(import.meta.dirname, "workFolder.ts"))};
await inWorkFolder(false, async (dir) => {
  const child = spawn("/bin/sleep", ["60"], { cwd: dir, detached: true, stdio: "ignore" });
  console.log(JSON.stringify({ dir, pid: child.pid }));
  await new Promise((r) => setTimeout(r, 60_000));
});
`
  );
  const replay = spawn(process.execPath, ["--import", "tsx", script], { cwd: path.join(import.meta.dirname, "..", ".."), env: { ...process.env, TMPDIR: root }, stdio: ["ignore", "pipe", "inherit"] });
  const ended = new Promise((resolve) => replay.once("exit", resolve));
  const line = await new Promise<string>((resolve) => replay.stdout.once("data", (b: Buffer) => resolve(b.toString("utf8"))));
  // json-ok: printed by the script above
  const { dir, pid } = JSON.parse(line) as { dir: string; pid: number };
  expect(path.dirname(dir)).toBe(root);
  replay.kill("SIGTERM");
  expect(await ended).toBe(143);
  expect(fs.existsSync(dir)).toBe(false);
  await expect.poll(() => { try { return process.kill(pid, 0); } catch { return false; } }, { timeout: 10_000 }).toBe(false);
}, 30_000);
