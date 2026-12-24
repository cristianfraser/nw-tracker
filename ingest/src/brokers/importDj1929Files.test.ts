import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatDj1929Csv, IngestRequestError, type BrokerDj1929FilePayload, type IngestResult } from "nw-tracker-contracts";
import { importDj1929Files } from "./importDj1929Files.js";
import { readDj1929Waiting } from "./dj1929Waiting.js";
import { ingestWaitingFor } from "../serverApi.js";

const csv = formatDj1929Csv([{ operation: 13, name: "Example Index Fund", taxId: "123456789", country: "US", valueDec31Clp: 1000, gainsClp: 0, lossesClp: 0 }]);
const notSynced = () => new IngestRequestError(409, { error: "series_not_synced", message: "No dólar observado stored yet — sync sbif_usd (Banco Central credentials)" }, "");
const stored = (rows: number): IngestResult =>
  ({ status: "applied", dry_run: false, details: { outcome: "stored", rows, issuers: [], interest_payers: [] } }) as unknown as IngestResult;

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-dj1929-"));
  const dir = path.join(root, "fintual", "2026");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "2026-03-20 dj1929.csv"), csv);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const run = (o: { apply: boolean; waitingOnly?: boolean; send: (p: BrokerDj1929FilePayload) => Promise<IngestResult> }) => {
  const lines: string[] = [];
  return importDj1929Files({ apply: o.apply, waitingOnly: o.waitingOnly ?? false, root, send: (p) => o.send(p), print: (l) => lines.push(l) }).then((r) => ({ ...r, lines }));
};

describe("ingestWaitingFor", () => {
  it("reads only the server's series_not_synced answer as a wait", () => {
    expect(ingestWaitingFor(notSynced())).toMatch(/dólar observado/);
    expect(ingestWaitingFor(new IngestRequestError(422, { error: "undeclared_account", message: "no" }, ""))).toBeNull();
    expect(ingestWaitingFor(new IngestRequestError(409, null, "{}"))).toBeNull();
    expect(ingestWaitingFor(new Error("boom"))).toBeNull();
  });
});

describe("importDj1929Files", () => {
  it("a file waiting for a rate passes, stays staged and is recorded; the same run again changes nothing", async () => {
    const staged = path.join(root, "fintual", "2026", "2026-03-20 dj1929.csv");
    const first = await run({ apply: true, send: () => Promise.reject(notSynced()) });
    expect(first.exitCode).toBe(0);
    expect(first.result.nothing_to_do).toMatch(/^waiting for: No dólar observado/);
    expect(first.lines.join("\n")).toMatch(/WAITING 2026-03-20 dj1929\.csv — waiting for: No dólar observado/);
    expect(fs.existsSync(staged)).toBe(true);
    const recorded = readDj1929Waiting(root);
    expect(recorded.map((w) => w.name)).toEqual(["2026-03-20 dj1929.csv"]);

    const second = await run({ apply: true, waitingOnly: true, send: () => Promise.reject(notSynced()) });
    expect(second.exitCode).toBe(0);
    expect(readDj1929Waiting(root)).toEqual(recorded);
  });

  it("the nightly form sends nothing while no file waits, and the waiting one once the rate is there", async () => {
    let sends = 0;
    const idle = await run({ apply: true, waitingOnly: true, send: () => Promise.reject(new Error(`sent ${++sends}`)) });
    expect(idle).toMatchObject({ exitCode: 0, result: { nothing_to_do: "no DJ 1929 broker file is waiting" } });
    expect(sends).toBe(0);

    await run({ apply: true, send: () => Promise.reject(notSynced()) });
    const taken = await run({ apply: true, waitingOnly: true, send: (p) => Promise.resolve(stored(p.rows.length)) });
    expect(taken.exitCode).toBe(0);
    expect(taken.result.nothing_to_do).toBeUndefined();
    expect(readDj1929Waiting(root)).toEqual([]);
    expect(fs.existsSync(path.join(root, ".waiting.json"))).toBe(false);
  });

  it("prints to the console when the command passes no printer", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect((await importDj1929Files({ apply: true, waitingOnly: true, root })).exitCode).toBe(0);
      expect(log.mock.calls).toEqual([["DJ 1929 broker files: no DJ 1929 broker file is waiting."]]);
    } finally {
      log.mockRestore();
    }
  });

  it("a report records no wait, and any other refusal still fails the step", async () => {
    const report = await run({ apply: false, send: () => Promise.reject(notSynced()) });
    expect(report.exitCode).toBe(0);
    expect(readDj1929Waiting(root)).toEqual([]);
    const refused = await run({ apply: true, send: () => Promise.reject(new IngestRequestError(422, { error: "undeclared_account", message: "no account" }, "")) });
    expect(refused.exitCode).toBe(1);
    expect(refused.result.problems?.[0]).toMatch(/2026-03-20 dj1929\.csv/);
  });
});
