import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRepoRoot } from "../paths.js";
import { readPendingCartolas, writePendingCartolas, type PendingCartola } from "../santander/cartolaPending.js";
import { PENDING_LIMIT_DAYS } from "../pendingLimit.js";
import { readStepResult, type StepResult } from "../stepResult.js";

/** The pipeline as a process, over an empty `cfraser/` (but for what `fill` puts there) and a server that answers the tasks. */
async function runPipeline(
  checkOk: boolean,
  opts: { fill?: (cfraser: string) => void; args?: string[]; ingest?: object } = {}
): Promise<{ code: number | null; tasks: string[]; output: string; result: StepResult; pending: PendingCartola[] }> {
  const cfraser = fs.mkdtempSync(path.join(os.tmpdir(), "nw-pipeline-"));
  opts.fill?.(cfraser);
  const resultFile = path.join(cfraser, "step-result.json");
  const tasks: string[] = [];
  const server = http.createServer((req, res) => {
    const task = path.basename(req.url ?? "");
    tasks.push(task);
    req.resume();
    res.setHeader("content-type", "application/json");
    if (opts.ingest && !req.url?.includes("/tasks/")) return void res.end(JSON.stringify(opts.ingest));
    res.end(JSON.stringify({ task, ok: task === "synthetic_cc_payments_check" ? checkOk : true, report: [`vitest ${task}`] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { NW_INGEST_JOB_ID: _job, NW_INGEST_STEP_RESULT: _result, ...env } = process.env;
    const child = spawn(path.join(resolveRepoRoot(), "node_modules", ".bin", "tsx"), [path.join(resolveRepoRoot(), "ingest/src/inbox/pipelineMain.ts"), "--skip-organize", ...(opts.args ?? [])], {
      env: { ...env, NW_INGEST_STEP_RESULT: resultFile, CFRASER_CSV_DIR: cfraser, CFRASER_INBOX_DIR: path.join(cfraser, "inbox"), SERVER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    });
    let output = "";
    child.stdout.on("data", (d: Buffer) => (output += String(d)));
    child.stderr.on("data", (d: Buffer) => (output += String(d)));
    const code = await new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
    return { code, tasks, output, result: readStepResult(resultFile), pending: readPendingCartolas("foreign-checking", path.join(cfraser, ".cartola-pending.json")) };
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

  describe("with a foreign account's cartola", () => {
    const DOCUMENT = "vitest me.pdf";
    const SINCE = "2036-02-01T00:00:00.000Z";
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const send = (status: "waiting" | "refused" | "imported", parse_status = "ok", since = SINCE) =>
      runPipeline(true, {
        args: ["--skip-checking-pdf-parse"],
        fill: (cfraser) => {
          writePendingCartolas("foreign-checking", [{ document: DOCUMENT, since, status: "not_sent", problems: [] }], path.join(cfraser, ".cartola-pending.json"));
          const cartola = {
            source_file: DOCUMENT, account_number: "990000000033", cartola_no: "1", period_from: "2035-12-31", period_to: "2036-01-31",
            opening_balance: 0, closing_balance: 0, days: [], parse_status, parse_error: parse_status === "ok" ? null : "vitest unreadable",
          };
          fs.writeFileSync(path.join(cfraser, "foreign-checking-cartolas-from-pdf.json"), JSON.stringify({ generated_at: "2036-02-01T00:00:00Z", pdfs_dir: cfraser, cartolas: [cartola] }));
        },
        ingest: {
          kind: "bank_account.foreign_statements",
          schema_version: 1,
          status: "applied",
          retry: false,
          dry_run: false,
          details: {
            account_id: null,
            files: [{ file: `pdf:${DOCUMENT}`, period_month: "2036-01", status, movements_parsed: 0, movements_imported: 0, movements_confirmed: 0, error: null, problems: status === "imported" ? [] : ["vitest reason"] }],
            report: [],
          },
        },
      });

    it("passes when it waits for another document, which stays pending under its notice", async () => {
      const { code, output, result, pending } = await send("waiting");
      expect(code, output).toBe(0);
      expect(result.problems).toBeUndefined();
      expect(result.keyed_notices?.notices.map((n) => n.text)).toEqual([expect.stringContaining("(waiting): vitest reason")]);
      expect(pending).toMatchObject([{ document: DOCUMENT, status: "waiting", since: "2036-02-01T00:00:00.000Z" }]);
    }, 30_000);

    it("fails once it has waited past the limit, saying what is missing, until the evidence arrives", async () => {
      const inside = await send("waiting", "ok", daysAgo(PENDING_LIMIT_DAYS - 1));
      expect(inside.code, inside.output).toBe(0);
      expect(inside.result.problems).toBeUndefined();

      const since = daysAgo(PENDING_LIMIT_DAYS + 1);
      const past = await send("waiting", "ok", since);
      expect(past.code, past.output).toBe(1);
      expect(past.result.problems).toEqual([expect.stringMatching(new RegExp(`^${DOCUMENT}: waiting since ${since.slice(0, 10)}.*vitest reason`))]);
      expect(past.pending).toMatchObject([{ document: DOCUMENT, status: "waiting", since }]);

      const settled = await send("imported", "ok", since);
      expect(settled.code, settled.output).toBe(0);
      expect(settled.result.problems).toBeUndefined();
      expect(settled.result.keyed_notices).toMatchObject({ families: expect.arrayContaining(["cartola-pending"]), notices: [] });
      expect(settled.pending).toEqual([]);
    }, 90_000);

    it("fails when the server refuses it, and when it cannot be read", async () => {
      const refused = await send("refused");
      expect(refused.code, refused.output).toBe(1);
      expect(refused.result.problems).toEqual([expect.stringContaining("vitest reason")]);
      const unreadable = await send("waiting", "error");
      expect(unreadable.code, unreadable.output).toBe(1);
      expect(unreadable.result.problems).toEqual([expect.stringContaining("vitest unreadable")]);
      expect(unreadable.pending).toMatchObject([{ document: DOCUMENT, status: "parse_error" }]);
    }, 60_000);
  });
});
