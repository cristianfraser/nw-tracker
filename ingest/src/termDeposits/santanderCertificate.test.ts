import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestPython, pythonDir } from "../pythonEnv.js";
import { depositCertificatePayload, depositCertificatesToSend, markDepositCertificateSent, readDepositCertificates } from "./santanderCertificate.js";

describe("Santander's deposit certificates", () => {
  let dir = "";
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-deposit-certificates-"));
    fs.mkdirSync(path.join(dir, "certificados-depositos-a-plazo"));
    vi.stubEnv("CFRASER_CSV_DIR", dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reads the synthetic PDF into a payload, once", () => {
    const file = path.join(dir, "certificados-depositos-a-plazo", "2023 certificado 1890 7000001.pdf");
    const r = spawnSync(ingestPython(), ["-c", "import sys; from pathlib import Path; from term_deposit_certificate_fixture import write_certificate; write_certificate(Path(sys.argv[1]))", file], { cwd: pythonDir(), encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(depositCertificatesToSend()).toEqual([file]);
    const [c] = readDepositCertificates([file]);
    if (c?.parse_status !== "ok") throw new Error("the synthetic certificate did not read");
    const { payload, otherRows } = depositCertificatePayload(c);
    expect(otherRows).toBe(0);
    expect(payload).toMatchObject({ bank: "santander", year: 2023, certificate_number: "7000001", totals: { real_positive: 1_200, adjusted_positive: 1_208, real_negative: 700 }, other_rows: 0 });
    expect(payload.periods).toHaveLength(2);
    // Origin 02 is a savings account.
    expect(depositCertificatePayload({ ...c, rows: [{ ...c.rows[0]!, origin: "02" }, c.rows[1]!] })).toMatchObject({ otherRows: 1, payload: { periods: [{ start_on: "2023-11-02" }] } });
    markDepositCertificateSent(file);
    expect(depositCertificatesToSend()).toEqual([]);
    expect(depositCertificatesToSend(true)).toEqual([file]);
  });
});
