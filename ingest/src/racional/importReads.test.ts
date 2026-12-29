import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { resolveRepoRoot } from "../paths.js";

/** The import as a process over two staged reads: the server sets aside a row of the first and finds a problem in the second. */
it("a row set aside is noticed although another read of the run has a problem", async () => {
  const cfraser = fs.mkdtempSync(path.join(os.tmpdir(), "nw-racional-import-"));
  const dir = path.join(cfraser, "racional-movements");
  fs.mkdirSync(dir);
  const row = { title: "Intereses", amount: "US$0,05", day: "01/03", occurred_on: "2097-03-01" };
  for (const day of ["02", "03"]) fs.writeFileSync(path.join(dir, `movements-2097-03-${day}T01-00-00.json`), JSON.stringify([row]));
  const result = path.join(cfraser, "result.json");
  let sent = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      sent += 1;
      const problems = sent === 1 ? [] : ["vitest: the ledger disagrees"];
      const set_aside = sent === 1 ? [{ occurred_on: "2097-03-01", kind: "buy", title: "Compra ZZTEST", reason: "vitest: not opened" }] : undefined;
      const details = { movements: [], movements_blocked: sent === 1, inserted: 0, duplicates: 0, breakdowns_written: 0, set_aside, problems, clean: false, clean_through: null };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ kind: "broker.movements", schema_version: 1, status: "applied", retry: false, dry_run: false, details }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { NW_INGEST_JOB_ID: _job, ...env } = process.env;
    const child = spawn(path.join(resolveRepoRoot(), "node_modules", ".bin", "tsx"), [path.join(resolveRepoRoot(), "ingest/src/racional/importReadsMain.ts"), "--apply"], {
      env: { ...env, CFRASER_CSV_DIR: cfraser, NW_INGEST_STEP_RESULT: result, SERVER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    });
    let output = "";
    child.stdout.on("data", (d: Buffer) => (output += String(d)));
    child.stderr.on("data", (d: Buffer) => (output += String(d)));
    const code = await new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
    expect(code, output).toBe(1);
    expect(sent).toBe(2);
    const told = JSON.parse(fs.readFileSync(result, "utf8")) as { keyed_notices?: { notices: { key: string }[] } }; // json-ok: the command's own report
    expect(told.keyed_notices?.notices.map((n) => n.key), output).toEqual(["ingest-notice:racional-unread:racional"]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(cfraser, { recursive: true, force: true });
  }
}, 30_000);
