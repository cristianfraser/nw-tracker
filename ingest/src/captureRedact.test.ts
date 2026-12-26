import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page, Response } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Recorder } from "./capture.js";

/** A page that hands every listener one response whose request posted `postData`. */
function pageAnswering(postData: string): Page {
  const response = {
    url: () => "https://bank.test/api/login",
    status: () => 200,
    json: async () => ({ ok: true }),
    request: () => ({ resourceType: () => "fetch", postData: () => postData }),
  } as unknown as Response;
  return { on: (_event: string, listener: (r: Response) => void) => listener(response) } as unknown as Page;
}

async function recordedRequestBody(postData: string): Promise<unknown> {
  const recorder = new Recorder(false, "t", "afp-uno", "bank.test");
  recorder.redactSecrets(['p@ss "w0rd"']);
  recorder.attach(pageAnswering(postData));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(recorder.calls).toHaveLength(1);
  return recorder.calls[0]!.requestBody;
}

describe("Recorder secret redaction", () => {
  it("removes the clave from JSON and form-encoded bodies of a recorded call", async () => {
    expect(await recordedRequestBody(JSON.stringify({ rut: "1-9", clave: 'p@ss "w0rd"' }))).toEqual({ rut: "1-9", clave: "«redacted»" });
    expect(await recordedRequestBody(`rut=1-9&clave=${encodeURIComponent('p@ss "w0rd"')}`)).toBe("rut=1-9&clave=«redacted»");
    expect(await recordedRequestBody("rut=1-9&clave=p%40ss+%22w0rd%22")).toBe("rut=1-9&clave=«redacted»");
  });
});

describe("Recorder file names", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("names no id, keeps two calls that differ only in theirs apart, and keeps the address in the call", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-capture-test-"));
    vi.stubEnv("CFRASER_CSV_DIR", root);
    try {
      const urls = ["11111111-1", "22222222-2"].map((rut) => `https://bank.test/loan/document/v2/certificate/${Buffer.from(rut).toString("base64")}`);
      const recorder = new Recorder(true, "t", "afp-uno", "bank.test");
      for (const url of urls) {
        const response = { url: () => url, status: () => 200, json: async () => ({}), request: () => ({ resourceType: () => "fetch", postData: () => null }) } as unknown as Response;
        recorder.attach({ on: (_event: string, listener: (r: Response) => void) => listener(response) } as unknown as Page);
      }
      await vi.waitFor(() => expect(recorder.calls).toHaveLength(2));
      expect(fs.readdirSync(recorder.captureDir!).sort()).toEqual(["001-taxCertificateFile.json", "002-taxCertificateFile.json"]);
      expect(recorder.calls.map((c) => c.url)).toEqual(urls);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
