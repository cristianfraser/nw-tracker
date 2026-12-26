import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mailDocumentRut } from "../config.js";
import { bukSiteOrigin, loadBukSite } from "./site.js";

let dir: string;
const write = (cfg: Record<string, unknown>) => fs.writeFileSync(path.join(dir, "buk-fetch.json"), JSON.stringify(cfg));

describe("the employer's Buk address", () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "buk-site-"));
    vi.stubEnv("CFRASER_CSV_DIR", dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("is the origin of any page of the employer's site", () => {
    for (const typed of ["https://example.buk.cl", "https://example.buk.cl/", " https://Example.BUK.cl/users/sign_in?x=1 ", "https://example.buk.cl:443"]) {
      expect(bukSiteOrigin(typed), typed).toBe("https://example.buk.cl");
    }
  });

  it("is nothing but https on one company's name under buk.cl", () => {
    for (const typed of [
      "",
      "example.buk.cl",
      "http://example.buk.cl",
      "https://buk.cl",
      "https://www.buk.cl",
      "https://a.b.buk.cl",
      "https://examplebuk.cl",
      "https://example.buk.cl.example.test",
      "https://example.test/example.buk.cl",
      "https://example.buk.cl@example.test",
      "https://me@example.buk.cl",
      "https://example.buk.cl:8443",
      "https://example.buk.cl.",
      "https://example.test\\.buk.cl",
      "https://example.test#.buk.cl",
      "https://example.b\u03c5k.cl", // a Greek letter that looks like the «u»
    ]) {
      expect(bukSiteOrigin(typed), typed).toBeNull();
    }
  });

  it("is read from the file, whatever page it names", () => {
    write({ email: "me@example.com", site: "https://example.buk.cl/" });
    expect(loadBukSite()).toBe("https://example.buk.cl");
  });

  it("missing or wrong needs the owner, naming the wizard; the mailed payslips do not need it", () => {
    const needsOwner = (message: RegExp) => expect.objectContaining({ failureClass: { class: "needs_owner", kind: "not_set_up" }, message: expect.stringMatching(message) as string }) as Error;
    expect(() => loadBukSite()).toThrow(needsOwner(/holds no "site".*npm run setup/));
    write({ rut: "11.111.111-1", email: "me@example.com" });
    expect(() => loadBukSite()).toThrow(needsOwner(/holds no "site".*npm run setup/));
    expect(mailDocumentRut("buk")).toBe("11.111.111-1");
    write({ site: "https://example.test" });
    expect(() => loadBukSite()).toThrow(needsOwner(/not an employer's Buk address.*npm run setup/));
  });
});
