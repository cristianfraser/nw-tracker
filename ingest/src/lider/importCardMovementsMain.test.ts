import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { resolveRepoRoot } from "../paths.js";
import { readStepResult, STEP_RESULT_ENV } from "../stepResult.js";

const NAMES = ["lider-card-movements-2097-01-01.json", "lider-card-movements-2097-01-02.json", "lider-card-movements-2097-01-03.json"];

it("a listing the server holds under the same name with other content holds back none of the later ones", async () => {
  const cfraser = fs.mkdtempSync(path.join(os.tmpdir(), "nw-lider-import-"));
  const dir = path.join(cfraser, "lider-card-feed");
  fs.mkdirSync(dir);
  for (const [i, name] of NAMES.entries()) {
    const file = { observed_at: `2097-01-0${i + 1}T01:02:03.000Z`, card_last4: "0001", national: { movimiento: [] }, international: null, balances: null };
    fs.writeFileSync(path.join(dir, name), JSON.stringify(file));
  }
  const sent: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += String(d)));
    req.on("end", () => {
      const { source } = JSON.parse(body) as { source: { ref: string } }; // json-ok: the client's own request
      sent.push(source.ref);
      const refused = source.ref === NAMES[1];
      const answer = refused ? { status: "conflict", message: "applied before with another payload", conflicts: [] } : { status: "applied", details: { cards: [], issuer_balances: { status: "absent" } } };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ kind: "card.unbilled_movements", schema_version: 1, retry: false, dry_run: false, ...answer }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { NW_INGEST_JOB_ID: _job, ...env } = process.env;
    const stepResult = path.join(cfraser, "step.json");
    const child = spawn(path.join(resolveRepoRoot(), "node_modules", ".bin", "tsx"), [path.join(resolveRepoRoot(), "ingest/src/lider/importCardMovementsMain.ts")], {
      env: { ...env, CFRASER_CSV_DIR: cfraser, SERVER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, [STEP_RESULT_ENV]: stepResult },
    });
    let output = "";
    child.stdout.on("data", (d: Buffer) => (output += String(d)));
    child.stderr.on("data", (d: Buffer) => (output += String(d)));
    const code = await new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
    expect(sent, output).toEqual(NAMES);
    expect(readStepResult(stepResult).problems).toEqual([expect.stringContaining(NAMES[1]!)]);
    expect(fs.readdirSync(dir).filter((n) => n.endsWith(".json"))).toEqual([NAMES[1]]);
    expect(code).toBe(1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(cfraser, { recursive: true, force: true });
  }
}, 30_000);
