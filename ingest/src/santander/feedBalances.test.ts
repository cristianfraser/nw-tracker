import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRepoRoot } from "../paths.js";

const NAMES = ["card-movements-2097-01-01.json", "card-movements-2097-01-02.json", "card-movements-2097-01-03.json"];

/** The import as a process over three staged feeds and a server that takes the first card feed and answers `refusal` to the second. */
async function importFeeds(refusal: { status: number; body: object }, args: string[] = []): Promise<{ code: number | null; sent: string[]; output: string }> {
  const cfraser = fs.mkdtempSync(path.join(os.tmpdir(), "nw-feed-balances-"));
  const dir = path.join(cfraser, "santander-movements");
  fs.mkdirSync(dir);
  for (const [i, name] of NAMES.entries()) {
    const at = `2097-01-0${i + 1}T01:02:03.000Z`;
    const row = { NUMEROCONTRATO: "005199990001", AGRUPACIONCOMERCIAL: "CCC", CODIGOMONEDA: "USD", MONTODISPONIBLE: "000000000000001000", GLOSACORTA: "VITEST", GLOSAESTADO: "ACTIVA" };
    fs.writeFileSync(path.join(dir, name), JSON.stringify({ fetchedAt: at, slides: [], accounts: { observedAt: at, rows: [row] } }));
  }
  const sent: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += String(d)));
    req.on("end", () => {
      const kind = path.basename(req.url ?? "");
      const { source } = JSON.parse(body) as { source: { ref: string } }; // json-ok: the client's own request
      sent.push(`${kind} ${source.ref.slice(-7, -5)}`);
      res.setHeader("content-type", "application/json");
      if (kind === "card.unbilled_movements" && source.ref === NAMES[1]) {
        res.statusCode = refusal.status;
        return void res.end(JSON.stringify(refusal.body));
      }
      const details = kind === "bank_account.balances" ? { recorded: 1, known: [], unknown: [] } : { cards: [], issuer_balances: { status: "absent" } };
      res.end(JSON.stringify({ kind, schema_version: 1, status: "applied", retry: false, dry_run: false, details }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { NW_INGEST_JOB_ID: _job, NW_INGEST_STEP_RESULT: _result, ...env } = process.env;
    const child = spawn(path.join(resolveRepoRoot(), "node_modules", ".bin", "tsx"), [path.join(resolveRepoRoot(), "ingest/src/santander/importCardMovementsMain.ts"), ...args], {
      env: { ...env, CFRASER_CSV_DIR: cfraser, SERVER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    });
    let output = "";
    child.stdout.on("data", (d: Buffer) => (output += String(d)));
    child.stderr.on("data", (d: Buffer) => (output += String(d)));
    const code = await new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
    return { code, sent, output };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(cfraser, { recursive: true, force: true });
  }
}

const ALL_BALANCES_IN_ORDER = [
  "card.unbilled_movements 01",
  "bank_account.balances 01",
  "card.unbilled_movements 02",
  "bank_account.balances 02",
  "bank_account.balances 03",
];

describe("the balances of card feeds whose cards are held back", () => {
  it("are sent in the files' order when a card feed is refused, and the step still fails", async () => {
    const { code, sent, output } = await importFeeds({ status: 422, body: { error: "vitest_refused", message: "vitest refuses this card" } });
    expect(sent, output).toEqual(ALL_BALANCES_IN_ORDER);
    expect(code).toBe(1);
  }, 30_000);

  it("are sent when a feed waits for its card", async () => {
    const { code, sent, output } = await importFeeds({ status: 422, body: { error: "undeclared_account", message: "vitest: no such card yet" } }, ["--wait-for-account"]);
    expect(sent, output).toEqual(ALL_BALANCES_IN_ORDER);
    expect(code).toBe(0);
  }, 30_000);
});
