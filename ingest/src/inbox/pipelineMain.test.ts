import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRepoRoot } from "../paths.js";

/** The pipeline as a process, over an empty `cfraser/` and a server that answers the tasks. */
async function runPipeline(checkOk: boolean): Promise<{ code: number | null; tasks: string[]; output: string }> {
  const cfraser = fs.mkdtempSync(path.join(os.tmpdir(), "nw-pipeline-"));
  const tasks: string[] = [];
  const server = http.createServer((req, res) => {
    const task = path.basename(req.url ?? "");
    tasks.push(task);
    req.resume();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ task, ok: task === "synthetic_cc_payments_check" ? checkOk : true, report: [`vitest ${task}`] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { NW_INGEST_JOB_ID: _job, NW_INGEST_STEP_RESULT: _result, ...env } = process.env;
    const child = spawn(path.join(resolveRepoRoot(), "node_modules", ".bin", "tsx"), [path.join(resolveRepoRoot(), "ingest/src/inbox/pipelineMain.ts"), "--skip-organize"], {
      env: { ...env, CFRASER_CSV_DIR: cfraser, CFRASER_INBOX_DIR: path.join(cfraser, "inbox"), SERVER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    });
    let output = "";
    child.stdout.on("data", (d: Buffer) => (output += String(d)));
    child.stderr.on("data", (d: Buffer) => (output += String(d)));
    const code = await new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
    return { code, tasks, output };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(cfraser, { recursive: true, force: true });
  }
}

describe("the inbox pipeline", () => {
  it("an overdue synthesized payment fails the run at the end, after the steps below it", async () => {
    const { code, tasks, output } = await runPipeline(false);
    expect(tasks, output).toEqual(["synthetic_cc_payments_check", "synthetic_retiros_check", "cc_payment_mirrors"]);
    expect(output).toContain("Import cuenta vista cartolas");
    expect(output).toContain("Import grocery receipts");
    expect(output).toContain("=== import:cfraser-inbox done ===");
    expect(code).toBe(1);
  }, 30_000);

  it("passes when every step does", async () => {
    const { code, output } = await runPipeline(true);
    expect(code, output).toBe(0);
  }, 30_000);
});
