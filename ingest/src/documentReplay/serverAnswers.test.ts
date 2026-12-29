import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { serverAnswers } from "./serverAnswers.js";

let work: string;
beforeEach(() => (work = fs.mkdtempSync(path.join(os.tmpdir(), "nw-replay-answers-"))));
afterEach(() => fs.rmSync(work, { recursive: true, force: true }));

/** Sends through the ingest's own client, the last from a child, as the inbox's importers are. */
const COMMAND = `
import { spawnSync } from "node:child_process";
import { ingestClient } from ${JSON.stringify(path.resolve(import.meta.dirname, "../serverApi.ts"))};
const any = { parse: (p) => p, safeParse: (p) => ({ success: true, data: p }) };
const send = (kind, payload, options) =>
  ingestClient({ connectionRetryDelaysMs: [] }).send({ kind, schema_version: 1, ref: "read", description: "", payload: any }, payload, { channel: "file", ref: "r" }, options).catch((e) => { if (e.httpStatus !== 422) throw e; });
if (process.argv[2] === "child") await send("card.statement", { statements: [] });
else {
  await send("broker.movements", { broker: "racional" });
  await send("card.unbilled_movements", { cards: [{ account: { issuer: "bci" } }] });
  await send("bank_account.movements", { account: { issuer: "santander" }, answer: "conflict" });
  await send("card.payment_receipt", { issuer: "santander", answer: "refused" });
  await send("exchange.account_history", {}, { dryRun: true });
  const child = spawnSync("/bin/sh", ["-c", \`tsx "\${process.argv[1]}" child\`], { stdio: "inherit" });
  process.exitCode = child.status;
}
`;

it("keeps whose document each kind was and whether the server took it, of a command and of what it starts", async () => {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += String(d)));
    req.on("end", () => {
      // json-ok: what the command above sent
      const { payload, dry_run } = JSON.parse(body) as { payload: { answer?: string }; dry_run: boolean };
      const refused = payload.answer === "refused";
      res.writeHead(refused ? 422 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(refused ? { error: "undeclared_account", message: "m" } : { status: payload.answer ?? "applied", kind: "k", schema_version: 1, retry: false, dry_run }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const file = path.join(work, "command.mts");
    const log = path.join(work, "answers.jsonl");
    fs.writeFileSync(file, COMMAND);
    const bin = path.resolve(import.meta.dirname, "../../../node_modules/.bin");
    const child = spawn("/bin/sh", ["-c", `tsx "${file}"`], {
      cwd: path.resolve(import.meta.dirname, "../.."),
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        SERVER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        INGEST_TOKEN: "vitest",
        NODE_OPTIONS: `--import=${path.join(import.meta.dirname, "recordAnswers.mjs")}`,
        NW_REPLAY_ANSWERS_LOG: log,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let errors = "";
    child.stderr.on("data", (d) => (errors += String(d)));
    expect(await new Promise((resolve) => child.once("exit", resolve)), errors).toBe(0);
    expect(serverAnswers(log)).toEqual([
      { kind: "broker.movements", source: "racional", taken: true },
      { kind: "card.unbilled_movements", source: "lider", taken: true },
      { kind: "bank_account.movements", source: "santander", taken: false },
      { kind: "card.payment_receipt", source: "santander", taken: false },
      { kind: "card.statement", source: null, taken: true },
    ]);
  } finally {
    server.close();
  }
}, 60_000);
