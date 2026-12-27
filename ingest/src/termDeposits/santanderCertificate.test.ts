import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestKeyedNoticeSchema, ingestNoticeConditionKey } from "nw-tracker-contracts";
import { ingestPython, pythonDir } from "../pythonEnv.js";
import { depositCertificatePayload, depositCertificatesToSend, pendingCertificateNotices, readDepositCertificates, recordCertificateImported } from "./santanderCertificate.js";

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
    recordCertificateImported(file, 2023);
    expect(depositCertificatesToSend()).toEqual([]);
    expect(depositCertificatesToSend(true)).toEqual([file]);
    // Python writes the PDF and then reads it: over 5 s on the home server's gate.
  }, 30_000);

  it("a certificate not taken is one notice of its own, whatever the reason says", () => {
    const [a, again, b] = pendingCertificateNotices([
      { file: "/x/2023 certificado.pdf", reason: "term_deposit:099: the certificate states another amount" },
      { file: "/y/2023 certificado.pdf", reason: "z".repeat(5000) },
      { file: "/x/2024 certificado.pdf", reason: "no total" },
    ]);
    if (!a || !again || !b) throw new Error("one notice per certificate");
    expect(a.text).toContain("the certificate states another amount");
    expect(again.subject).toBe(a.subject);
    expect(b.subject).not.toBe(a.subject);
    for (const n of [a, again, b]) expect(ingestKeyedNoticeSchema.safeParse({ key: ingestNoticeConditionKey("deposit-certificate-pending", n.subject), text: n.text }).success).toBe(true);
  });
});
