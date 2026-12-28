import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { BrokerDividendStatementApplyDetails, BrokerDividendStatementPayload } from "nw-tracker-contracts";
import { answerIsClean, isRecorded, payloadSha256, readRecordedAcciones, recordAcciones, recordedAccionesFile } from "./accionesRecorded.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-acciones-recorded-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const payload = (net: number): BrokerDividendStatementPayload => ({
  broker: "fintual",
  document: { kind: "monthly_statement", name: "vitest.pdf", label: "2030-01" },
  dividends: [
    {
      date: "2030-01-15",
      symbol: "VTAAA",
      gross: net,
      withholding: 0,
      net,
      per_share: null,
      position_qty: null,
      record_date: null,
      withholding_rate_pct: null,
      withholding_jurisdiction: null,
      tax_country: null,
    },
  ],
  interest: [],
});

const row = (conflict: string | null): BrokerDividendStatementApplyDetails["dividends"][number] => ({
  dividend: payload(1).dividends[0]!,
  movement_id: conflict ? null : 1,
  already_recorded: false,
  conflict,
  waiting: null,
  history_gap: false,
  outcome: conflict ? null : "inserted",
});

describe("recorded Fintual Acciones documents", () => {
  it("skips a document only while its file and its reading both match the recorded ones", () => {
    const file = recordedAccionesFile(dir);
    const state = readRecordedAcciones(file);
    expect(state.documents).toEqual({});
    recordAcciones(file, state, "file-a", { name: "a.pdf", payload_sha256: payloadSha256(payload(1)), recorded_at: "2030-01-16T00:00:00Z" });

    const again = readRecordedAcciones(file);
    expect(isRecorded(again, "file-a", payloadSha256(payload(1)))).toBe(true);
    // A parser that reads the same file differently sends it again, as does another file.
    expect(isRecorded(again, "file-a", payloadSha256(payload(2)))).toBe(false);
    expect(isRecorded(again, "file-b", payloadSha256(payload(1)))).toBe(false);
  });

  it("records only an answer without a conflict", () => {
    expect(answerIsClean({ dividends: [row(null), { ...row(null), already_recorded: true, outcome: "unchanged" }] })).toBe(true);
    expect(answerIsClean({ dividends: [] })).toBe(true);
    expect(answerIsClean({ dividends: [row(null), row("no ledger row")] })).toBe(false);
  });

  it("refuses a state file without its documents object rather than sending everything as new", () => {
    const file = path.join(dir, "broken.json");
    fs.writeFileSync(file, JSON.stringify({ other: 1 }));
    expect(() => readRecordedAcciones(file)).toThrow(/documents/);
  });
});
