/**
 * The shadow records' listing and pruning (docs/card-triage-plan.md §1), on a temporary triage folder.
 * The worker writing them and the routes serving them are `investigate/worker.test.ts`'s.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { listShadowRecords, pruneShadowRecords, SHADOW_KEEP_DAYS, shadowFolder, shadowRecordFile, type ShadowOutcome } from "./shadowBundles.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-triage-shadow-"));

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(jobId: number, name: string, writtenAt: string, withOutcome = true): string {
  const folder = shadowFolder(dir, jobId, name);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "prompt.md"), "prompt");
  const outcome: ShadowOutcome = {
    key: "broker-holding:fintual:ZZSH",
    family: "broker-holding:",
    job_id: jobId,
    name,
    written_at: writtenAt,
    seed: 1,
    widened: false,
    privacy_hits: [],
    reproduction: { file: `${name}.db`, bytes: 1, sha256: "0".repeat(64) },
    real_signature: {},
    synthetic_signature: {},
  };
  if (withOutcome) fs.writeFileSync(path.join(folder, "outcome.json"), JSON.stringify(outcome));
  return path.join(shadowFolder(dir, jobId, name), "..");
}

describe("shadow records", () => {
  it("lists the records whose outcome is written, newest first, and serves only their listed files", () => {
    write(7, "repro-701", "2026-12-17T10:00:00.000Z");
    write(8, "repro-801", "2026-12-18T10:00:00.000Z");
    write(9, "repro-901", "2026-12-18T11:00:00.000Z", false);
    expect(listShadowRecords(dir).map((r) => [r.job_id, r.name, r.files])).toEqual([
      [8, "repro-801", ["prompt.md", "outcome.json"]],
      [7, "repro-701", ["prompt.md", "outcome.json"]],
    ]);
    expect(fs.readFileSync(shadowRecordFile(8, "repro-801", "prompt.md", dir), "utf8")).toBe("prompt");
    expect(() => shadowRecordFile(8, "repro-801", "bundle.json", dir)).toThrow(/no shadow record/);
    expect(() => shadowRecordFile(9, "repro-901", "prompt.md", dir)).toThrow(/no shadow record/);
    expect(() => shadowRecordFile(8, "..", "prompt.md", dir)).toThrow();
  });

  it("prunes a job's folder once it is older than the keep window", () => {
    const old = write(5, "repro-501", "2026-11-01T10:00:00.000Z");
    const now = new Date("2026-12-18T12:00:00.000Z");
    const past = new Date(now.getTime() - (SHADOW_KEEP_DAYS + 1) * 86_400_000);
    fs.utimesSync(old, past, past);
    expect(pruneShadowRecords(now, dir)).toBe(1);
    expect(fs.existsSync(old)).toBe(false);
    expect(listShadowRecords(dir).map((r) => r.job_id)).toEqual([8, 7]);
  });
});
