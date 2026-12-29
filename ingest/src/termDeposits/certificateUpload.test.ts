import { spawnSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { depositCertificateUploadAnswerSchema, IngestRequestError, type IngestClient, type IngestResult } from "nw-tracker-contracts";
import { ingestPython, pythonDir } from "../pythonEnv.js";
import { recordDocument, recordedKeys } from "../documentLedger.js";
import { certificateYearsWanted } from "../santander/siteTaxCertificates.js";
import { createFeederServer } from "../service/feederServer.js";
import { uploadDepositCertificate } from "./certificateUpload.js";
import { depositCertificatesToSend, recordCertificateImported, SITE_YEAR_KIND } from "./santanderCertificate.js";

/** Python writes and reads the PDFs: slow on the home server's gate. */
const SLOW = 60_000;
const NAME = "2023 certificado 1890 7000001.pdf";
const TODAY = "2026-12-27";

/** The synthetic certificate, another bank's, and the first one locked with the synthetic RUT's digits. */
const PDFS = `
import sys, fitz
from pathlib import Path
from term_deposit_certificate_fixture import write_certificate
d = Path(sys.argv[1])
write_certificate(d / "ours.pdf")
write_certificate(d / "other.pdf", issuer="Sintetico")
for name, pw in (("locked", "11111111"), ("foreign", "22222222")):
    doc = fitz.open(d / "ours.pdf")
    doc.save(d / f"{name}.pdf", encryption=fitz.PDF_ENCRYPT_AES_256, user_pw=pw, owner_pw="owner")
`;

describe("a deposit certificate uploaded in the app", () => {
  let pdfs: Record<"ours" | "other" | "locked" | "foreign", Buffer>;
  let dir = "";
  beforeAll(() => {
    const at = fs.mkdtempSync(path.join(os.tmpdir(), "nw-certificate-fixtures-"));
    try {
      const r = spawnSync(ingestPython(), ["-c", PDFS, at], { cwd: pythonDir(), encoding: "utf8" });
      if (r.status !== 0) throw new Error(r.stderr);
      const read = (n: string) => fs.readFileSync(path.join(at, `${n}.pdf`));
      pdfs = { ours: read("ours"), other: read("other"), locked: read("locked"), foreign: read("foreign") };
    } finally {
      fs.rmSync(at, { recursive: true, force: true });
    }
  }, SLOW);
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-certificate-upload-"));
    vi.stubEnv("CFRASER_CSV_DIR", dir);
    fs.writeFileSync(path.join(dir, "santander-fetch.json"), JSON.stringify({ rut: "11.111.111-1" }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const filed = () => {
    const at = path.join(dir, "certificados-depositos-a-plazo");
    return fs.existsSync(at) ? fs.readdirSync(at) : [];
  };
  const result = (over: Partial<IngestResult>): IngestResult => ({ status: "applied", kind: "term_deposit.certificate", schema_version: 2, retry: false, dry_run: false, ...over });
  const applied = result({
    details: {
      rows_changed: 4,
      added_before: [],
      open_differences: [{ deposit_number: "099900000008", on: "2024-04-08", payout: 1_003_000, principal: 1_203_000 }],
      only_in_receipts: ["099900000009"],
      interest_check: null,
    },
  });
  /** The server: its answers in turn, and what it was sent. */
  const server = (...answers: (IngestResult | Error)[]) => {
    const send = vi.fn(async () => {
      const answer = answers.shift();
      if (!answer) throw new Error("one send more than expected");
      if (answer instanceof Error) throw answer;
      return answer;
    });
    return { send, client: { send } as unknown as Pick<IngestClient, "send"> };
  };

  it("is sent as the nightly import sends it, filed under the organizer's name, and its year is obtained", async () => {
    const { send, client } = server(applied);
    expect(certificateYearsWanted(TODAY)).toEqual([2025, 2024, 2023]);
    expect(await uploadDepositCertificate(pdfs.ours, client)).toEqual({
      status: "applied",
      year: 2023,
      periods: 2,
      rows_changed: 4,
      notices: ["deposit 099900000008: renewed on 2024-04-08 for 1203000, not for the 1003000 it had reached, and no checking line of the difference is on file: booked as stated", "the certificate of 2023 does not list deposit(s) 099900000009, which the bank's mails say ended that year"],
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "term_deposit.certificate" }),
      expect.objectContaining({ year: 2023, certificate_number: "7000001" }),
      { channel: "file", ref: "santander-1890-2023-7000001-v2", label: NAME },
      { dryRun: false }
    );
    expect(filed()).toEqual([NAME]);
    expect(depositCertificatesToSend()).toEqual([]);
    expect(certificateYearsWanted(TODAY)).toEqual([2025, 2024]);
    // Told apart from a year the bank answered for.
    const ledger = JSON.parse(fs.readFileSync(path.join(dir, ".scraper-documents.json"), "utf8")) as { santander: Record<string, string[]> };
    expect(ledger.santander["uploaded-deposit-certificate"]).toEqual(["2023"]);
    expect(ledger.santander["site-deposit-certificate"]).toBeUndefined();
  }, SLOW);

  it("is filed for its owner alone, also in a folder made open before", async () => {
    const folder = path.join(dir, "certificados-depositos-a-plazo");
    fs.mkdirSync(folder, { mode: 0o755 });
    await uploadDepositCertificate(pdfs.ours, server(applied).client);
    expect([folder, path.join(folder, NAME)].map((p) => fs.statSync(p).mode & 0o777)).toEqual([0o700, 0o600]);
  }, SLOW);

  it("uploaded again is on file already, and the file stays as it was", async () => {
    const { client } = server(applied, result({ status: "duplicate", details: applied.details }));
    await uploadDepositCertificate(pdfs.ours, client);
    // The bank makes the PDF anew at each download: other bytes, the same certificate.
    expect(await uploadDepositCertificate(pdfs.locked, client)).toEqual({ status: "duplicate", year: 2023, periods: 2 });
    expect(filed()).toEqual([NAME]);
    expect(fs.readFileSync(path.join(dir, "certificados-depositos-a-plazo", NAME)).equals(pdfs.ours)).toBe(true);
  }, SLOW);

  it("unlocks an encrypted one as the inbox does, and files it open", async () => {
    const { client } = server(applied, applied);
    expect(await uploadDepositCertificate(pdfs.locked, client)).toMatchObject({ status: "applied", year: 2023 });
    // The filed copy reads with no password.
    fs.rmSync(path.join(dir, "santander-fetch.json"));
    const copy = fs.readFileSync(path.join(dir, "certificados-depositos-a-plazo", NAME));
    expect(await uploadDepositCertificate(copy, client)).toMatchObject({ year: 2023 });
  }, SLOW);

  it.each([
    { why: "the server refuses it as a conflict", answer: result({ status: "conflict", message: "term_deposit:099: another amount" }), reason: "term_deposit:099: another amount" },
    { why: "the send fails", answer: new IngestRequestError(500, null, "the server broke"), reason: "the server broke" },
  ])("is kept for the nightly import when $why, and its year is obtained only once that import takes it", async ({ answer, reason }) => {
    const { client } = server(answer);
    expect(await uploadDepositCertificate(pdfs.ours, client)).toMatchObject({ status: "held", year: 2023, periods: 2, reason: expect.stringContaining(reason) as string });
    const waiting = depositCertificatesToSend();
    expect(waiting.map((f) => path.basename(f))).toEqual([NAME]);
    expect(certificateYearsWanted(TODAY)).toContain(2023);
    expect(recordedKeys("santander", "uploaded-deposit-certificate")).toEqual([]);
    // What the nightly import does with one the server took.
    for (const file of waiting) recordCertificateImported(file, 2023);
    expect(depositCertificatesToSend()).toEqual([]);
    expect(certificateYearsWanted(TODAY)).not.toContain(2023);
  }, SLOW);

  it("a certificate the site gave stays recorded as the site's when it is imported", () => {
    recordDocument("santander", SITE_YEAR_KIND, "2023");
    recordCertificateImported(NAME, 2023);
    expect(recordedKeys("santander", "uploaded-deposit-certificate")).toEqual([]);
  });

  it("the service answers it over HTTP, and refuses what is not one, writing nothing", async () => {
    const { send, client } = server(applied);
    const feeder = createFeederServer({
      run: () => new Promise(() => {}),
      report: async () => {},
      santanderState: () => ({ last_attempt_at: null, last_success_at: null, login_latched: false }),
      liderState: () => ({ last_attempt_at: null, last_success_at: null, latched: null }),
      sourceSwitches: () => ({}),
      log: () => {},
      depositCertificate: (content) => uploadDepositCertificate(content, client),
    });
    await new Promise<void>((r) => feeder.server.listen(0, "127.0.0.1", () => r()));
    try {
      const post = (body: unknown) =>
        fetch(`http://127.0.0.1:${(feeder.server.address() as AddressInfo).port}/deposit-certificates`, { method: "POST", body: JSON.stringify(body) });
      for (const [content, says] of [
        [Buffer.from("no pdf"), ""],
        [pdfs.other, "not a Santander deposit certificate"],
        [pdfs.foreign, "encrypted"],
      ] as const) {
        const res = await post({ content_base64: content.toString("base64") });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "certificate_not_read", message: expect.stringContaining(says) as string });
      }
      expect((await post({})).status).toBe(400);
      expect(send).not.toHaveBeenCalled();
      expect(fs.readdirSync(dir)).toEqual(["santander-fetch.json"]);
      const res = await post({ content_base64: pdfs.ours.toString("base64") });
      expect(res.status).toBe(200);
      expect(depositCertificateUploadAnswerSchema.parse(await res.json()).status).toBe("applied");
    } finally {
      await new Promise((r) => feeder.server.close(r));
    }
  }, SLOW);
});
